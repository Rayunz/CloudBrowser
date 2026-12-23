import {sendWithPromise} from 'chrome://resources/js/cr.js';

const $ = id => document.getElementById(id);
const cityKey = 'cloud.weather.city';
const cacheKey = 'cloud.weather.forecast';
const enabledKey = 'cloud.weather.enabled';
const defaultCity = {name:'Москва', lat:55.75, lon:37.62};
const minute = 60000;
const temperature = value => (Math.round(value) > 0 ? '+' : '') + Math.round(value) + '°';
const weather = (action, data) => sendWithPromise('cloudWeather', action, data);
const visible = () => !document.hidden && !$('home').hidden;
const enabled = () => read(enabledKey) !== false;
const locationId = city => `${Math.round(city.lat * 100)},${Math.round(city.lon * 100)}`;

function read(key) {
  try { return JSON.parse(localStorage.getItem(key)); }
  catch { return null; }
}

function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; }
  catch { return false; }
}

function validCity(city) {
  return typeof city?.name === 'string' && city.name.trim() &&
    Number.isFinite(city.lat) && Math.abs(city.lat) <= 90 &&
    Number.isFinite(city.lon) && Math.abs(city.lon) <= 180;
}

function selectedCity() {
  const city = read(cityKey);
  return validCity(city) ? city : defaultCity;
}

function validForecast(data) {
  const current = data?.current, daily = data?.daily;
  return Number.isFinite(current?.temperature_2m) && Number.isInteger(current.weather_code) &&
    (data.utc_offset_seconds == null || (Number.isFinite(data.utc_offset_seconds) && Math.abs(data.utc_offset_seconds) <= 86400)) &&
    Array.isArray(daily?.time) && daily.time.length === 4 && daily.time.every((date, i) =>
      typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) &&
      Number.isInteger(daily.weather_code?.[i]) && Number.isFinite(daily.temperature_2m_max?.[i]) &&
      Number.isFinite(daily.temperature_2m_min?.[i]));
}

function recent(time, minutes) {
  const age = Date.now() - time;
  return Number.isFinite(time) && age >= 0 && age < minutes * minute;
}

function needsUpdate(record, retryAt) {
  return !recent(record.time, 30) && (!recent(record.failed, 5) || record.failed === retryAt);
}

function condition(code, day = 1) {
  if (code === 0) return [day ? 'sun' : 'moon', 'Ясно'];
  if (code === 1 || code === 2) return [day ? 'partly' : 'cloud', code === 1 ? 'Малооблачно' : 'Переменная облачность'];
  if (code === 3) return ['cloud', 'Пасмурно'];
  if (code === 45 || code === 48) return ['fog', 'Туман'];
  if (code >= 51 && code <= 57) return ['rain', 'Морось'];
  if (code === 66 || code === 67) return ['rain', 'Ледяной дождь'];
  if (code >= 61 && code <= 65) return ['rain', 'Дождь'];
  if (code >= 80 && code <= 82) return ['rain', 'Ливень'];
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return ['snow', 'Снег'];
  if (code >= 95) return ['storm', code === 95 ? 'Гроза' : 'Гроза с градом'];
  return ['cloud', 'Облачно'];
}

function dayCard(daily, i, today) {
  const card = $('weather-day').content.firstElementChild.cloneNode(true);
  // Open-Meteo dates are local to the selected city, not UTC instants.
  const date = new Date(daily.time[i] + 'T12:00:00');
  const label = ['Вчера', 'Сегодня', 'Завтра'][i - today + 1];
  card.querySelector('b').textContent = label || date.toLocaleDateString('ru-RU', {weekday:'short'});
  const time = card.querySelector('time');
  time.dateTime = daily.time[i];
  time.textContent = date.toLocaleDateString('ru-RU', {day:'numeric', month:'short'});
  const [icon, description] = condition(daily.weather_code[i]);
  card.querySelector('use').setAttribute('href', '#wx-' + icon);
  card.querySelector('svg').ariaLabel = description;
  const high = temperature(daily.temperature_2m_max[i]);
  const low = document.createElement('small');
  low.textContent = temperature(daily.temperature_2m_min[i]);
  card.querySelector('span').append(high, low);
  card.title = `${description}, максимум ${high}, минимум ${low.textContent}`;
  return card;
}

