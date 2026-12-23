// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/webui/new_tab_page/cloud_home.h"

#include <windows.h>

#include <memory>
#include <string>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/process/process_metrics.h"
#include "base/time/time.h"
#include "base/values.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/performance_manager/policies/memory_saver_mode_policy.h"
#include "chrome/browser/performance_manager/public/user_tuning/user_performance_tuning_manager.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/common/cloudbrowser_prefs.h"
#include "components/performance_manager/public/decorators/page_live_state_decorator.h"
#include "components/performance_manager/public/graph/page_node.h"
#include "components/performance_manager/public/performance_manager.h"
#include "components/performance_manager/public/resource_attribution/queries.h"
#include "components/performance_manager/public/user_tuning/prefs.h"
#include "components/prefs/pref_service.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_ui.h"
#include "content/public/browser/web_ui_message_handler.h"

namespace cloudbrowser {
namespace {
namespace pm = performance_manager;
namespace ra = resource_attribution;
using Policy = pm::policies::MemorySaverModePolicy;
using Manager = pm::user_tuning::UserPerformanceTuningManager;

// One in-flight OS measurement even when several windows show the dashboard.
// Never cache titles or retain profiles, nodes or WebContents between samples.
using Reply = base::OnceCallback<void(const ra::QueryResultMap&)>;
void Measure(Reply reply) {
  static base::NoDestructor<std::vector<Reply>> pending;
  pending->push_back(std::move(reply));
  if (pending->size() > 1) {
    return;
  }
  ra::QueryBuilder()
      .AddAllContextsOfType<ra::PageContext>()
      .AddAllContextsOfType<ra::ProcessContext>()
      .AddResourceType(ra::ResourceType::kMemorySummary)
      .QueryOnce(base::BindOnce([](const ra::QueryResultMap& results) {
        std::vector<Reply> replies;
        replies.swap(*pending);
        for (auto& callback : replies) {
          std::move(callback).Run(results);
        }
      }));
}

base::Value MiB(base::ByteSize bytes) {
  return bytes.is_zero() ? base::Value() : base::Value(bytes.InMiBF());
}

uint64_t Ticks(FILETIME time) {
  return (static_cast<uint64_t>(time.dwHighDateTime) << 32) | time.dwLowDateTime;
}

class MemoryHandler : public content::WebUIMessageHandler {
 public:
  void RegisterMessages() override {
    web_ui()->RegisterMessageCallback(
        "cloudMemory", base::BindRepeating(&MemoryHandler::Handle,
                                           base::Unretained(this)));
  }

 private:
  void OnJavascriptDisallowed() override {
    weak_factory_.InvalidateWeakPtrs();
    pending_ = false;
    last_sample_ = {};
  }

  base::Value CpuUsage() {
    FILETIME idle, kernel, user;
    base::Value value;
    const auto now = base::TimeTicks::Now();
    if (GetSystemTimes(&idle, &kernel, &user)) {
      // Windows includes idle time in the kernel counter.
      const uint64_t total = Ticks(kernel) + Ticks(user);
      const uint64_t free = Ticks(idle);
      if (!last_sample_.is_null() && now - last_sample_ < base::Seconds(10) &&
          total > total_ticks_ && free >= idle_ticks_ &&
          free - idle_ticks_ <= total - total_ticks_) {
        value = base::Value(100.0 - 100.0 * (free - idle_ticks_) /
                                       (total - total_ticks_));
      }
      last_sample_ = now;
      total_ticks_ = total;
      idle_ticks_ = free;
    }
    return value;
  }

  void Handle(const base::ListValue& args) {
    if (args.size() != 3 || !args[0].is_string() || !args[1].is_string() ||
        !args[2].is_int()) {
      return;
    }
    AllowJavascript();
    const auto& action = args[1].GetString();
    const int value = args[2].GetInt();
    auto* contents = web_ui()->GetWebContents();
    const bool visible = contents->GetVisibility() == content::Visibility::VISIBLE;
    if (action == "snapshot") {
      if (visible && pm::PerformanceManager::IsAvailable() && !pending_) {
        pending_ = true;
        Measure(base::BindOnce(&MemoryHandler::Snapshot,
                               weak_factory_.GetWeakPtr(), args[0].GetString()));
      } else {
        ResolveJavascriptCallback(args[0], base::Value());
      }
      return;
    }

    const bool allowed = visible && contents->HasRecentInteraction();
    if (action == "optimize") {
      auto* policy = Policy::GetInstance();
      int count = allowed && policy ? policy->OptimizeProfile(
          Profile::FromWebUI(web_ui())->UniqueToken()) : -1;
      ResolveJavascriptCallback(args[0], base::Value(count));
      return;
    }
    bool ok = false;
    if (allowed && action == "auto" && (value == 0 || value == 1) &&
        Manager::HasInstance() && !Manager::GetInstance()->IsMemorySaverModeManaged()) {
      Manager::GetInstance()->SetMemorySaverModeEnabled(value == 1);
      ok = true;
    } else if (allowed && action == "threshold" && value >= 20 && value <= 95) {
      g_browser_process->local_state()->SetInteger(kMemoryThreshold, value);
      ok = true;
    }
    ResolveJavascriptCallback(args[0], base::Value(ok));
  }

