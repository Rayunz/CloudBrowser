// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/utility/importer/chrome_importer_win.h"

#include <stdint.h>

#include <algorithm>
#include <limits>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/files/file_util.h"
#include "base/json/json_reader.h"
#include "base/location.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/threading/scoped_blocking_call.h"
#include "base/time/time.h"
#include "chrome/common/importer/importer_autofill_form_data_entry.h"
#include "chrome/common/importer/importer_bridge.h"
#include "chrome/grit/generated_resources.h"
#include "components/user_data_importer/common/imported_bookmark_entry.h"
#include "components/user_data_importer/common/importer_data_types.h"
#include "components/user_data_importer/common/importer_url_row.h"
#include "sql/database.h"
#include "sql/statement.h"
#include "url/gurl.h"

namespace {

inline constexpr sql::Database::Tag kDatabaseTag{"CloudBrowserChromeImporter"};
constexpr int64_t kMaxImportedTimestamp = int64_t{265046774399999999};

bool CanImportUrl(const GURL& url) {
  return url.is_valid() && url.SchemeIsHTTPOrHTTPS();
}

base::Time ChromeTimeFromWindowsEpochMicros(int64_t value) {
  if (value < 0 || value > kMaxImportedTimestamp) {
    return base::Time();
  }
  return base::Time::FromDeltaSinceWindowsEpoch(base::Microseconds(value));
}

void AppendBookmark(
    const base::DictValue& node,
    bool in_toolbar,
    const std::vector<std::u16string>& parent_path,
    std::vector<user_data_importer::ImportedBookmarkEntry>* bookmarks) {
  const std::string* type = node.FindString("type");
  const std::string* title = node.FindString("name");
  if (!type || !title) {
    return;
  }

  const base::Value* children_value = node.Find("children");
  const base::ListValue* children =
      children_value ? children_value->GetIfList() : nullptr;
  if (*type == "folder" && children) {
    const std::u16string folder_name = base::UTF8ToUTF16(*title);
    const std::vector<std::u16string> folder_path = parent_path;
    std::vector<std::u16string> child_path = parent_path;
    child_path.push_back(folder_name);

    user_data_importer::ImportedBookmarkEntry entry;
    entry.title = folder_name;
    entry.path = folder_path;
    entry.in_toolbar = in_toolbar;
    entry.is_folder = true;
    bookmarks->push_back(std::move(entry));

    for (const base::Value& child : *children) {
      const base::DictValue* child_dictionary = child.GetIfDict();
      if (child_dictionary) {
        AppendBookmark(*child_dictionary, in_toolbar, child_path, bookmarks);
      }
    }

    return;
  }

  if (*type != "url") {
    return;
  }

  const std::string* url_string = node.FindString("url");
  if (!url_string) {
    return;
  }

  GURL url(*url_string);
  if (!CanImportUrl(url)) {
    return;
  }

  user_data_importer::ImportedBookmarkEntry entry;
  entry.title = base::UTF8ToUTF16(*title);
  entry.url = std::move(url);
  entry.path = parent_path;
  entry.in_toolbar = in_toolbar;
  entry.is_folder = false;
  if (const std::string* date_added = node.FindString("date_added")) {
    int64_t timestamp = 0;
    if (base::StringToInt64(*date_added, &timestamp)) {
      entry.creation_time = ChromeTimeFromWindowsEpochMicros(timestamp);
    }
  }
  bookmarks->push_back(std::move(entry));
}

}  // namespace

ChromeImporter::ChromeImporter() = default;

ChromeImporter::~ChromeImporter() = default;

