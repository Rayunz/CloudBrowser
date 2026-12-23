// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/webui/new_tab_page/cloud_home.h"

#include <array>
#include <memory>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/base_paths.h"
#include "base/command_line.h"
#include "base/containers/flat_set.h"
#include "base/feature_list.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/path_service.h"
#include "base/process/launch.h"
#include "base/scoped_observation.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/cancelable_task_tracker.h"
#include "base/task/thread_pool.h"
#include "base/uuid.h"
#include "base/values.h"
#include "chrome/app/chrome_command_ids.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/history/history_service_factory.h"
#include "chrome/browser/platform_util.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/search_engines/template_url_service_factory.h"
#include "chrome/browser/tab_group_sync/tab_group_sync_service_factory.h"
#include "chrome/browser/themes/theme_service.h"
#include "chrome/browser/themes/theme_service_factory.h"
#include "chrome/browser/ui/browser_commands.h"
#include "chrome/browser/ui/browser_tabstrip.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/saved_tab_groups/saved_tab_group_utils.h"
#include "chrome/browser/ui/tabs/tab_group_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/ui_features.h"
#include "chrome/browser/ui/webui/favicon_source.h"
#include "chrome/browser/ui/webui/webui_embedding_context.h"
#include "chrome/common/cloudbrowser_prefs.h"
#include "chrome/common/webui_url_constants.h"
#include "chrome/grit/browser_resources.h"
#include "components/favicon_base/favicon_url_parser.h"
#include "components/history/core/browser/history_service.h"
#include "components/history/core/browser/history_service_observer.h"
#include "components/history/core/browser/history_types.h"
#include "components/prefs/pref_service.h"
#include "components/saved_tab_groups/public/saved_tab_group.h"
#include "components/saved_tab_groups/public/tab_group_sync_service.h"
#include "components/search_engines/template_url.h"
#include "components/search_engines/template_url_service.h"
#include "components/tab_groups/tab_group_visual_data.h"
#include "content/public/browser/url_data_source.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_ui.h"
#include "content/public/browser/web_ui_data_source.h"
#include "content/public/browser/web_ui_message_handler.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/webui/webui_util.h"
#include "url/gurl.h"

