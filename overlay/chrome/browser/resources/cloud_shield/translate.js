'use strict';

const targets = new Set(['ru', 'en', 'de', 'fr', 'es', 'it', 'uk', 'ja', 'zh']);

async function translate(text, target, signal) {
  const response = await fetch(
      `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${target}&dt=t`, {
        method: 'POST',
        body: new URLSearchParams({q: text}),
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        signal,
      });
  if (!response.ok) throw Error();
  const [segments] = await response.json();
  if (!Array.isArray(segments)) throw Error();
  const result = segments.map(segment => {
    if (!Array.isArray(segment) || typeof segment[0] !== 'string') throw Error();
    return segment[0];
  }).join('');
  if (!result.trim()) throw Error();
  return result;
}

// One port per click, so cancelling a card only aborts its own request.
chrome.runtime.onConnect.addListener(port => {
  const {sender} = port;
  if (port.name !== 'translate' || sender?.id !== chrome.runtime.id || !sender.tab ||
      !/^(?:https?:\/\/|about:(?:blank|srcdoc)(?:[?#]|$))/.test(sender.url)) {
    port.disconnect();
    return;
  }
  const controller = new AbortController();
  port.onDisconnect.addListener(() => controller.abort());
  port.onMessage.addListener(async function request(message) {
    port.onMessage.removeListener(request);
    const {text, target} = message || {};
    if (typeof text !== 'string' || text.length > 5000 || !text.trim() || !targets.has(target)) {
      port.disconnect();
      return;
    }
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
      const result = await translate(text, target, signal);
      if (!controller.signal.aborted) port.postMessage(result);
    } catch {
      if (!controller.signal.aborted) port.disconnect();
    }
  });
});