void ChromeImporter::StartImport(
    const user_data_importer::SourceProfile& source_profile,
    uint16_t items,
    ImporterBridge* bridge) {
  bridge_ = bridge;
  source_path_ = source_profile.source_path;

  bridge_->NotifyStarted();

  if ((items & user_data_importer::FAVORITES) && !cancelled()) {
    bridge_->NotifyItemStarted(user_data_importer::FAVORITES);
    ImportBookmarks();
    bridge_->NotifyItemEnded(user_data_importer::FAVORITES);
  }

  if ((items & user_data_importer::HISTORY) && !cancelled()) {
    bridge_->NotifyItemStarted(user_data_importer::HISTORY);
    ImportHistory();
    bridge_->NotifyItemEnded(user_data_importer::HISTORY);
  }

  if ((items & user_data_importer::AUTOFILL_FORM_DATA) && !cancelled()) {
    bridge_->NotifyItemStarted(user_data_importer::AUTOFILL_FORM_DATA);
    ImportAutofillFormData();
    bridge_->NotifyItemEnded(user_data_importer::AUTOFILL_FORM_DATA);
  }

  bridge_->NotifyEnded();
  const bool temp_dir_deleted = temp_dir_.Delete();
  (void)temp_dir_deleted;
}

base::FilePath ChromeImporter::GetCopiedSourcePath(
    const base::FilePath& file_name) {
  const base::FilePath source_file = source_path_.Append(file_name);
  if (!base::PathExists(source_file)) {
    return base::FilePath();
  }

  if (!temp_dir_.IsValid() && !temp_dir_.CreateUniqueTempDir()) {
    return base::FilePath();
  }

  const base::FilePath destination = temp_dir_.GetPath().Append(file_name);
  if (!base::CopyFile(source_file, destination)) {
    return base::FilePath();
  }
  return destination;
}

void ChromeImporter::ImportBookmarks() {
  base::ScopedBlockingCall scoped_blocking_call(FROM_HERE,
                                                base::BlockingType::MAY_BLOCK);
  std::optional<base::Value> bookmark_data;
  for (const base::FilePath::CharType* file_name :
       {FILE_PATH_LITERAL("Bookmarks"), FILE_PATH_LITERAL("Bookmarks.bak")}) {
    const base::FilePath copied_file =
        GetCopiedSourcePath(base::FilePath(file_name));
    std::string contents;
    if (copied_file.empty() ||
        !base::ReadFileToString(copied_file, &contents)) {
      continue;
    }

    std::optional<base::Value> candidate =
        base::JSONReader::Read(contents, base::JSON_PARSE_RFC);
    if (candidate && candidate->is_dict() &&
        candidate->GetDict().FindDict("roots")) {
      bookmark_data = std::move(candidate);
      break;
    }
  }

  const base::DictValue* roots =
      bookmark_data && bookmark_data->is_dict()
          ? bookmark_data->GetDict().FindDict("roots")
          : nullptr;
  if (!roots) {
    return;
  }

  std::vector<user_data_importer::ImportedBookmarkEntry> bookmarks;
  const auto import_root = [&bookmarks](const base::DictValue* root,
                                        bool in_toolbar) {
    if (!root) {
      return;
    }
    const base::Value* children_value = root->Find("children");
    const base::ListValue* children =
        children_value ? children_value->GetIfList() : nullptr;
    if (!children) {
      return;
    }
    for (const base::Value& child : *children) {
      const base::DictValue* child_dictionary = child.GetIfDict();
      if (child_dictionary) {
        AppendBookmark(*child_dictionary, in_toolbar, {}, &bookmarks);
      }
    }
  };

  import_root(roots->FindDict("bookmark_bar"), true);
  import_root(roots->FindDict("other"), false);
  import_root(roots->FindDict("synced"), false);

  if (!bookmarks.empty() && !cancelled()) {
    bridge_->AddBookmarks(
        bookmarks, bridge_->GetLocalizedString(IDS_BOOKMARK_GROUP_FROM_CHROME));
  }
}

