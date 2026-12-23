// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/performance_manager/policies/download_discard_protection_win.h"

#include <map>
#include <memory>
#include <set>
#include <utility>

#include "base/functional/bind.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_multi_source_observation.h"
#include "base/scoped_observation.h"
#include "base/supports_user_data.h"
#include "chrome/browser/download/simple_download_manager_coordinator_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_key.h"
#include "components/download/public/common/download_item.h"
#include "components/download/public/common/simple_download_manager.h"
#include "components/download/public/common/simple_download_manager_coordinator.h"
#include "components/keyed_service/core/keyed_service_base_factory.h"
#include "content/public/browser/browser_context.h"
#include "content/public/browser/download_item_utils.h"
#include "content/public/browser/web_contents.h"

namespace performance_manager::policies {
namespace {

using Coordinator = download::SimpleDownloadManagerCoordinator;
using download::DownloadItem;

const char kDownloadTrackerKey[] = "DiscardEligibilityPolicy.DownloadTracker";

// The coordinator follows both the in-progress and full download managers.
// Index existing downloads per context, then observe only resumable or active
// items. Don't request history or install an observer on every history entry.
// Even DownloadManager::InProgressCount() would scan history for every tab.
class DownloadTracker final : public base::SupportsUserData::Data,
                              public Coordinator::Observer,
                              public DownloadItem::Observer {
 public:
  explicit DownloadTracker(Coordinator* coordinator) {
    coordinator_observation_.Observe(coordinator);
    ObserveExistingDownloads();
    if (!coordinator->initialized()) {
      // With deferred history loading, restored items may enter the active
      // cache after our snapshot but before OnDownloadCreated is dispatched.
      coordinator->WaitForActiveDownloadsInitialization(base::BindOnce(
          &DownloadTracker::OnActiveDownloadsReady, weak_factory_.GetWeakPtr()));
    }
  }

  std::optional<CannotDiscardReason> GetProtection(
      const content::WebContents& contents) const {
    if (owners_.contains(contents.GetUniqueToken())) {
      return CannotDiscardReason::kActiveDownload;
    }
    if (owners_.contains(std::nullopt)) {
      return CannotDiscardReason::kUnattributedDownload;
    }
    return std::nullopt;
  }

 private:
  void ObserveExistingDownloads() {
    download::SimpleDownloadManager::DownloadVector items;
    coordinator_observation_.GetSource()->GetAllDownloads(&items);
    for (DownloadItem* item : items) {
      OnDownloadCreated(item);
    }
  }

  void OnActiveDownloadsReady() {
    // A fully initialized manager has already reported its items individually.
    auto* coordinator = coordinator_observation_.GetSource();
    if (coordinator && !coordinator->initialized()) {
      ObserveExistingDownloads();
    }
  }

  // Coordinator::Observer:
  void OnManagerGoingDown(Coordinator* coordinator) override {
    coordinator_observation_.Reset();
    item_observations_.RemoveAllObservations();
    active_.clear();
    owners_.clear();
  }

  void OnDownloadCreated(DownloadItem* item) override {
    // An item can be reported again when the full manager takes it over.
    if (!item->IsDone() && !item_observations_.IsObservingSource(item)) {
      item_observations_.AddObservation(item);
      OnDownloadUpdated(item);
    }
  }

  // DownloadItem::Observer:
  void OnDownloadUpdated(DownloadItem* item) override {
    if (item->GetState() == DownloadItem::IN_PROGRESS) {
      // The original tab remains identifiable even after navigating away.
      // Background transfers may have no tab. Protect this profile while
      // those are running, but don't pin the whole profile on a paused item.
      auto* source = content::DownloadItemUtils::GetOriginalWebContents(item);
      if (source || !item->IsPaused()) {
        std::optional<content::WebContents::UniqueToken> owner;
        if (source) {
          owner = source->GetOutermostWebContents()->GetUniqueToken();
        }
        auto it = active_.find(item);
        if (it == active_.end()) {
          active_.emplace(item, owners_.insert(owner));
        } else if (*it->second != owner) {
          // The source may have closed while the download kept running.
          owners_.erase(it->second);
          it->second = owners_.insert(owner);
        }
        return;
      }
    }
    RemoveActiveDownload(item);
    // Keep listening for resumptions of interrupted downloads.
    if (item->IsDone()) {
      item_observations_.RemoveObservation(item);
    }
  }

  void OnDownloadRemoved(DownloadItem* item) override {
    RemoveActiveDownload(item);
    item_observations_.RemoveObservation(item);
  }

  void OnDownloadDestroyed(DownloadItem* item) override {
    OnDownloadRemoved(item);
  }

  void RemoveActiveDownload(DownloadItem* item) {
    auto it = active_.find(item);
    if (it != active_.end()) {
      owners_.erase(it->second);
      active_.erase(it);
    }
  }

  // One entry per active download, including multiple downloads from a tab.
  // Tokens don't keep a tab alive or alias a new tab after its destruction.
  using Owners = std::multiset<std::optional<content::WebContents::UniqueToken>>;
  Owners owners_;
  std::map<raw_ptr<DownloadItem>, Owners::iterator> active_;
  base::ScopedMultiSourceObservation<DownloadItem, DownloadItem::Observer>
      item_observations_{this};
  base::ScopedObservation<Coordinator, Coordinator::Observer>
      coordinator_observation_{this};
  base::WeakPtrFactory<DownloadTracker> weak_factory_{this};
};

}  // namespace

std::optional<CannotDiscardReason> GetDownloadDiscardProtection(
    content::WebContents& contents) {
  auto* context = contents.GetBrowserContext();
  if (context->ShutdownStarted()) {
    return std::nullopt;
  }
  auto* tracker = static_cast<DownloadTracker*>(
      context->GetUserData(&kDownloadTrackerKey));
  if (!tracker) {
    // Never start a download manager or load its history for a discard check.
    auto* key = Profile::FromBrowserContext(context)->GetProfileKey();
    const KeyedServiceBaseFactory* factory =
        SimpleDownloadManagerCoordinatorFactory::GetInstance();
    if (!key || !factory->IsServiceCreated(key)) {
      return std::nullopt;
    }
    auto data = std::make_unique<DownloadTracker>(
        SimpleDownloadManagerCoordinatorFactory::GetForKey(key));
    tracker = data.get();
    context->SetUserData(&kDownloadTrackerKey, std::move(data));
  }
  return tracker->GetProtection(contents);
}

}  // namespace performance_manager::policies