function render(city, record, loading) {
  const current = record.data?.current;
  const [icon, description] = current ? condition(current.weather_code, current.is_day) : ['cloud', 'Нет данных'];
  const temp = current ? temperature(current.temperature_2m) : loading ? '…' : '—';
  $('weather-city').textContent = city.name;
  $('weather-temp').textContent = temp;
  $('weather-icon').setAttribute('href', '#wx-' + icon);
  const summary = current ? `${temp}, ${description}` : loading ? 'Загрузка…' : description;
  $('weather').title = $('weather').ariaLabel = `Погода · ${city.name} · ${summary}`;
  $('weather-title').textContent = city.name;
  if (!$('weather-dialog').open) return;

  const updated = current ? new Date(record.time).toLocaleTimeString('ru-RU', {hour:'2-digit', minute:'2-digit'}) : '';
  $('weather-status').textContent = loading ? 'Обновляем прогноз…' : !current ? 'Погода временно недоступна' :
    record.failed ? `Не удалось обновить. Данные на ${updated}` : `Обновлено в ${updated}`;
  $('weather-retry').hidden = loading || !record.failed;
  $('weather-forecast').hidden = !current;
  if (!current) return;
  $('weather-current-icon').setAttribute('href', '#wx-' + icon);
  $('weather-current').textContent = temp;
  $('weather-description').textContent = description;
  $('weather-feels').textContent = Number.isFinite(current.apparent_temperature) ?
    `Ощущается как ${temperature(current.apparent_temperature)}` : '';
  $('weather-wind').textContent = Number.isFinite(current.wind_speed_10m) ?
    `Ветер ${current.wind_speed_10m.toLocaleString('ru-RU')} м/с` : '';
  $('weather-humidity').textContent = Number.isFinite(current.relative_humidity_2m) ?
    `Влажность ${current.relative_humidity_2m}%` : '';
  const {daily, utc_offset_seconds} = record.data;
  const cityTime = new Date(Date.now() + (utc_offset_seconds || 0) * 1000);
  const today = Math.max(0, daily.time.indexOf(cityTime.toISOString().slice(0, 10)));
  $('weather-days').replaceChildren(...daily.time.map((_, i) => dayCard(daily, i, today)));
}

export function initWeather({openDialog, notify}) {
  const dialog = $('weather-dialog'), toggle = $('weather-enabled');
  const query = $('weather-query'), results = $('weather-results'), status = $('weather-search-status');
  const pending = new Set();
  let memoryCache, searchId = 0;

  function cached(id) {
    const record = memoryCache || read(cacheKey);
    if (record?.id !== id) return {id};
    // Keep a recent forecast available during a brief outage.
    if (recent(record.time, 180) && validForecast(record.data)) return record;
    return {id, failed:record.failed};
  }

  async function update(retry = false) {
    if (!visible()) return;
    toggle.checked = enabled();
    $('weather').hidden = !toggle.checked;
    if (!toggle.checked) {
      if (dialog.open) dialog.close();
      return;
    }
    const city = selectedCity(), id = locationId(city);
    const record = cached(id);
    const retryAt = retry ? record.failed : null;
    const loading = needsUpdate(record, retryAt);
    render(city, record, loading);
    if (!loading || pending.has(id)) return;

    // Another tab may have filled the cache or changed the city while we waited.
    const load = async () => {
      if (!visible() || !enabled() || locationId(selectedCity()) !== id) return;
      const latest = cached(id);
      if (!needsUpdate(latest, retryAt)) return;
      const data = await weather('forecast', {lat:city.lat, lon:city.lon}).catch(() => null);
      if (!enabled() || locationId(selectedCity()) !== id) return;
      const next = validForecast(data) ? {id, time:Date.now(), data} : {...latest, failed:Date.now()};
      memoryCache = save(cacheKey, next) ? null : next;
    };
    pending.add(id);
    try {
      if (navigator.locks) await navigator.locks.request(cacheKey + ':' + id, load).catch(load);
      else await load();
    } finally {
      pending.delete(id);
    }
    update();
  }

  function clearResults() {
    ++searchId;
    status.textContent = '';
    results.replaceChildren();
  }

  function showSearch(show) {
    clearResults();
    $('weather-report').hidden = show;
    $('weather-search').hidden = !show;
    $('weather-change').ariaExpanded = String(show);
    $('weather-change').textContent = show ? 'К прогнозу' : 'Сменить город';
    query.value = '';
    if (dialog.open) (show ? query : $('weather-change')).focus();
  }

  $('weather').onclick = () => { openDialog('weather-dialog'); update(); };
  $('weather-retry').onclick = () => update(true);
  $('weather-change').onclick = () => showSearch($('weather-search').hidden);
  dialog.addEventListener('close', () => showSearch(false));
  query.oninput = clearResults;
  $('weather-form').onsubmit = async event => {
    event.preventDefault();
    if (!visible() || !dialog.open || $('weather-search').hidden || !enabled()) return;
    clearResults();
    const name = query.value.trim(), id = searchId;
    if (name.length < 2) {
      status.textContent = 'Введите хотя бы две буквы';
      return query.focus();
    }
    status.textContent = 'Ищем город…';
    const data = await weather('search', name).catch(() => null);
    if (id !== searchId || !dialog.open) return;
    for (const item of Array.isArray(data?.results) ? data.results : []) {
      const city = {name:item?.name, lat:item?.latitude, lon:item?.longitude};
      if (!validCity(city)) continue;
      const button = document.createElement('button');
      button.textContent = city.name;
      const region = document.createElement('small');
      region.textContent = [item.admin1, item.country].filter(part => part && part !== city.name).join(', ');
      button.append(region);
      button.onclick = () => {
        if (!save(cityKey, city)) return notify('Не удалось сохранить город');
        showSearch(false);
        update();
      };
      results.append(button);
    }
    status.textContent = results.childElementCount ? 'Выберите город' :
      data ? 'Город не найден. Проверьте название.' : 'Поиск недоступен. Попробуйте ещё раз.';
  };

  toggle.onchange = () => {
    if (!save(enabledKey, toggle.checked)) notify('Не удалось сохранить настройку погоды');
    update();
  };
  window.addEventListener('storage', event => {
    if (event.key === cacheKey || event.key === null) memoryCache = null;
    if ([cityKey, enabledKey, cacheKey, null].includes(event.key)) update();
  });
  return () => update();
}
