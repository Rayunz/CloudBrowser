// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_PERFORMANCE_MANAGER_POLICIES_DOWNLOAD_DISCARD_PROTECTION_WIN_H_
#define CHROME_BROWSER_PERFORMANCE_MANAGER_POLICIES_DOWNLOAD_DISCARD_PROTECTION_WIN_H_

#include <optional>

#include "chrome/browser/performance_manager/policies/cannot_discard_reason.h"

namespace content {
class WebContents;
}

namespace performance_manager::policies {

// Checks downloads in the tab's own browser context on the UI thread.
std::optional<CannotDiscardReason> GetDownloadDiscardProtection(
    content::WebContents& contents);

}  // namespace performance_manager::policies

#endif  // CHROME_BROWSER_PERFORMANCE_MANAGER_POLICIES_DOWNLOAD_DISCARD_PROTECTION_WIN_H_