namespace cloudbrowser {
namespace {

bool LaunchUpdater() {
  base::FilePath dir;
  if (!base::PathService::Get(base::DIR_EXE, &dir)) {
    return false;
  }
  base::CommandLine command(dir.AppendASCII("CloudUpdate.exe"));
  command.AppendArg("--check");
  return base::PathExists(command.GetProgram()) &&
         base::LaunchProcess(command, base::LaunchOptions()).IsValid();
}

bool ApplyTheme(Profile* profile, const std::string& name) {
  static constexpr struct {
    const char* name;
    SkColor color;
  } themes[] = {{"smoke", 0xff648498}, {"neon", 0xffaf63ff},
                {"ember", 0xffff654c}, {"ice", 0xff40c4ff},
                {"matrix", 0xff43d790}, {"light", 0xff4e91dc}};
  ThemeService* service = ThemeServiceFactory::GetForProfile(profile);
  if (!service || service->UsingPolicyTheme()) {
    return false;
  }
  for (const auto& theme : themes) {
    if (name == theme.name) {
      service->SetBrowserColorScheme(name == "light"
                                         ? ThemeService::BrowserColorScheme::kLight
                                         : ThemeService::BrowserColorScheme::kDark);
      service->SetUserColor(theme.color);
      profile->GetPrefs()->SetString(kTheme, name);
      return true;
    }
  }
  return false;
}

// Workspaces use the saved group store. No second copy of browsing history,
// no serializing private URLs and no closing other workspaces on a switch.
bool WorkspaceAction(BrowserWindowInterface* browser,
                     const std::string& action,
                     const std::string& value) {
  auto* strip = browser->GetTabStripModel();
  if (!strip->SupportsTabGroups()) {
    return false;
  }
  auto* service = tab_groups::TabGroupSyncServiceFactory::GetForProfile(
      browser->GetProfile());
  if (!service) {
    return false;
  }
  if (action == "all") {
    if (strip->GetFocusedGroup()) {
      strip->ExitFocusMode();
    }
    return true;
  }
  std::optional<tab_groups::TabGroupId> id;
  if (action == "open") {
    const auto guid = base::Uuid::ParseLowercase(value);
    if (!guid.is_valid()) {
      return false;
    }
    const auto group = service->GetGroup(guid);
    if (!group || group->saved_tabs().empty() || group->is_shared_tab_group()) {
      return false;
    }
    id = group->local_group_id();
    if (!id) {
      id = tab_groups::SavedTabGroupUtils::OpenSavedTabGroup(
          browser, guid, tab_groups::OpeningSource::kOpenedFromRevisitUi, service);
    }
    if (!id) {
      return false;
    }
    browser = tab_groups::SavedTabGroupUtils::GetBrowserWithTabGroupId(*id);
    if (!browser) {
      return false;
    }
    strip = browser->GetTabStripModel();
  } else if (action == "create" || action == "collect") {
    std::u16string name;
    base::TrimWhitespace(base::UTF8ToUTF16(value), base::TRIM_ALL, &name);
    if (name.empty() || name.size() > 48) {
      return false;
    }
    if (strip->GetFocusedGroup()) {
      strip->ExitFocusMode();
    }
    std::vector<int> indices;
    if (action == "collect") {
      for (int i = 0; i < strip->count(); ++i) {
        if (!strip->IsTabPinned(i) && !strip->GetTabGroupForTab(i) &&
            (i != strip->active_index() || strip->GetSplitForTab(i))) {
          indices.push_back(i);
        }
      }
      if (indices.empty()) {
        return false;
      }
    } else {
      int index = strip->active_index();
      if (strip->IsTabPinned(index) || strip->GetTabGroupForTab(index) ||
          strip->GetSplitForTab(index)) {
        auto* added = chrome::AddAndReturnTabAt(browser, GURL(), -1, true);
        if (!added) {
          return false;
        }
        index = strip->GetIndexOfWebContents(added);
      }
      indices.push_back(index);
    }
    id = strip->AddToNewGroup(indices);
    using Color = tab_groups::TabGroupColorId;
    constexpr std::array colors = {Color::kBlue, Color::kPurple, Color::kGreen,
                                   Color::kOrange, Color::kPink};
    const auto color = colors[service->ReadAllGroups().size() % colors.size()];
    strip->ChangeTabGroupVisuals(*id, tab_groups::TabGroupVisualData(
        name, color, /*is_collapsed=*/false), true);
  } else {
    return false;
  }
  if (!strip->group_model() || !strip->group_model()->ContainsTabGroup(*id)) {
    return false;
  }
  if (base::FeatureList::IsEnabled(features::kTabGroupsFocusing)) {
    strip->EnterFocusMode(*id);
  }
  tab_groups::SavedTabGroupUtils::FocusFirstTabOrWindowInOpenGroup(*id);
  return true;
}

class HomeHandler : public content::WebUIMessageHandler,
                    public history::HistoryServiceObserver {
 public:
  void RegisterMessages() override {
    web_ui()->RegisterMessageCallback("cloudHome", base::BindRepeating(
        &HomeHandler::Handle, base::Unretained(this)));
  }

 private:
  void OnJavascriptDisallowed() override {
    history_observation_.Reset();
    history_tasks_.TryCancelAll();
    weak_factory_.InvalidateWeakPtrs();
  }

  void HistoryServiceBeingDeleted(history::HistoryService*) override {
    history_observation_.Reset();
  }

  void OnURLVisited(history::HistoryService*,
                    const history::VisitedURLInfo&) override {
    HistoryChanged();
  }

  void OnURLsModified(history::HistoryService*,
                      const history::URLRows&) override {
    HistoryChanged();
  }

  void OnHistoryDeletions(history::HistoryService*,
                          const history::DeletionInfo&) override {
    HistoryChanged();
  }

  void HistoryChanged() {
    // Invalidate once, even during a large import. Hidden tabs wait until
    // they are shown again before requesting a new snapshot.
    history_observation_.Reset();
    if (IsJavascriptAllowed()) {
      FireWebUIListener("cloud-history-changed");
    }
  }

  void RecentSites(Profile* profile, const std::string& callback) {
    auto* service = HistoryServiceFactory::GetForProfile(
        profile, ServiceAccessType::IMPLICIT_ACCESS);
    if (!service) {
      ResolveJavascriptCallback(callback, base::ListValue());
      return;
    }
    if (!history_observation_.IsObserving()) {
      history_observation_.Observe(service);
    }
    history::QueryOptions options;
    options.max_count = 64;
    options.policy_for_404_visits = history::VisitQuery404sPolicy::kExclude404s;
    service->QueryHistory(
        u"", options,
        base::BindOnce(&HomeHandler::OnRecentSites, weak_factory_.GetWeakPtr(),
                       callback),
        &history_tasks_);
  }

  void OnRecentSites(const std::string& callback, history::QueryResults results) {
    // QueryHistory returns visible visits newest first. Keep the complete URL
    // of the latest page on each site, with some spare sites for hidden tiles.
    base::flat_set<std::string_view> seen;
    base::ListValue sites;
    for (const auto& row : results) {
      const GURL& url = row.url();
      if (row.hidden() || row.blocked_visit() || !url.SchemeIsHTTPOrHTTPS() ||
          url.has_username() || url.has_password() || url.spec().size() > 8192) {
        continue;
      }
      auto host = base::RemovePrefix(url.host(), "www.").value_or(url.host());
      if (!seen.insert(host).second) {
        continue;
      }
      base::DictValue site;
      site.Set("url", url.spec());
      site.Set("title", std::u16string_view(row.title()).substr(0, 256));
      site.Set("visit", base::NumberToString(row.visit_id()));
      sites.Append(std::move(site));
      if (sites.size() == 16) {
        break;
      }
    }
    ResolveJavascriptCallback(callback, sites);
  }

  void Reply(const std::string& callback, bool ok) {
    ResolveJavascriptCallback(base::Value(callback), base::Value(ok));
  }

  void Handle(const base::ListValue& args) {
    if (args.size() != 3 || !args[0].is_string() || !args[1].is_string() ||
        !args[2].is_string()) {
      return;
    }
    AllowJavascript();
    const auto& callback = args[0].GetString();
    const auto& action = args[1].GetString();
    const auto& value = args[2].GetString();
    auto* contents = web_ui()->GetWebContents();
    auto* browser = webui::GetBrowserWindowInterface(contents);
    auto* profile = Profile::FromWebUI(web_ui());
    auto* prefs = profile->GetPrefs();
    auto* local = g_browser_process->local_state();
    if (action == "recent") {
      return RecentSites(profile, callback);
    }
    if (action == "state") {
      base::DictValue state;
      state.Set("game", local->GetBoolean(kGameMode));
      state.Set("shield", prefs->GetBoolean(kShield));
      state.Set("exceptions", prefs->GetList(kExceptions).Clone());
      state.Set("theme", prefs->GetString(kTheme));
      ResolveJavascriptCallback(args[0], state);
      return;
    }
    if (action == "spaces") {
      base::ListValue groups;
      auto* service = tab_groups::TabGroupSyncServiceFactory::GetForProfile(profile);
      if (service) {
        for (auto* group : service->ReadAllGroups()) {
          if (group->is_shared_tab_group() || group->saved_tabs().empty()) {
            continue;
          }
          base::DictValue item;
          item.Set("id", group->saved_guid().AsLowercaseString());
          item.Set("name", group->title());
          item.Set("count", static_cast<int>(group->saved_tabs().size()));
          item.Set("color", static_cast<int>(group->color()));
          item.Set("active", browser && group->local_group_id() &&
              browser->GetTabStripModel()->GetFocusedGroup() == group->local_group_id());
          groups.Append(std::move(item));
        }
      }
      ResolveJavascriptCallback(args[0], groups);
      return;
    }
    if (!browser || browser->GetType() != BrowserWindowInterface::Type::TYPE_NORMAL ||
        browser->GetTabStripModel()->GetActiveWebContents() != contents ||
        !contents->HasRecentInteraction() || value.size() > 8192) {
      return Reply(callback, false);
    }
    if (action == "search") {
      auto* service = TemplateURLServiceFactory::GetForProfile(profile);
      auto* provider = service ? service->GetDefaultSearchProvider() : nullptr;
      GURL result;
      if (provider && !value.empty()) {
        result = GURL(provider->url_ref().ReplaceSearchTerms(
            TemplateURLRef::SearchTermsArgs(base::UTF8ToUTF16(value)),
            service->search_terms_data()));
      }
      ResolveJavascriptCallback(args[0], base::Value(
          result.SchemeIsHTTPOrHTTPS() ? result.spec() : std::string()));
      return;
    }
    if (action == "theme") {
      return Reply(callback, ApplyTheme(profile, value));
    }
    if (action == "show-key-file") {
      base::FilePath dir;
      if (!base::PathService::Get(base::DIR_EXE, &dir)) {
        return Reply(callback, false);
      }
      platform_util::ShowItemInFolder(profile, dir.AppendASCII("Gemini-API.cmd"));
      return Reply(callback, true);
    }
    if (action == "shield" || action == "game") {
      auto* target = action == "shield" ? prefs : local;
      const char* key = action == "shield" ? kShield : kGameMode;
      target->SetBoolean(key, value == "on");
      return Reply(callback, target->GetBoolean(key) == (value == "on"));
    }
    if (action == "exclude" || action == "protect") {
      const GURL url("https://" + value);
      if (!url.is_valid() || !url.has_host() || url.has_username() ||
          url.has_password() || url.host().size() > 253 ||
          !base::ContainsOnlyChars(url.host(), "abcdefghijklmnopqrstuvwxyz0123456789.-") ||
          url.host().front() == '.' || url.host().back() == '.') {
        return Reply(callback, false);
      }
      auto exceptions = prefs->GetList(kExceptions).Clone();
      exceptions.EraseValue(base::Value(url.host()));
      if (action == "exclude") {
        if (exceptions.size() >= 100) {
          return Reply(callback, false);
        }
        exceptions.Append(std::string(url.host()));
      }
      prefs->SetList(kExceptions, std::move(exceptions));
      return Reply(callback, true);
    }
    if (action == "update") {
      base::ThreadPool::PostTaskAndReplyWithResult(
          FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
          base::BindOnce(&LaunchUpdater),
          base::BindOnce(&HomeHandler::Reply, weak_factory_.GetWeakPtr(), callback));
      return;
    }
    if (action == "split" || action == "import" || action == "tabs") {
      const int command = action == "split" ? IDC_NEW_SPLIT_TAB :
                         action == "import" ? IDC_IMPORT_SETTINGS : IDC_TOGGLE_VERTICAL_TABS;
      const bool enabled = chrome::IsCommandEnabled(browser, command);
      Reply(callback, enabled);
      if (enabled) {
        chrome::ExecuteCommand(browser, command);
      }
      return;
    }
    Reply(callback, WorkspaceAction(browser, action, value));
  }

  base::ScopedObservation<history::HistoryService,
                          history::HistoryServiceObserver>
      history_observation_{this};
  base::CancelableTaskTracker history_tasks_;
  base::WeakPtrFactory<HomeHandler> weak_factory_{this};
};

}  // namespace

void SetupHome(content::WebUI* web_ui) {
  Profile* profile = Profile::FromWebUI(web_ui);
  content::URLDataSource::Add(
      profile, std::make_unique<FaviconSource>(
                   profile, chrome::FaviconUrlFormat::kFavicon2));
  auto* source = content::WebUIDataSource::CreateAndAdd(
      profile, chrome::kChromeUINewTabPageHost);
  webui::SetJSModuleDefaults(source);
  source->SetDefaultResource(IDR_CLOUD_HOME_HTML);
  source->AddResourcePath("home.css", IDR_CLOUD_HOME_CSS);
  source->AddResourcePath("home.js", IDR_CLOUD_HOME_JS);
  source->AddResourcePath("weather.js", IDR_CLOUD_WEATHER_JS);
  source->AddResourcePath("memory.js", IDR_CLOUD_MEMORY_JS);
  source->AddResourcePath("memory.css", IDR_CLOUD_MEMORY_CSS);
  source->AddResourcePath("editor.js", IDR_CLOUD_EDITOR_JS);
  source->AddResourcePath("editor.css", IDR_CLOUD_EDITOR_CSS);
  source->AddResourcePath("mist.webp", IDR_CLOUD_MIST);
  web_ui->AddMessageHandler(std::make_unique<HomeHandler>());
  SetupEditor(web_ui);
  SetupWeather(web_ui);
  SetupMemory(web_ui);
}

}  // namespace cloudbrowser
