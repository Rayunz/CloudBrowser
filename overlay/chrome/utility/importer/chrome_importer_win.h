// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_UTILITY_IMPORTER_CHROME_IMPORTER_WIN_H_
#define CHROME_UTILITY_IMPORTER_CHROME_IMPORTER_WIN_H_

#include <stdint.h>

#include "base/files/scoped_temp_dir.h"
#include "chrome/utility/importer/importer.h"

class ChromeImporter : public Importer {
 public:
  ChromeImporter();

  ChromeImporter(const ChromeImporter&) = delete;
  ChromeImporter& operator=(const ChromeImporter&) = delete;

  void StartImport(const user_data_importer::SourceProfile& source_profile,
                   uint16_t items,
                   ImporterBridge* bridge) override;

 private:
  ~ChromeImporter() override;

  base::FilePath GetCopiedSourcePath(const base::FilePath& file_name);
  void ImportBookmarks();
  void ImportHistory();
  void ImportAutofillFormData();

  base::FilePath source_path_;
  base::ScopedTempDir temp_dir_;
};

#endif  // CHROME_UTILITY_IMPORTER_CHROME_IMPORTER_WIN_H_
