// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_COMMON_CLOUDBROWSER_PREFS_H_
#define CHROME_COMMON_CLOUDBROWSER_PREFS_H_

namespace cloudbrowser {
// Performance policies apply to all windows. Everything else is per profile.
inline constexpr char kGameMode[] = "cloudbrowser.game_mode";
inline constexpr char kMemoryThreshold[] = "cloudbrowser.memory_threshold_percent";
inline constexpr char kShield[] = "cloudbrowser.shield";
inline constexpr char kExceptions[] = "cloudbrowser.shield_exceptions";
inline constexpr char kTheme[] = "cloudbrowser.theme";
inline constexpr char kShieldId[] = "pabgfleclpeghikeecahmkkidcplcbph";
}  // namespace cloudbrowser

#endif  // CHROME_COMMON_CLOUDBROWSER_PREFS_H_