  void Snapshot(std::string callback, const ra::QueryResultMap& results) {
    pending_ = false;
    if (!pm::PerformanceManager::IsAvailable() ||
        web_ui()->GetWebContents()->GetVisibility() != content::Visibility::VISIBLE) {
      ResolveJavascriptCallback(callback, base::Value());
      return;
    }
    base::DictValue data;
    base::SystemMemoryInfo info;
    if (base::GetSystemMemoryInfo(&info) && info.total.is_positive()) {
      data.Set("totalMiB", info.total.InMiBF());
      data.Set("availableMiB", info.GetAvailablePhysicalMemory().InMiBF());
    } else {
      data.Set("totalMiB", base::Value());
      data.Set("availableMiB", base::Value());
    }
    data.Set("cpu", CpuUsage());
    base::ByteSize footprint;
    for (const auto& [context, result] : results) {
      // Page results apportion the same processes; never add them here.
      if (ra::ContextIs<ra::ProcessContext>(context) && result.memory_summary_result) {
        footprint += result.memory_summary_result->private_footprint;
      }
    }
    data.Set("browserMiB", MiB(footprint));
    auto* prefs = g_browser_process->local_state();
    data.Set("auto", pm::user_tuning::prefs::GetCurrentMemorySaverModeState(prefs) !=
                         pm::user_tuning::prefs::MemorySaverModeState::kDisabled);
    data.Set("managed", !Manager::HasInstance() ||
                            Manager::GetInstance()->IsMemorySaverModeManaged());
    data.Set("game", prefs->GetBoolean(kGameMode));
    data.Set("threshold", Policy::ThresholdPercent());
    data.Set("heavyMiB", Policy::HeavyTabMiB());

    base::ListValue rows;
    auto* profile = Profile::FromWebUI(web_ui());
    for (const auto* page : pm::PerformanceManager::GetGraph()->GetAllPageNodes()) {
      if (page->GetType() != pm::PageType::kTab ||
          page->GetBrowserContextID() != profile->UniqueToken()) {
        continue;
      }
      auto* contents = page->GetWebContents().get();
      auto* tab = contents ? tabs::TabInterface::MaybeGetFromContents(contents)
                           : nullptr;
      if (!tab || contents->IsBeingDestroyed()) {
        continue;
      }
      const auto* live = pm::PageLiveStateDecorator::Data::FromPageNode(page);
      const bool discarded = (live && live->IsDiscarded()) || contents->WasDiscarded();
      const auto it = results.find(page->GetResourceContext());
      base::ByteSize bytes;
      if (!discarded && it != results.end() && it->second.memory_summary_result) {
        bytes = it->second.memory_summary_result->private_footprint;
      }
      base::DictValue row;
      row.Set("id", static_cast<int>(tab->GetHandle().raw_value()));
      row.Set("title", contents->GetTitle().substr(0, 256));
      row.Set("active", tab->IsActivated() || tab->IsVisible());
      row.Set("discarded", discarded);
      row.Set("protected", !discarded && !Policy::CanOptimize(page));
      row.Set("mib", MiB(bytes));
      rows.Append(std::move(row));
    }
    data.Set("tabs", std::move(rows));
    ResolveJavascriptCallback(callback, data);
  }

  bool pending_ = false;
  uint64_t total_ticks_ = 0;
  uint64_t idle_ticks_ = 0;
  base::TimeTicks last_sample_;
  base::WeakPtrFactory<MemoryHandler> weak_factory_{this};
};

}  // namespace

void SetupMemory(content::WebUI* web_ui) {
  web_ui->AddMessageHandler(std::make_unique<MemoryHandler>());
}

}  // namespace cloudbrowser
