import {addWebUiListener, sendWithPromise} from 'chrome://resources/js/cr.js';
import {initWeather} from './weather.js';

const $ = id => document.getElementById(id);
const command = (name, value = '') => sendWithPromise('cloudHome', name, value);
const root = document.documentElement;
const defaultLinks = [
  ['YouTube', 'https://www.youtube.com/', '▶', '#f22536'],
  ['ВКонтакте', 'https://vk.com/', 'VK', '#147bf9'],
  ['Telegram', 'https://web.telegram.org/', '➤', '#239ddd'],
  ['Gmail', 'https://mail.google.com/', 'M', '#d94c43'],
  ['GitHub', 'https://github.com/', 'GH', '#373e4a'],
  ['Twitch', 'https://www.twitch.tv/', 'tw', '#8b49ed'],
  ['Steam', 'https://store.steampowered.com/', 'S', '#286da4'],
  ['Википедия', 'https://ru.wikipedia.org/', 'W', '#596575'],
].map(([title, url, mark, color], id) => ({
  ...site(title, new URL(url), 'default'), id, mark, color,
}));
const themes = {smoke:'Дымка', neon:'Неон', ember:'Магма', ice:'Лёд', matrix:'Матрица', light:'Светлая'};
const linkKey = 'cloud.shortcuts';
const noteKey = 'cloud.memo';
let state, toastTimer, clockTimer, editor;

function notify(text) {
  const toast = $('toast');
  (document.querySelector('dialog:modal') || document.body).append(toast);
  toast.textContent = text;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.hidden = true, 4000);
}

function button(text, action) {
  const el = document.createElement('button');
  el.type = 'button';
  el.textContent = text;
  el.addEventListener('click', action);
  return el;
}

function openDialog(id) {
  const dialog = $(id);
  if (!dialog.querySelector('.close')) {
    const close = button('×', () => dialog.close());
    close.className = 'close';
    close.ariaLabel = 'Закрыть';
    dialog.append(close);
    dialog.addEventListener('click', e => {
      if (e.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close();
    });
  }
  dialog.showModal();
  if (id === 'workspaces') refreshSpaces();
  if (id === 'notes') {
    $('memo').value = localStorage.getItem(noteKey) || '';
    $('memo-state').textContent = 'Сохраняются в этом профиле';
  }
}

function webAddress(text) {
  if (!text || /[\s\\]/.test(text)) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : 'https://' + text);
    return url.username || url.password || !url.hostname ? null : url;
  } catch { return null; }
}

$('search-form').onsubmit = async e => {
  e.preventDefault();
  const query = $('query').value.trim();
  if (!query) return $('query').focus();
  const address = webAddress(query);
  if (address && (/^https?:\/\//i.test(query) || address.hostname.includes('.') ||
      address.hostname === 'localhost' || address.hostname.startsWith('['))) {
    location.assign(address.href);
    return;
  }
  const url = await command('search', query);
  if (url) location.assign(url);
  else notify('Проверьте поисковую систему в настройках браузера');
};

function site(title, url, kind) {
  const host = url.hostname.replace(/^www\./, '');
  return {title: title.trim() || host, url: url.href, host, kind};
}

function readLinks() {
  let data;
  try { data = JSON.parse(localStorage.getItem(linkKey)); } catch {}
  // Old lists mixed four-field defaults with two-field user shortcuts.
  // Migrate in memory, including previously removed defaults, until the next edit.
  if (Array.isArray(data)) {
    const defaults = new Set(data.filter(row => Array.isArray(row) && row.length === 4)
        .map(row => row[1]));
    data = {pinned: data, hidden: defaultLinks.filter(item => !defaults.has(item.url))
        .map(item => item.id)};
  }
  const pinned = new Map();
  for (const row of Array.isArray(data?.pinned) ? data.pinned : []) {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' ||
        typeof row[1] !== 'string') continue;
    const url = webAddress(row[1]);
    if (!url) continue;
    const item = site(row[0], url, 'pinned');
    if (!pinned.has(item.host)) pinned.set(item.host, item);
  }
  return {
    pinned: [...pinned.values()],
    hidden: new Set(Array.isArray(data?.hidden) ? data.hidden : []),
    dismissed: new Set(Array.isArray(data?.dismissed) ? data.dismissed : []),
  };
}

