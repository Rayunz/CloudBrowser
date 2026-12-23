import {sendWithPromise} from 'chrome://resources/js/cr.js';

const number = new Intl.NumberFormat('ru-RU', {maximumFractionDigits:1});
const known = value => Number.isFinite(value) && value >= 0;
const format = value => value > 0 && value < .1 ? '< 0,1' : number.format(value);
const percent = value => known(value) ? format(value) + '%' : '—';

function size(mib) {
  if (!known(mib)) return '—';
  return mib >= 1024 ? format(mib / 1024) + ' ГиБ' : format(mib) + ' МиБ';
}

function add(parent, tag, id, text) {
  const el = document.createElement(tag);
  if (id) el.id = 'memory-' + id;
  if (text) el.textContent = text;
  parent.append(el);
  return el;
}

function update(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

export function initMemory({openDialog, notify}) {
  const dialog = document.getElementById('memory');
  const heading = add(dialog, 'h2', 'title', 'Оптимизация памяти');
  heading.tabIndex = -1;
  heading.autofocus = true;
  const panel = add(dialog, 'div', 'panel');
  const stats = add(panel, 'div', 'stats');
  const system = add(stats, 'div', 'system');
  const usage = add(system, 'span', 'usage');
  usage.role = 'img';
  const ram = add(system, 'div');
  add(ram, 'span', '', 'Память Windows');
  const amount = add(ram, 'div');
  const used = add(amount, 'strong', 'used');
  const total = add(amount, 'span', 'total');
  const available = add(ram, 'small', 'available');
  function metric(id, title, detail) {
    const cell = add(stats, 'div');
    add(cell, 'span', '', title);
    const value = add(cell, 'strong', id);
    add(cell, 'small', '', detail);
    return value;
  }
  const browser = metric('browser', 'CloudBrowser', 'Все профили');
  browser.parentElement.title = 'Собственная память процессов CloudBrowser во всех профилях';
  const cpu = metric('cpu', 'Процессор', 'Вся система');

  const action = add(panel, 'div', 'action');
  const optimize = add(action, 'button', 'optimize', 'Оптимизировать память');
  optimize.className = 'primary';
  optimize.setAttribute('aria-describedby', 'memory-explanation');
  add(action, 'p', 'explanation', 'Браузер выгрузит до 8 подходящих фоновых вкладок этого профиля. При возврате страницы загрузятся заново.');

  const settings = add(panel, 'div', 'settings');
  const check = add(settings, 'label');
  check.className = 'check';
  const auto = add(check, 'input', 'auto');
  auto.type = 'checkbox';
  check.append('Автоматическая оптимизация');
  const limit = add(settings, 'div', 'limit');
  add(limit, 'label', '', 'Порог загрузки ОЗУ').htmlFor = 'memory-threshold';
  const threshold = add(limit, 'input', 'threshold');
  threshold.type = 'range';
  threshold.min = '20';
  threshold.max = '95';
  threshold.step = '1';
  threshold.defaultValue = '80';
  const value = add(limit, 'b', 'threshold-value');
  const managed = add(settings, 'small', 'managed', 'Автоматической оптимизацией управляет организация.');
  const game = add(settings, 'small', 'game', 'Игровой режим может включать экономию памяти независимо от этой настройки.');

  const tools = add(panel, 'div', 'tools');
  const title = add(tools, 'h3', 'tabs-title', 'Вкладки ');
  const count = add(title, 'span', 'count');
  const heavy = add(tools, 'button', 'heavy');
  heavy.ariaPressed = 'false';
  const filter = add(tools, 'input', 'filter');
  filter.type = 'search';
  filter.placeholder = filter.ariaLabel = 'Поиск по вкладкам';
  filter.spellcheck = false;
  const hint = add(tools, 'small', 'hint');
  hint.title = 'Память общих процессов распределена между вкладками.';
  const counts = add(tools, 'div', 'counts');
  const list = add(panel, 'div', 'list');
  const status = add(list, 'p', 'status');
  status.role = 'status';
  const tabs = add(list, 'ul', 'tabs');
  tabs.setAttribute('aria-labelledby', title.id);
  for (const el of [filter, heavy]) el.setAttribute('aria-controls', tabs.id);

  let data, session, timer, busy = false, editing = false;
  const pending = new Map();
  const visible = () => dialog.open && !dialog.hidden && !document.hidden;
  const isHeavy = tab => known(tab.mib) && tab.mib >= data.heavyMiB;

  function showThreshold() {
    value.textContent = threshold.ariaValueText = threshold.value + '%';
  }

  function controls() {
    optimize.disabled = !data || pending.has('optimize');
    auto.disabled = !data || data.managed;
    auto.checked = Boolean(pending.get('auto') ?? data?.auto);
    managed.hidden = !data?.managed;
    game.hidden = !data?.game;
    threshold.disabled = !data;
    if (!editing) {
      threshold.value = pending.get('threshold') ?? data?.threshold ?? threshold.defaultValue;
      showThreshold();
    }
  }

  function renderTabs() {
    if (!data) return;
    const query = filter.value.trim().toLowerCase();
    const onlyHeavy = heavy.ariaPressed === 'true';
    let shown = 0, heavyCount = 0;
    // Reuse the visible list's rows in place, keeping scroll and focus across samples.
    let row = tabs.firstElementChild;
    for (const tab of data.tabs) {
      const large = isHeavy(tab);
      if (large) heavyCount++;
      if (onlyHeavy && !large) continue;
      const name = tab.title.trim() || 'Без названия';
      if (query && !name.toLowerCase().includes(query)) continue;
      if (!row) {
        row = add(tabs, 'li');
        add(row, 'span').dir = 'auto';
        add(row, 'small');
        add(row, 'b');
      }
      const [label, state, memory] = row.children;
      if (row.dataset.tabId !== String(tab.id)) row.dataset.tabId = tab.id;
      if (label.title !== name) label.title = label.textContent = name;
      const flags = [];
      if (large) flags.push('Тяжёлая');
      if (tab.discarded) flags.push('Выгружена');
      else if (tab.active) flags.push('Активна');
      else if (tab.protected) flags.push('Защищена');
      else flags.push('Фоновая');
      update(state, flags.join(' · '));
      update(memory, size(tab.mib));
      row.classList.toggle('heavy', large);
      row = row.nextElementSibling;
      shown++;
    }
    while (tabs.childElementCount > shown) tabs.lastElementChild.remove();
    const all = data.tabs.length;
    update(heavy, 'Тяжёлые · ' + heavyCount);
    update(count, shown === all ? String(all) : `${shown} из ${all}`);
    update(status, shown ? '' : !all ? 'Нет открытых вкладок' : 'Нет подходящих вкладок');
  }

  function render(snapshot) {
    data = snapshot;
    const {totalMiB, availableMiB, browserMiB, cpu:load} = data || {};
    const inUse = totalMiB > 0 && known(availableMiB) && availableMiB <= totalMiB ?
        totalMiB - availableMiB : null;
    const ratio = known(inUse) ? 100 * inUse / totalMiB : null;
    usage.textContent = percent(ratio);
    usage.ariaLabel = 'Занято оперативной памяти: ' + usage.textContent;
    usage.style.setProperty('--used', known(ratio) ? ratio + '%' : '');
    used.textContent = size(inUse);
    total.textContent = ' из ' + size(totalMiB);
    available.textContent = 'Доступно ' + size(availableMiB);
    browser.textContent = size(browserMiB);
    cpu.textContent = percent(load);
    controls();
    filter.disabled = heavy.disabled = !data;
    // Size the viewport by the unfiltered list so typing doesn't move the dialog.
    list.style.setProperty('--rows', Math.max(1, data?.tabs.length ?? 3));
    counts.hidden = !data;
    if (!data) {
      counts.textContent = '';
      hint.textContent = '';
      tabs.replaceChildren();
      count.textContent = '';
      heavy.textContent = 'Тяжёлые';
      status.textContent = 'Получаем данные…';
      return;
    }
    data.tabs.sort((a, b) => (b.mib ?? -1) - (a.mib ?? -1));
    let active = 0, discarded = 0;
    for (const tab of data.tabs) {
      if (tab.discarded) discarded++;
      else if (tab.active) active++;
    }
    update(hint, `Оценка памяти во всех окнах профиля. Тяжёлые — от ${size(data.heavyMiB)}.`);
    update(counts, `Активных: ${active} · В фоне: ${data.tabs.length - active - discarded} · Выгружено: ${discarded}`);
    renderTabs();
  }

  // One native request at a time, including across close/reopen. Coalesce edits
  // while a sample is in flight, then sample again after applying the changes.
  async function request() {
    if (busy || !session || !visible()) return;
    clearTimeout(timer);
    busy = true;
    const current = session;
    const [name, arg] = pending.entries().next().value || ['snapshot', 0];
    let result;
    try { result = await sendWithPromise('cloudMemory', name, arg); }
    catch { result = null; }
    busy = false;
    if (!session || !visible()) return;
    if (current !== session) return request();

    if (name === 'snapshot') {
      if (Array.isArray(result?.tabs)) {
        if (result.managed) pending.delete('auto');
        render(result);
      } else {
        hint.textContent = 'Не удалось обновить данные. Повторим через 3 секунды.';
        if (!data) status.textContent = '';
      }
      if (!pending.size) {
        timer = setTimeout(request, 3000);
        return;
      }
    } else {
      if (pending.get(name) === arg) pending.delete(name);
      if (name === 'optimize') {
        notify(Number.isInteger(result) && result >= 0 ?
            `Выгружено вкладок: ${result}` : 'Не удалось выгрузить вкладки');
      } else if (result === true) {
        data[name] = name === 'auto' ? Boolean(arg) : arg;
      } else {
        notify('Не удалось сохранить настройку');
      }
      controls();
    }
    request();
  }

  function change(name, arg) {
    if (!session || !visible() || !data) return;
    pending.set(name, arg);
    controls();
    request();
  }

  optimize.onclick = () => change('optimize', 0);
  auto.onchange = () => { if (!auto.disabled) change('auto', Number(auto.checked)); };
  threshold.oninput = () => { editing = true; showThreshold(); };
  threshold.onchange = () => { editing = false; change('threshold', threshold.valueAsNumber); };
  threshold.onblur = () => { editing = false; };
  filter.oninput = () => { list.scrollTop = 0; renderTabs(); };
  heavy.onclick = () => {
    heavy.ariaPressed = String(heavy.ariaPressed !== 'true');
    list.scrollTop = 0;
    renderTabs();
  };

  function stop() {
    session = null;
    clearTimeout(timer);
    pending.clear();
    editing = false;
    render(null);
  }

  function visibility() {
    if (!visible()) return stop();
    if (session) return;
    session = {};
    request();
  }

  const observer = new MutationObserver(visibility);
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    observer.disconnect();
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('pagehide', stop);
    window.removeEventListener('pageshow', visibility);
    stop();
  });
  return function show() {
    if (dialog.open) return;
    stop();
    filter.value = '';
    heavy.ariaPressed = 'false';
    panel.scrollTop = list.scrollTop = 0;
    openDialog('memory');
    observer.observe(dialog, {attributes:true, attributeFilter:['hidden']});
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', stop);
    window.addEventListener('pageshow', visibility);
    visibility();
  };
}
