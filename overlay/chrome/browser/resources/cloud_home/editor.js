import {sendWithPromise} from 'chrome://resources/js/cr.js';

const $ = id => document.getElementById(id);
const gemini = (task, text = '', detail = '') => sendWithPromise('cloudEditor', task, text, detail);
const prefix = 'cloud.document.';
const errors = {
  access: 'Проверьте ключ Gemini и доступ к API в Google AI Studio.',
  input: 'Выделите фрагмент поменьше и повторите запрос.',
  busy: 'Дождитесь завершения предыдущего запроса.',
  network: 'Не удалось подключиться к Gemini. Попробуйте ещё раз.',
  model: 'Модель Gemini недоступна для этого проекта.',
  quota: 'Лимит запросов Gemini исчерпан. Повторите позже.',
  empty: 'Полного ответа нет. Попробуйте более короткий фрагмент.',
};

function read(id) {
  try {
    const doc = JSON.parse(localStorage.getItem(prefix + id));
    if (typeof doc?.text === 'string' && typeof doc.title === 'string') return {...doc, id};
  } catch {}
  return null;
}

function label(doc) {
  return doc.title.trim() || doc.text.trim().split('\n', 1)[0].slice(0, 70) || 'Без названия';
}

export async function initEditor({notify, openDialog, tick}) {
  const style = document.createElement('link');
  style.rel = 'stylesheet';
  style.href = 'editor.css';
  await new Promise((resolve, reject) => {
    style.onload = resolve;
    style.onerror = reject;
    document.head.append(style);
  });
  document.body.append($('editor-template').content.cloneNode(true));
  const editor = $('editor');
  const library = $('documents');
  const title = $('doc-title');
  const proposal = $('proposal');
  let draft = $('draft');
  let current, dirty = false, saveTimer, request, preview, deleting;
  const docs = new Map();
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix)) continue;
    const doc = read(key.slice(prefix.length));
    if (doc) docs.set(doc.id, doc);
  }

  function sorted() { return [...docs.values()].sort((a, b) => b.updated - a.updated); }
  function renderLibrary() {
    const filter = $('filter').value.trim().toLowerCase();
    const rows = [];
    for (const doc of sorted()) {
      if (filter && !doc.title.toLowerCase().includes(filter) && !doc.text.toLowerCase().includes(filter)) continue;
      const row = document.createElement('div');
      row.className = 'document';
      row.classList.toggle('active', current?.id === doc.id);
      const select = document.createElement('button');
      select.textContent = select.title = label(doc);
      const date = document.createElement('small');
      date.textContent = new Date(doc.updated).toLocaleString('ru-RU', {dateStyle:'short', timeStyle:'short'});
      select.append(date);
      select.onclick = () => {
        if (current?.id !== doc.id && save()) load(docs.get(doc.id));
        editor.classList.remove('show-library');
      };
      const remove = document.createElement('button');
      remove.ariaLabel = 'Удалить: ' + label(doc);
      const icon = $('copy-edit').querySelector('svg').cloneNode(true);
      icon.querySelector('use').setAttribute('href', '#trash');
      remove.append(icon);
      remove.onclick = () => {
        deleting = doc;
        $('delete-title').textContent = label(doc);
        $('confirm-delete').returnValue = '';
        openDialog('confirm-delete');
      };
      row.append(select, remove);
      rows.push(row);
    }
    library.replaceChildren(...rows);
    if (!rows.length) library.textContent = filter ? 'Нет совпадений' : 'Документов пока нет';
  }

  function save() {
    clearTimeout(saveTimer);
    if (!dirty) return true;
    // If another tab wrote the draft first, keep both revisions.
    const conflict = read(current.id)?.revision !== current.revision;
    const doc = {
      id: conflict ? crypto.randomUUID() : current.id,
      text: draft.value, title: title.value, updated: Date.now(), revision: crypto.randomUUID(),
    };
    try { localStorage.setItem(prefix + doc.id, JSON.stringify(doc)); }
    catch {
      $('saved').textContent = 'Не сохранено. Скопируйте текст: хранилище заполнено.';
      return false;
    }
    dirty = false;
    window.removeEventListener('beforeunload', confirmUnsaved);
    docs.set(doc.id, doc);
    current = doc;
    $('saved').textContent = conflict ? 'Изменения сохранены в копии' : 'Сохранено';
    renderLibrary();
    return true;
  }

  function stats() {
    const selected = draft.selectionEnd - draft.selectionStart;
    $('count').textContent = selected ? `Выделено: ${selected}` : `Знаков: ${draft.value.length}`;
  }
  function edit() {
    if (!dirty) window.addEventListener('beforeunload', confirmUnsaved);
    dirty = true;
    $('saved').textContent = 'Сохранение…';
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 320);
    stats();
  }
  function clearTask() {
    if (request) gemini('cancel');
    request = preview = null;
    $('result').textContent = $('task-state').textContent = '';
    proposal.hidden = true;
    draft.readOnly = false;
    busy(false);
  }
  function load(doc) {
    clearTask();
    clearTimeout(saveTimer);
    window.removeEventListener('beforeunload', confirmUnsaved);
    dirty = false;
    current = doc || {id:crypto.randomUUID(), text:'', title:''};
    // A new field gives each document a separate native undo history.
    const next = draft.cloneNode(false);
    draft.replaceWith(next);
    draft = next;
    draft.value = current.text;
    draft.oninput = edit;
    draft.onselectionchange = stats;
    title.value = current.title;
    $('saved').textContent = doc ? 'Сохранено' : 'Новый документ';
    $('prompt').value = '';
    renderLibrary();
    stats();
    draft.focus();
    draft.setSelectionRange(0, 0);
  }

  title.oninput = edit;
  $('filter').oninput = renderLibrary;
  $('create').onclick = () => {
    if (!save()) return;
    $('filter').value = '';
    load();
    editor.classList.remove('show-library');
  };
  $('confirm-delete').onclose = e => {
    if (e.target.returnValue !== 'delete') return;
    if (read(deleting.id)?.revision !== deleting.revision) return notify('Документ изменён. Повторите удаление.');
    localStorage.removeItem(prefix + deleting.id);
    docs.delete(deleting.id);
    if (current.id === deleting.id) load(sorted()[0]);
    else renderLibrary();
  };
  window.addEventListener('storage', e => {
    if (!e.key?.startsWith(prefix)) return;
    const id = e.key.slice(prefix.length);
    const doc = read(id);
    if (doc) docs.set(id, doc);
    else docs.delete(id);
    if (current?.id === id && !dirty) load(doc || sorted()[0]);
    else renderLibrary();
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) save(); });
  window.addEventListener('pagehide', save);
  function confirmUnsaved(event) {
    if (!save()) event.preventDefault();
  }
  $('return').onclick = () => {
    if (!save()) return;
    clearTask();
    editor.hidden = true;
    editor.classList.remove('show-library');
    $('home').hidden = false;
    document.title = 'Новая вкладка';
    tick();
    $('query').focus();
  };
  $('library-toggle').onclick = () => editor.classList.toggle('show-library');
  $('desk').addEventListener('pointerdown', e => {
    if (!e.target.closest('#library-toggle')) editor.classList.remove('show-library');
  });
  for (const action of ['undo','redo']) {
    $(action + '-edit').onclick = () => {
      draft.focus();
      document.execCommand(action);
    };
  }
  function fragment() {
    const start = draft.selectionStart;
    const end = draft.selectionEnd;
    return start === end ? {start:0, end:draft.value.length, text:draft.value} :
      {start, end, text:draft.value.slice(start, end)};
  }
  $('copy-edit').onclick = async () => {
    const {text} = fragment();
    if (!text) return notify('Сначала введите текст');
    try { await navigator.clipboard.writeText(text); notify('Скопировано'); }
    catch { notify('Выделите текст и нажмите Ctrl+C'); }
  };

  function busy(value) {
    $('stop').hidden = !value;
    $('send-prompt').hidden = value;
    for (const el of editor.querySelectorAll('[data-task],#language,#prompt,#send-prompt,#undo-edit,#redo-edit')) {
      el.disabled = value || !!preview;
    }
  }
  async function run(mode, detail = '') {
    if (request || preview) return;
    const part = fragment();
    if (!part.text.trim() && mode !== 'prompt') return notify('Введите текст или выделите фрагмент');
    if (new TextEncoder().encode(part.text).length > 64000) return notify(errors.input);
    if (!save()) return;
    request = part;
    draft.readOnly = true;
    busy(true);
    $('task-state').textContent = 'Gemini работает…';
    const answer = await gemini(mode, part.text, detail).catch(() => ({error:'network'}));
    if (request !== part) return;
    request = null;
    if (answer.error) {
      clearTask();
      if (answer.error === 'key') openDialog('gemini-options');
      else if (answer.error !== 'cancelled') $('task-state').textContent = errors[answer.error] || errors.network;
      return;
    }
    preview = {...part, mode, text:answer.text};
    $('result').textContent = answer.text;
    $('task-state').textContent = 'Проверьте вариант перед заменой';
    proposal.hidden = false;
    busy(false);
  }
  for (const el of editor.querySelectorAll('[data-task]')) {
    el.onclick = () => run(el.dataset.task, el.dataset.task === 'translate' ? $('language').value : '');
  }
  $('prompt-form').onsubmit = event => {
    event.preventDefault();
    const prompt = $('prompt').value.trim();
    if (prompt) run('prompt', prompt);
  };
  $('apply').onclick = () => {
    if (!preview) return;
    const {start, end, text, mode} = preview;
    clearTask();
    draft.focus();
    draft.setSelectionRange(start, end);
    // Keep the replacement in the same undo stack as manual edits.
    if (!document.execCommand('insertText', false, text)) draft.setRangeText(text, start, end, 'end');
    if (mode === 'prompt') $('prompt').value = '';
    edit();
    save();
  };
  $('discard').onclick = $('stop').onclick = clearTask;
  const {error} = await gemini('status');
  $('key-help').querySelector('span').textContent = error ? 'Подключить Gemini' : 'Gemini · ключ задан';
  $('key-state').textContent = error ? 'Ключ Gemini API не задан.' : 'Ключ задан. Доступ проверяется при запросе.';
  return () => {
    $('home').hidden = true;
    editor.hidden = false;
    document.title = 'Редактор · CloudBrowser';
    tick();
    if (!current) load(sorted()[0]);
    else draft.focus();
  };
}