let shortcuts = readLinks();
let recentLinks = [], historyDirty = true, recentRequest, historyTimer;
let linksDirty = true, editingLink;
const tiles = new Map();

function visibleLinks({pinned, hidden, dismissed}) {
  const links = new Map(pinned.map(item => [item.host, item]));
  for (const item of [...recentLinks, ...defaultLinks]) {
    if (links.size >= defaultLinks.length) break;
    if (links.has(item.host) || hidden.has(item.id) || dismissed.has(item.visit)) continue;
    links.set(item.host, item);
  }
  return links;
}

function sameLink(a, b) {
  return a?.url === b.url && a.title === b.title && a.kind === b.kind && a.visit === b.visit;
}

function editLink(item) {
  editingLink = item;
  $('link-name').value = item?.title || '';
  $('link-url').value = item?.url || '';
  $('shortcut-title').textContent = item ? 'Изменить сайт' : 'Новый сайт';
  $('remove-link').hidden = !item;
  $('link-form').querySelector('.primary').textContent =
      item && item.kind !== 'pinned' ? 'Закрепить' : 'Сохранить';
  openDialog('shortcut');
}

function tileIcon(item) {
  const icon = document.createElement('b');
  icon.ariaHidden = 'true';
  if (item.mark) {
    icon.textContent = item.mark;
    icon.style.backgroundColor = item.color;
    if (item.mark === '▶') icon.className = 'video';
    return icon;
  }
  const img = document.createElement('img');
  img.alt = '';
  img.width = img.height = 24;
  img.draggable = false;
  icon.style.backgroundColor = 'var(--wash)';
  img.onerror = () => {
    icon.style.backgroundColor = '';
    icon.textContent = Array.from(item.title)[0]?.toUpperCase() || '+';
  };
  img.src = `chrome://favicon2/?size=24&scaleFactor=${window.devicePixelRatio || 1}x` +
      `&showFallbackMonogram=1&pageUrl=${encodeURIComponent(item.url)}`;
  icon.append(img);
  return icon;
}

function makeTile(item, index) {
  const tile = document.createElement('div');
  tile.className = 'tile';
  tile.dataset.kind = item.kind;
  tile.style.setProperty('--index', Math.min(index, 8));
  const link = document.createElement('a');
  link.href = item.url;
  link.title = item.title;
  const name = document.createElement('span');
  name.textContent = item.title;
  name.dir = 'auto';
  link.append(tileIcon(item), name);
  const edit = button('•••', () => editLink(item));
  edit.ariaLabel = 'Изменить ' + item.title;
  edit.title = 'Изменить или удалить';
  tile.append(link, edit);
  return tile;
}

function renderLinks() {
  const grid = $('quick-links');
  const links = visibleLinks(shortcuts);
  // Keep unchanged anchors, focus and loaded icons across history updates.
  for (const [host, {item, tile}] of tiles) {
    if (sameLink(links.get(host), item)) continue;
    tile.remove();
    tiles.delete(host);
  }
  let index = 0;
  for (const [host, item] of links) {
    const before = grid.children[index] || null;
    const existing = tiles.get(host);
    if (!existing) {
      const tile = makeTile(item, index);
      grid.insertBefore(tile, before);
      tiles.set(host, {item, tile});
    } else if (existing.tile !== before) {
      grid.moveBefore(existing.tile, before);
    }
    index++;
  }
}

async function loadRecent() {
  clearTimeout(historyTimer);
  historyDirty = false;
  const rows = await command('recent').catch(() => []);
  recentRequest = null;
  // The observer can invalidate the snapshot before QueryHistory completes.
  if (!historyDirty) {
    recentLinks = rows.map(({title, url, visit}) => ({
      ...site(title, new URL(url), 'recent'), visit,
    }));
  }
  linksDirty = true;
  return refreshLinks();
}

function refreshLinks() {
  if (document.hidden || $('home').hidden) return;
  if (shortcuts.pinned.length < defaultLinks.length && (historyDirty || recentRequest)) {
    return recentRequest ||= loadRecent();
  }
  if (linksDirty) renderLinks();
  linksDirty = false;
}

