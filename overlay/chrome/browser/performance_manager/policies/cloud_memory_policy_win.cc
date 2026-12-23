// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/performance_manager/policies/memory_saver_mode_policy.h"

#include <algorithm>
#include <tuple>
#include <vector>

#include "base/feature_list.h"
#include "base/process/process_metrics.h"
#include "base/system/sys_info.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/performance_manager/policies/discard_eligibility_policy.h"
#include "chrome/browser/performance_manager/policies/page_discarding_helper.h"
#include "chrome/common/cloudbrowser_prefs.h"
#include "components/performance_manager/public/decorators/page_live_state_decorator.h"
#include "components/performance_manager/public/features.h"
#include "components/prefs/pref_service.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/web_contents.h"

namespace performance_manager::policies {
namespace {
using Mode = user_tuning::prefs::MemorySaverModeAggressiveness;
constexpr auto kProactive = DiscardEligibilityPolicy::DiscardReason::PROACTIVE;

struct Candidate {
  base::WeakPtr<const PageNode> page;
  bool heavy;
  base::TimeDelta idle;
  base::ByteSize footprint;
};
}  // namespace

// static
int MemorySaverModePolicy::ThresholdPercent() {
  auto* prefs = g_browser_process ? g_browser_process->local_state() : nullptr;
  return prefs && prefs->FindPreference(cloudbrowser::kMemoryThreshold)
             ? std::clamp(prefs->GetInteger(cloudbrowser::kMemoryThreshold), 20,
                          95)
             : 80;
}

// static
int MemorySaverModePolicy::HeavyTabMiB() {
  return static_cast<int>(std::clamp<uint64_t>(
      base::SysInfo::AmountOfTotalPhysicalMemory().InMiB() / 32, 256, 800));
}

// static
bool MemorySaverModePolicy::CanOptimize(const PageNode* page) {
  if (page->GetType() != PageType::kTab || page->IsVisible() ||
      page->IsFocused() || !page->GetMainFrameUrl().SchemeIsHTTPOrHTTPS() ||
      page->GetLoadingState() != PageNode::LoadingState::kLoadedIdle ||
      base::FeatureList::IsEnabled(features::kDisableTabDiscarding)) {
    return false;
  }
  auto* contents = page->GetWebContents().get();
  if (!contents || contents->IsBeingDestroyed() || contents->IsLoading() ||
      contents->WasDiscarded() || contents->IsCurrentlyAudible()) {
    return false;
  }
  const auto* tab = tabs::TabInterface::MaybeGetFromContents(contents);
  if (!tab || tab->IsActivated() || tab->IsVisible() || tab->IsPinned() ||
      tab->IsSplit()) {
    return false;
  }
  const auto* policy = DiscardEligibilityPolicy::GetFromGraph(page->GetGraph());
  // Automatic passes enforce their own age window before reaching here.
  return policy && policy->CanDiscard(page, kProactive,
                                      /*ignore_recent_visibility=*/true) ==
                       CanDiscardResult::kEligible;
}

void MemorySaverModePolicy::CheckMemory() {
  base::SystemMemoryInfo info;
  if (!memory_saver_mode_enabled_ || !base::GetSystemMemoryInfo(&info) ||
      info.total.is_zero()) {
    return;
  }
  const double used = 100.0 * (1 - info.GetAvailablePhysicalMemory().InBytesF() /
                                        info.total.InBytesF());
  const bool pressure = used >= ThresholdPercent();
  const auto now = base::TimeTicks::Now();
  if (!pressure) {
    // With ample RAM only look for long-idle, large pages or excess tabs.
    if (!last_idle_scan_.is_null() && now - last_idle_scan_ < base::Minutes(5)) {
      return;
    }
    last_idle_scan_ = now;
  }
  Reclaim(nullptr, pressure, pressure && (used >= 92 ||
      info.GetAvailablePhysicalMemory() < base::MiB(512)));
}

int MemorySaverModePolicy::OptimizeProfile(const base::UnguessableToken& id) {
  return Reclaim(&id, false, false);
}

int MemorySaverModePolicy::Reclaim(const base::UnguessableToken* context_id,
                                   bool under_pressure,
                                   bool critical) {
  auto* graph = GetOwningGraph();
  auto* helper = graph ? PageDiscardingHelper::GetFromGraph(graph) : nullptr;
  if (!helper) {
    return -1;
  }
  const auto now = base::TimeTicks::Now();
  const bool manual = context_id != nullptr;
  if (memory_coordinator_policy_ && (manual || under_pressure) &&
      (last_cache_release_.is_null() ||
       now - last_cache_release_ >= (manual ? base::Seconds(30) : base::Minutes(5)))) {
    last_cache_release_ = now;
    memory_coordinator_policy_->ReleaseUnusedMemory();
  }

  const auto heavy_limit = base::MiB(static_cast<uint64_t>(HeavyTabMiB()));
  const int factor = mode_ == Mode::kConservative ? 3 :
                     mode_ == Mode::kMedium ? 2 : 1;
  const auto min_idle = critical ? base::Minutes(1) :
                        under_pressure ? base::Minutes(factor) :
                                         base::Minutes(10 * factor);
  const size_t warm_tabs = std::clamp<uint64_t>(
      base::SysInfo::AmountOfTotalPhysicalMemory().InMiB() / 1024, 6, 24);
  size_t loaded = 0;
  std::vector<Candidate> candidates;
  for (const PageNode* page : graph->GetAllPageNodes()) {
    if (page->GetType() != PageType::kTab ||
        (manual && page->GetBrowserContextID() != *context_id) ||
        !page->GetPrimaryMainFrameNode()) {
      continue;
    }
    const auto* live = PageLiveStateDecorator::Data::FromPageNode(page);
    if (live && live->IsDiscarded()) {
      continue;
    }
    ++loaded;
    const auto idle = std::min(now - page->GetLastVisibilityChangeTime(),
                               page->GetTimeSinceLastNavigation());
    if ((!manual && idle < min_idle) || !CanOptimize(page)) {
      continue;
    }
    // This is the existing graph estimate. Never substitute a guessed number
    // or start an OS memory dump on a background timer.
    const auto size = page->EstimatePrivateFootprintSize();
    candidates.push_back({page->GetWeakPtr(), size >= heavy_limit, idle, size});
  }
  // Prefer outliers, then the oldest pages. Partial sorting bounds work for
  // large sessions. Re-evaluate RAM on the next tick instead of draining tabs.
  const size_t limit = manual ? 8 : critical ? 3 : 1;
  const size_t count = std::min(candidates.size(), limit);
  std::partial_sort(candidates.begin(), candidates.begin() + count,
                    candidates.end(), [](const Candidate& a, const Candidate& b) {
                      return std::tie(a.heavy, a.idle, a.footprint) >
                             std::tie(b.heavy, b.idle, b.footprint);
                    });
  int discarded = 0;
  for (size_t i = 0; i < count; ++i) {
    const auto& candidate = candidates[i];
    if (!manual && !under_pressure && !candidate.heavy && loaded <= warm_tabs) {
      break;
    }
    // Discard can synchronously replace WebContents or remove a page. Use
    // weak nodes and let the helper repeat all eligibility checks per tab.
    if (candidate.page && helper->ImmediatelyDiscardMultiplePages(
                              {candidate.page.get()}, kProactive)) {
      ++discarded;
    }
  }
  return discarded;
}

}  // namespace performance_manager::policies