void ChromeImporter::ImportHistory() {
  base::ScopedBlockingCall scoped_blocking_call(FROM_HERE,
                                                base::BlockingType::MAY_BLOCK);
  sql::DatabaseOptions options;
  options.set_read_only(true);
  sql::Database database(options, kDatabaseTag);
  if (!database.Open(source_path_.AppendASCII("History"))) {
    return;
  }

  sql::Statement statement(database.GetUniqueStatement(
      "SELECT (SELECT COUNT(*) FROM urls WHERE last_visit_time > 0), "
      "urls.url, urls.title, "
      "(SELECT COUNT(*) FROM visits WHERE visits.url = urls.id), "
      "urls.typed_count, urls.last_visit_time, urls.hidden "
      "FROM urls WHERE urls.last_visit_time > 0 "
      "ORDER BY urls.last_visit_time"));
  if (!statement.is_valid()) {
    return;
  }

  constexpr size_t kBatchSize = 1000;
  std::vector<user_data_importer::ImporterURLRow> rows;
  rows.reserve(kBatchSize);
  bool import_started = false;
  while (statement.Step() && !cancelled()) {
    if (!import_started) {
      const int64_t total_rows = statement.ColumnInt64(0);
      const uint32_t total_count = static_cast<uint32_t>(std::clamp<int64_t>(
          total_rows, 0, std::numeric_limits<uint32_t>::max()));
      bridge_->NotifyHistoryItemsImportStarted(total_count);
      import_started = true;
    }

    GURL url(statement.ColumnStringView(1));
    if (!CanImportUrl(url)) {
      continue;
    }

    user_data_importer::ImporterURLRow row(url);
    row.title = statement.ColumnString16(2);
    row.visit_count = std::max(0, statement.ColumnInt(3));
    row.typed_count = std::max(0, statement.ColumnInt(4));
    row.last_visit = ChromeTimeFromWindowsEpochMicros(statement.ColumnInt64(5));
    row.hidden = statement.ColumnInt(6) != 0;
    rows.push_back(std::move(row));

    if (rows.size() == kBatchSize) {
      bridge_->SetHistoryItems(rows, user_data_importer::VISIT_SOURCE_BROWSED);
      rows.clear();
    }
  }

  if (!import_started && !cancelled()) {
    bridge_->NotifyHistoryItemsImportStarted(0);
  }
  if (!rows.empty() && !cancelled()) {
    bridge_->SetHistoryItems(rows, user_data_importer::VISIT_SOURCE_BROWSED);
  }
}

void ChromeImporter::ImportAutofillFormData() {
  base::ScopedBlockingCall scoped_blocking_call(FROM_HERE,
                                                base::BlockingType::MAY_BLOCK);
  sql::DatabaseOptions options;
  options.set_read_only(true);
  sql::Database database(options, kDatabaseTag);
  if (!database.Open(source_path_.AppendASCII("Web Data"))) {
    return;
  }

  sql::Statement statement(database.GetUniqueStatement(
      "SELECT (SELECT COUNT(*) FROM autofill WHERE value != ''), "
      "name, value, count, date_created, date_last_used "
      "FROM autofill WHERE value != '' ORDER BY date_last_used"));
  if (!statement.is_valid()) {
    return;
  }

  constexpr size_t kBatchSize = 1000;
  std::vector<ImporterAutofillFormDataEntry> entries;
  entries.reserve(kBatchSize);
  bool import_started = false;
  while (statement.Step() && !cancelled()) {
    if (!import_started) {
      const int64_t total_entries = statement.ColumnInt64(0);
      const uint32_t total_count = static_cast<uint32_t>(std::clamp<int64_t>(
          total_entries, 0, std::numeric_limits<uint32_t>::max()));
      bridge_->NotifyAutofillFormDataImportStarted(total_count);
      import_started = true;
    }

    ImporterAutofillFormDataEntry entry;
    entry.name = statement.ColumnString16(1);
    entry.value = statement.ColumnString16(2);
    entry.times_used = std::max(0, statement.ColumnInt(3));
    entry.first_used = base::Time::FromTimeT(statement.ColumnInt64(4));
    entry.last_used = base::Time::FromTimeT(statement.ColumnInt64(5));
    entries.push_back(std::move(entry));

    if (entries.size() == kBatchSize) {
      bridge_->SetAutofillFormData(entries);
      entries.clear();
    }
  }

  if (!import_started && !cancelled()) {
    bridge_->NotifyAutofillFormDataImportStarted(0);
  }
  if (!entries.empty() && !cancelled()) {
    bridge_->SetAutofillFormData(entries);
  }
}