addWebUiListener('cloud-history-changed', () => {
  historyDirty = true;
  if (shortcuts.pinned.length >= defaultLinks.length) return;
  linksDirty = true;
  if (document.hidden || $('home').hidden || recentRequest) return;
  // The native observer stays disarmed until the next snapshot, coalescing bursts.
  clearTimeout(historyTimer);
  historyTimer = setTimeout(refreshLinks, 80);
});

async function saveLink(replacement) {
  // A full grid of pins normally skips history. On removal, find the visit to hide too.
  const old = editingLink;
  if (old?.kind === 'pinned' && old.host !== replacement?.host && (historyDirty || recentRequest)) {
    await (recentRequest ||= loadRecent());
    if (editingLink !== old || !$('shortcut').open) return;
  }
  const links = readLinks();
  if (editingLink && !sameLink(visibleLinks(links).get(editingLink.host), editingLink)) {
    return notify('Список сайтов изменился. Выберите плитку заново.');
  }
  const index = links.pinned.findIndex(item => item.host === editingLink?.host);
  if (replacement && links.pinned.some((item, i) => i !== index && item.host === replacement.host)) {
    return notify('Этот сайт уже закреплён');
  }
  if (editingLink && editingLink.host !== replacement?.host) {
    // Don't immediately replace a removed tile with the same site from another source.
    const builtin = defaultLinks.find(item => item.host === editingLink.host);
    const recent = recentLinks.find(item => item.host === editingLink.host);
    if (builtin) links.hidden.add(builtin.id);
    if (recent) links.dismissed.add(recent.visit);
  }
  if (!replacement) {
    if (index >= 0) links.pinned.splice(index, 1);
  } else if (index >= 0) links.pinned[index] = replacement;
  else links.pinned.push(replacement);
  try {
    localStorage.setItem(linkKey, JSON.stringify({
      pinned: links.pinned.map(({title, url}) => [title, url]),
      hidden: [...links.hidden],
      dismissed: [...links.dismissed].slice(-64),
    }));
  } catch { return notify('Не удалось сохранить список сайтов'); }
  shortcuts = links;
  $('shortcut').close();
  linksDirty = true;
  refreshLinks();
}
$('add-link').onclick = () => editLink();
$('remove-link').onclick = () => saveLink(null);
$('link-form').onsubmit = event => {
  event.preventDefault();
  const name = $('link-name').value.trim();
  const url = webAddress($('link-url').value.trim());
  if (!name || !url) return notify('Укажите название и адрес сайта');
  saveLink(site(name, url, 'pinned'));
};
$('memo').oninput = () => {
  try {
    localStorage.setItem(noteKey, $('memo').value);
    $('memo-state').textContent = 'Сохранено';
  } catch { $('memo-state').textContent = 'Нет места. Скопируйте заметку перед закрытием.'; }
};
window.addEventListener('storage', e => {
  if (e.key === linkKey || e.key === null) {
    shortcuts = readLinks();
    linksDirty = true;
    refreshLinks();
  }
  if (e.key === noteKey && $('notes').open) {
    $('memo-state').textContent = 'Заметка изменена в другой вкладке';
  }
});

async function refresh() {
  state = await command('state');
  root.dataset.theme = state.theme;
  root.toggleAttribute('data-game', state.game);
  root.toggleAttribute('data-ready', true);
  $('game-mode').ariaPressed = String(state.game);
  $('protection-icon').classList.toggle('active', state.shield);
  $('shield-enabled').checked = state.shield;
  $('shield-status').textContent = state.shield ? 'Вкл.' : 'Выкл.';
  for (const el of $('themes').children) el.ariaPressed = String(el.dataset.theme === state.theme);
  $('exception-list').replaceChildren(...state.exceptions.map(host => {
    const el = button(host, () => change('protect', host));
    el.title = 'Убрать из исключений';
    const x = document.createElement('span');
    x.textContent = '×';
    el.append(x);
    return el;
  }));
}

