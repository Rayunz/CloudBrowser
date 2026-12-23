// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_WEBUI_NEW_TAB_PAGE_CLOUD_HOME_H_
#define CHROME_BROWSER_UI_WEBUI_NEW_TAB_PAGE_CLOUD_HOME_H_

namespace content {
class WebUI;
}

namespace cloudbrowser {
void SetupHome(content::WebUI* web_ui);
void SetupEditor(content::WebUI* web_ui);
void SetupWeather(content::WebUI* web_ui);
void SetupMemory(content::WebUI* web_ui);
}  // namespace cloudbrowser

#endif  // CHROME_BROWSER_UI_WEBUI_NEW_TAB_PAGE_CLOUD_HOME_H_
