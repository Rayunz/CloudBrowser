// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/webui/new_tab_page/cloud_home.h"

#include <cmath>
#include <memory>
#include <optional>
#include <string>
#include <utility>

#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/strings/string_number_conversions.h"
#include "base/time/time.h"
#include "base/values.h"
#include "chrome/browser/profiles/profile.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_ui.h"
#include "content/public/browser/web_ui_message_handler.h"
#include "net/base/load_flags.h"
#include "net/base/url_util.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/shared_url_loader_factory.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "url/gurl.h"

namespace cloudbrowser {
namespace {

// Keep the privileged new-tab page's connect-src policy local. Only the two
// fixed weather endpoints below can be requested, without profile cookies.
GURL ForecastUrl(const base::DictValue& city) {
  const auto lat = city.FindDouble("lat");
  const auto lon = city.FindDouble("lon");
  if (!lat || !lon || std::abs(*lat) > 90 || std::abs(*lon) > 180) {
    return {};
  }
  GURL url("https://api.open-meteo.com/v1/forecast?timezone=auto&forecast_days=4"
           "&wind_speed_unit=ms&current=temperature_2m,apparent_temperature,"
           "relative_humidity_2m,is_day,weather_code,wind_speed_10m"
           "&daily=weather_code,temperature_2m_max,temperature_2m_min");
  url = net::AppendQueryParameter(
      url, "latitude", base::NumberToString(std::round(*lat * 100) / 100));
  return net::AppendQueryParameter(
      url, "longitude", base::NumberToString(std::round(*lon * 100) / 100));
}

class WeatherHandler : public content::WebUIMessageHandler {
 public:
  void RegisterMessages() override {
    web_ui()->RegisterMessageCallback(
        "cloudWeather", base::BindRepeating(&WeatherHandler::Handle,
                                            base::Unretained(this)));
  }

 private:
  struct Request {
    std::string callback;
    std::unique_ptr<network::SimpleURLLoader> loader;
  };

  void OnJavascriptDisallowed() override {
    search_ = {};
    forecast_ = {};
  }

  void Handle(const base::ListValue& args) {
    if (args.size() != 3 || !args[0].is_string() || !args[1].is_string()) {
      return;
    }
    AllowJavascript();
    auto* contents = web_ui()->GetWebContents();
    const auto& action = args[1].GetString();
    GURL url;
    if (action == "forecast" && args[2].is_dict()) {
      url = ForecastUrl(args[2].GetDict());
    } else if (action == "search" && args[2].is_string() &&
               contents->HasRecentInteraction()) {
      const auto& name = args[2].GetString();
      if (!name.empty() && name.size() <= 256) {
        url = net::AppendQueryParameter(
            GURL("https://geocoding-api.open-meteo.com/v1/search?count=6"
                 "&language=ru&format=json"),
            "name", name);
      }
    }
    if (!url.is_valid() || contents->GetVisibility() != content::Visibility::VISIBLE) {
      ResolveJavascriptCallback(args[0], base::Value());
      return;
    }

    auto& pending = action == "search" ? search_ : forecast_;
    if (pending.loader) {
      Complete(pending, std::nullopt);
    }
    constexpr auto annotation = net::DefineNetworkTrafficAnnotation(
        "cloudbrowser_home_weather", R"(
          semantics {
            sender: "CloudBrowser weather"
            description: "Displays the forecast for the selected city on the new tab page."
            trigger: "A visible new tab needs fresh weather or the user searches for a city."
            data: "Rounded city coordinates for the forecast, or the submitted city name for search."
            destination: OTHER
            destination_other: "Open-Meteo"
          }
          policy {
            cookies_allowed: NO
            setting: "Show weather on the new tab page in Appearance."
            policy_exception_justification: "User-configurable new tab widget."
          })");
    auto request = std::make_unique<network::ResourceRequest>();
    request->url = url;
    request->credentials_mode = network::mojom::CredentialsMode::kOmit;
    request->redirect_mode = network::mojom::RedirectMode::kError;
    request->load_flags = net::LOAD_DISABLE_CACHE;
    pending.callback = args[0].GetString();
    pending.loader = network::SimpleURLLoader::Create(std::move(request), annotation);
    pending.loader->SetTimeoutDuration(base::Seconds(10));
    // Both in-flight requests are owned by this handler. Resetting a loader
    // cancels its completion callback, including on navigation.
    pending.loader->DownloadToString(
        Profile::FromWebUI(web_ui())->GetURLLoaderFactory().get(),
        base::BindOnce(&WeatherHandler::Complete, base::Unretained(this),
                       std::ref(pending)),
        64 * 1024);
  }

  void Complete(Request& pending, std::optional<std::string> body) {
    auto callback = std::move(pending.callback);
    pending.loader.reset();
    auto data = body ? base::JSONReader::ReadDict(*body, base::JSON_PARSE_RFC)
                     : std::nullopt;
    if (data && !data->FindBool("error").value_or(false)) {
      ResolveJavascriptCallback(callback, *data);
    } else {
      ResolveJavascriptCallback(callback, base::Value());
    }
  }

  Request search_;
  Request forecast_;
};

}  // namespace

void SetupWeather(content::WebUI* web_ui) {
  web_ui->AddMessageHandler(std::make_unique<WeatherHandler>());
}

}  // namespace cloudbrowser