async function change(name, value) {
  const ok = await command(name, value);
  await refresh();
  if (!ok) notify('Не удалось применить настройку');
  return ok;
}
for (const [key, name] of Object.entries(themes)) {
  const theme = button(name, () => change('theme', key));
  theme.dataset.theme = key;
  $('themes').append(theme);
}
$('game-mode').onclick = async () => {
  if (state && await change('game', state.game ? 'off' : 'on')) {
    notify(state.game ? 'Игровой режим: усилена экономия памяти фоновых вкладок' : 'Обычный режим восстановлен');
  }
};
$('shield-enabled').onchange = e => change('shield', e.target.checked ? 'on' : 'off');
$('exception-form').onsubmit = async e => {
  e.preventDefault();
  const host = webAddress($('exception').value.trim())?.hostname;
  if (!host) return notify('Укажите домен сайта');
  if (await change('exclude', host)) $('exception').value = '';
};

async function refreshSpaces() {
  const colors = ['#aaa','#6da7ff','#fc807a','#f9ce71','#64dc9f','#ff91bf','#be98ff','#5ae1e7','#ffa970'];
  const groups = await command('spaces');
  $('space-list').replaceChildren(...groups.map(group => {
    const el = button('', () => switchSpace('open', group.id));
    el.ariaPressed = String(group.active);
    const dot = document.createElement('i');
    dot.style.backgroundColor = colors[group.color] || colors[0];
    const title = document.createElement('span');
    title.textContent = group.name || 'Без названия';
    const count = document.createElement('small');
    count.textContent = group.count;
    el.append(dot, title, count);
    return el;
  }));
}
async function switchSpace(action, value) {
  if (await command(action, value)) {
    $('workspaces').close();
    $('space-form').reset();
  } else notify(action === 'collect' ? 'Нет свободных вкладок' : 'Не удалось открыть пространство');
}
$('space-form').onsubmit = e => {
  e.preventDefault();
  const name = $('space-name').value.trim();
  if (name) switchSpace($('collect').checked ? 'collect' : 'create', name);
};
document.addEventListener('click', async e => {
  const el = e.target.closest('button');
  if (!el) return;
  if (el.dataset.open) openDialog(el.dataset.open);
  const action = el.dataset.command;
  if (!action) return;
  if (action === 'all') return switchSpace(action);
  if (!await command(action)) {
    notify(action === 'update' ? 'CloudUpdate.exe не найден рядом с браузером' : 'Команда сейчас недоступна');
  }
});

const refreshWeather = initWeather({openDialog, notify});

let memoryPanel;
$('memory-tool').onclick = $('open-memory').onclick = async () => {
  if (!memoryPanel) {
    const style = document.createElement('link');
    style.rel = 'stylesheet';
    style.href = 'memory.css';
    document.head.append(style);
    memoryPanel = import('./memory.js').then(({initMemory}) =>
      initMemory({openDialog, notify})).catch(error => {
        style.remove();
        memoryPanel = null;
        throw error;
      });
  }
  try { (await memoryPanel)(); }
  catch { notify('Не удалось открыть оптимизацию памяти'); }
};

function tick() {
  refreshWeather();
  clearTimeout(clockTimer);
  if (document.hidden || $('home').hidden) return;
  if (linksDirty) refreshLinks();
  const date = new Date();
  $('clock').textContent = date.toLocaleTimeString('ru-RU', {hour:'2-digit', minute:'2-digit'});
  $('date').textContent = date.toLocaleDateString('ru-RU', {weekday:'long', day:'numeric', month:'long'});
  clockTimer = setTimeout(tick, 60000 - Date.now() % 60000);
}

async function showEditor() {
  clearTimeout(toastTimer);
  $('toast').hidden = true;
  if (!editor) {
    editor = import('./editor.js').then(({initEditor}) => initEditor({notify, openDialog, tick}));
  }
  try { (await editor)(); }
  catch { editor = null; notify('Не удалось загрузить редактор'); }
}
$('open-editor').onclick = $('write').onclick = showEditor;
refresh();
tick();
document.addEventListener('visibilitychange', () => {
  tick();
  if (!document.hidden) {
    refresh();
    if ($('workspaces').open) refreshSpaces();
  }
});
window.addEventListener('focus', () => { if (!document.hidden) refresh(); });
