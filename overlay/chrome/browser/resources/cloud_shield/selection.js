// Keep all selection work local until the user clicks Translate. No polling,
// document mutations or layout reads while the mouse is dragging.
(() => {
  'use strict';
  let timer, host, task, dragging = false;
  let pointer = null;

  function dismiss() {
    clearTimeout(timer);
    task?.abort();
    task = null;
    if (host) window.removeEventListener('pagehide', dismiss);
    host?.remove();
    host = null;
  }

  async function translateGoogle(text, target, signal) {
    signal.throwIfAborted();
    const port = chrome.runtime.connect({name: 'translate'});
    let cancel;
    try {
      return await new Promise((resolve, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, {once: true});
        port.onDisconnect.addListener(() => reject(new Error(chrome.runtime.lastError?.message)));
        port.onMessage.addListener(resolve);
        port.postMessage({text: text.slice(0, 5000), target});
      });
    } finally {
      signal.removeEventListener('abort', cancel);
      port.disconnect();
    }
  }

  function selection() {
    let field = document.activeElement;
    while (field?.shadowRoot?.activeElement) field = field.shadowRoot.activeElement;
    if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
      if (field.type === 'password' || field.selectionStart == null ||
          /password|one-time-code|cc-/.test(field.autocomplete)) return;
      const text = field.value.slice(field.selectionStart, field.selectionEnd).trim();
      if (text) return {text, rect: field.getBoundingClientRect(), anchor: field};
      return;
    }
    const selected = window.getSelection();
    if (!selected?.rangeCount || selected.isCollapsed) return;
    const text = selected.toString().trim();
    if (!text) return;
    const range = selected.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    const node = range.commonAncestorContainer;
    return {text, rect, anchor: node instanceof Element ? node : node.parentElement};
  }

  function show() {
    if (dragging || document.hidden || !document.hasFocus()) return;
    const pick = selection();
    if (!pick || !document.documentElement) return;
    const {text, rect, anchor} = pick;
    const usePointer = pointer && pointer.x >= rect.left - 15 && pointer.x <= rect.right + 15 &&
        pointer.y >= rect.top - 15 && pointer.y <= rect.bottom + 15;
    const x = usePointer ? pointer.x : rect.left + rect.width / 2;
    const y = usePointer ? pointer.y : rect.top;
    const target = /[а-яё]/i.test(text) ? 'en' : 'ru';
    // Use the top layer to keep site stacking contexts and clipping from
    // hiding the controls. A modal makes siblings outside it inert.
    const local = self.Translator && (self.LanguageDetector || chrome.i18n?.detectLanguage) && text.length <= 5000;
    const width = local ? 226 : 152;
    host = document.createElement('div');
    // A permanent pagehide handler in every frame inhibits fast shutdown.
    window.addEventListener('pagehide', dismiss, {once: true});
    host.popover = 'manual';
    const panel = host.attachShadow({mode: 'closed'});
    const style = new CSSStyleSheet();
    style.replaceSync(`
      :host {all:initial!important;position:fixed!important;z-index:2147483647!important;
        display:block!important;width:max-content!important;inset:auto!important;top:${Math.max(5, Math.min(innerHeight - 48,
          y > 56 ? y - 51 : (usePointer ? y : rect.bottom) + 14))}px!important;
        left:${Math.max(5, Math.min(innerWidth - width - 5, x - width / 2))}px!important;}
      section {color-scheme:dark;display:flex;align-items:center;gap:5px;
        padding:4px;background:#18212f;border:1px solid #405467;border-radius:12px;
        box-shadow:0 4px 18px #0004;color:#f2f8ff;font:14px/1.45 'Segoe UI',sans-serif;}
      button,select {border:none;border-radius:8px;padding:6px;background:transparent;
        font:600 13px 'Segoe UI',sans-serif;color:inherit;cursor:pointer}
      button:hover,select:hover {background:#304058} select {color:#66e7ef}
      button:disabled {cursor:wait} .offline {color:#acddff;border-left:1px solid #405467;border-radius:0 8px 8px 0}
      small {display:block;grid-column:1/-1;padding:4px 7px;color:#c6d8ec;max-width:min(240px,80vw);overflow-wrap:anywhere}
      section.message {display:grid;grid-template-columns:auto auto auto}
      @media (max-width:231px) {section {gap:0} button,select {font-size:12px;padding-inline:3px}}
      output {white-space:pre-wrap;overflow:auto;max-height:35vh;overflow-wrap:anywhere;padding:8px;user-select:text}
      section.result {display:grid;max-width:min(320px,75vw)}
      footer {display:flex;justify-content:end;color:#66e7ef}
      @media(prefers-reduced-motion:no-preference){section{animation:rise .16s ease-out}
        @keyframes rise {from {opacity:0;transform:translateY(4px)}}}
    `);
    panel.adoptedStyleSheets = [style];
    const bar = document.createElement('section');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Перевести';
    button.title = local ? 'Если локальный перевод недоступен, отправить текст в Google Переводчик' :
        'Перевести через Google';
    if (text.length > 5000) button.title = 'Перевести первые 5 000 символов через Google';
    const language = document.createElement('select');
    language.setAttribute('aria-label', 'Язык перевода');
    for (const code of ['ru','en','de','fr','es','it','uk','ja','zh']) {
      language.add(new Option(code.toUpperCase(), code));
    }
    language.value = target;
    bar.append(button, language);
    const offline = document.createElement('button');
    offline.type = 'button';
    offline.className = 'offline';
    offline.textContent = 'Офлайн';
    offline.title = 'Перевести на устройстве. При первом использовании могут загрузиться языковые модели';
    if (local) bar.append(offline);
    panel.append(bar);
    const current = host;
    function fit() {
      bar.style.translate = '';
      const bounds = bar.getBoundingClientRect();
      bar.style.translate = `${Math.min(0, innerWidth - bounds.right - 5)}px ${Math.min(0,innerHeight - bounds.bottom - 5)}px`;
    }
    const status = document.createElement('small');
    status.setAttribute('role', 'status');
    function message(text) {
      if (current !== host) return;
      status.textContent = text;
      bar.className = 'message';
      bar.append(status);
      fit();
    }
    let source;
    language.onchange = () => {
      bar.className = '';
      status.remove();
      offline.textContent = 'Офлайн';
      button.textContent = 'Перевести';
      fit();
    };
    async function translateLocally(allowDownload, signal) {
      let detector, translator;
      const monitor = observer => observer.addEventListener('downloadprogress', e => {
        if (!signal.aborted) message(`Загрузка языковой модели: ${Math.round(e.loaded * 100)} %`);
      });
      const options = allowDownload ? {signal, monitor} : {signal};
      try {
        if (!source) {
          const ready = await self.LanguageDetector?.availability() === 'available';
          signal.throwIfAborted();
          // CLD3 is bundled with the extension API. On a fresh profile it can
          // identify the source without a separate download or a second click.
          if (!ready && chrome.i18n?.detectLanguage) {
            const {languages} = await chrome.i18n.detectLanguage(text);
            const guess = languages.find(item => item.language !== 'und');
            if (guess) source = guess.language;
          }
          if (!source) {
            if (!ready && !allowDownload) throw Error();
            detector = await LanguageDetector.create(options);
            const [first] = await detector.detect(text, {signal});
            source = first.detectedLanguage;
          }
        }
        signal.throwIfAborted();
        const pair = {sourceLanguage:source, targetLanguage:language.value};
        const availability = await Translator.availability(pair);
        signal.throwIfAborted();
        if (availability !== 'available' && (!allowDownload || availability === 'unavailable')) throw Error();
        if (allowDownload && availability !== 'available' && !navigator.userActivation.isActive) {
          message('Язык определён. Для загрузки перевода нажмите «Офлайн» ещё раз.');
          return;
        }
        if (allowDownload) message('Подготовка перевода…');
        translator = await Translator.create({...pair, ...options});
        const translated = await translator.translate(text, {signal});
        if (!translated.trim()) throw Error();
        return translated;
      } finally {
        translator?.destroy();
        detector?.destroy();
      }
    }
    function showResult(translated) {
      const output = document.createElement('output');
      output.textContent = translated;
      output.tabIndex = 0;
      const actions = document.createElement('footer');
      const copy = document.createElement('button');
      copy.textContent = 'Скопировать';
      copy.onclick = async () => {
        try {
          await navigator.clipboard.writeText(translated);
          copy.textContent = 'Скопировано';
        } catch { copy.textContent = 'Выделите текст и нажмите Ctrl+C'; }
      };
      const close = document.createElement('button');
      close.textContent = 'Закрыть';
      close.onclick = dismiss;
      actions.append(copy, close);
      bar.className = 'result';
      bar.replaceChildren(output, actions);
      fit();
    }
    async function translate(event) {
      if (!event.isTrusted || current !== host || task) return;
      const offlineOnly = event.currentTarget === offline;
      task = new AbortController();
      const {signal} = task;
      button.disabled = language.disabled = offline.disabled = true;
      button.textContent = 'Перевести';
      let translated;
      try {
        if (local) {
          message(offlineOnly ? 'Определяем язык…' : 'Переводим…');
          try {
            const timeout = AbortSignal.timeout(offlineOnly ? 120000 : 8000);
            translated = await translateLocally(offlineOnly, AbortSignal.any([signal, timeout]));
          } catch {
            if (offlineOnly) {
              message('Перевод на устройстве недоступен. Для перевода через Google нажмите «Перевести».');
            }
          }
        }
        if (!translated && !offlineOnly && !signal.aborted) {
          message('Перевод через Google…');
          translated = await translateGoogle(text, language.value,
              AbortSignal.any([signal, AbortSignal.timeout(12000)]));
        }
      } catch (error) {
        if (signal.aborted) return;
        button.textContent = 'Повторить';
        message(error.name === 'TimeoutError' ? 'Google не ответил вовремя. Попробуйте ещё раз.' :
            'Не удалось получить перевод от Google. Попробуйте ещё раз.');
      } finally {
        if (current === host) task = null;
        button.disabled = language.disabled = offline.disabled = false;
      }
      if (current === host && translated) showResult(translated);
    }
    for (const control of [button, offline]) {
      control.addEventListener('mousedown', e => e.preventDefault());
      control.addEventListener('click', translate);
    }
    const container = anchor?.closest('dialog:modal') || document.fullscreenElement || document.documentElement;
    container.append(current);
    if (current.isConnected) {
      current.showPopover();
      fit();
    }
  }

  function schedule() {
    if (host?.isConnected && (document.activeElement === host || task)) return;
    dismiss();
    if (!dragging) timer = setTimeout(show, 110);
  }
  document.addEventListener('selectionchange', schedule, true);
  document.addEventListener('select', schedule, true);
  document.addEventListener('close', event => {
    if (host && event.target.contains(host)) dismiss();
  }, true);
  window.addEventListener('pointerdown', event => {
    if (event.target === host) return;
    dismiss();
    dragging = event.button === 0;
    pointer = null;
  }, true);
  window.addEventListener('pointerup', event => {
    if (event.target === host) return;
    dragging = false;
    pointer = {x:event.clientX, y:event.clientY};
    if (event.button === 0) schedule();
  }, true);
  window.addEventListener('keydown', event => {
    pointer = null;
    if (event.key === 'Escape' || event.target !== host) dismiss();
  }, true);
  window.addEventListener('keyup', event => {
    if (event.target !== host && (event.shiftKey || event.key === 'Shift' ||
        (event.ctrlKey && event.code === 'KeyA'))) schedule();
  }, true);
  for (const type of ['blur','pointercancel','resize','contextmenu']) {
    window.addEventListener(type, () => { dragging = false; dismiss(); });
  }
  window.addEventListener('scroll', event => {
    if (host && event.target !== host) dismiss();
  }, {capture:true, passive:true});
})();
