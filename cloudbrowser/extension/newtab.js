"use strict";

const DEFAULT_LINKS = [
  { id: "default-wikipedia", title: "Википедия", url: "https://ru.wikipedia.org/" },
  { id: "default-youtube", title: "YouTube", url: "https://www.youtube.com/" },
  { id: "default-github", title: "GitHub", url: "https://github.com/" },
  { id: "default-gmail", title: "Gmail", url: "https://mail.google.com/" },
  { id: "default-google", title: "Google", url: "https://www.google.com/" },
  { id: "default-google-images", title: "Картинки", url: "https://images.google.com/" }
];

const LINK_STORAGE_KEY = "cloudbrowser.quickLinks";
const quickLinksElement = document.getElementById("quick-links");
const searchForm = document.getElementById("search-form");
const searchInput = document.getElementById("search-input");
const linkDialog = document.getElementById("link-dialog");
const linkForm = document.getElementById("link-form");
const linkNameInput = document.getElementById("link-name");
const linkUrlInput = document.getElementById("link-url");
const linkError = document.getElementById("link-error");
const importDialog = document.getElementById("import-dialog");
const customizeDialog = document.getElementById("customize-dialog");
const toastElement = document.getElementById("toast");

let currentLinks = DEFAULT_LINKS.map((link) => ({ ...link }));
let toastTimer = null;

const APPEARANCE_STORAGE_KEY = "cloudbrowser.appearance";
const ALLOWED_THEMES = new Set(["smoke", "amber", "dusk"]);
const ALLOWED_MODES = new Set(["light", "dark", "system"]);
const DEFAULT_APPEARANCE = { theme: "smoke", mode: "dark", color: "#6f7c94" };
let currentAppearance = { ...DEFAULT_APPEARANCE };

const localStore = {
  async get(key) {
    if (globalThis.chrome?.storage?.local) return chrome.storage.local.get(key);
    try {
      const value = window.localStorage.getItem(key);
      return value === null ? {} : { [key]: JSON.parse(value) };
    } catch {
      return {};
    }
  },
  async set(values) {
    if (globalThis.chrome?.storage?.local) return chrome.storage.local.set(values);
    try {
      for (const [key, value] of Object.entries(values)) {
        window.localStorage.setItem(key, JSON.stringify(value));
      }
    } catch {
      // The page remains usable when local storage is unavailable.
    }
  }
};

function normalizeAppearance(value) {
  if (typeof value === "string" && ALLOWED_THEMES.has(value)) {
    return { ...DEFAULT_APPEARANCE, theme: value };
  }

  if (!value || typeof value !== "object") return { ...DEFAULT_APPEARANCE };

  return {
    theme: ALLOWED_THEMES.has(value.theme) ? value.theme : "smoke",
    mode: ALLOWED_MODES.has(value.mode) ? value.mode : "dark",
    color: typeof value.color === "string" && /^#[\da-f]{6}$/i.test(value.color)
      ? value.color
      : DEFAULT_APPEARANCE.color
  };
}

function applyAppearance(value) {
  currentAppearance = normalizeAppearance(value);
  document.body.dataset.theme = currentAppearance.theme;
  document.body.dataset.mode = currentAppearance.mode;
  document.body.style.setProperty("--accent", currentAppearance.color);

  for (const option of document.querySelectorAll(".mode-option[data-mode]")) {
    option.setAttribute("aria-pressed", String(option.dataset.mode === currentAppearance.mode));
  }

  let selectedColorLabel = "Свой цвет";
  for (const swatch of document.querySelectorAll(".color-swatch[data-color]")) {
    const selected = swatch.dataset.color.toLowerCase() === currentAppearance.color.toLowerCase();
    swatch.setAttribute("aria-pressed", String(selected));
    if (selected) selectedColorLabel = swatch.getAttribute("aria-label") || selectedColorLabel;
  }

  document.getElementById("selected-color-label").textContent = selectedColorLabel;
  document.getElementById("custom-color-input").value = currentAppearance.color;
  document.getElementById("system-color-toggle").checked = currentAppearance.mode === "system";
  document.getElementById("preview-caption").textContent = currentAppearance.mode === "light"
    ? "Светлая тема CloudBrowser"
    : currentAppearance.mode === "system"
      ? "Тема в соответствии с Windows"
      : currentAppearance.theme === "amber"
        ? "Тёплая тема CloudBrowser"
        : currentAppearance.theme === "dusk"
          ? "Сумеречная тема CloudBrowser"
          : "Дымчатая тема CloudBrowser";
}

async function readAppearance() {
  const result = await localStore.get(APPEARANCE_STORAGE_KEY);
  applyAppearance(result[APPEARANCE_STORAGE_KEY]);
}

async function saveAppearance(appearance) {
  currentAppearance = normalizeAppearance(appearance);
  applyAppearance(currentAppearance);
  await localStore.set({ [APPEARANCE_STORAGE_KEY]: currentAppearance });
}

function safeWebUrl(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed)) return null;

  let candidate = trimmed;
  if (!/^https?:\/\//i.test(candidate)) {
    if (/^[a-z][a-z\d+.-]*:/i.test(candidate)) return null;
    candidate = `https://${candidate}`;
  }

  try {
    const url = new URL(candidate);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname || url.username || url.password) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

function looksLikeAddress(value) {
  if (!value || /\s/.test(value)) return false;
  if (/^https?:\/\//i.test(value)) return Boolean(safeWebUrl(value));
  if (/^[a-z][a-z\d+.-]*:/i.test(value)) return false;

  const hostCandidate = value.split(/[/?#]/, 1)[0];
  if (!hostCandidate || hostCandidate.startsWith(".") || hostCandidate.endsWith(".")) return false;
  return hostCandidate === "localhost" || hostCandidate.startsWith("localhost:") || hostCandidate.includes(".");
}

searchForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const query = searchInput.value.trim();
  if (!query) {
    searchInput.focus();
    return;
  }

  if (looksLikeAddress(query)) {
    const url = safeWebUrl(query);
    if (url) window.location.assign(url);
    return;
  }

  window.location.assign(`https://www.google.com/search?q=${encodeURIComponent(query)}`);
});

function hostnameFor(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return url;
  }
}

function createLinkCard(link) {
  const card = document.createElement("article");
  card.className = "link-card";

  const anchor = document.createElement("a");
  anchor.className = "link-target";
  anchor.href = link.url;
  anchor.target = "_blank";
  anchor.rel = "noopener noreferrer";
  anchor.setAttribute("aria-label", `${link.title} — ${hostnameFor(link.url)}`);

  const letter = document.createElement("span");
  letter.className = "link-letter";
  letter.setAttribute("aria-hidden", "true");
  letter.textContent = Array.from(link.title)[0]?.toLocaleUpperCase("ru-RU") || "↗";

  const copy = document.createElement("span");
  copy.className = "link-copy";
  const title = document.createElement("span");
  title.className = "link-title";
  title.textContent = link.title;
  const host = document.createElement("span");
  host.className = "link-host";
  host.textContent = hostnameFor(link.url);
  copy.append(title, host);
  anchor.append(letter, copy);

  const remove = document.createElement("button");
  remove.className = "remove-link";
  remove.type = "button";
  remove.textContent = "×";
  remove.title = `Убрать ссылку «${link.title}»`;
  remove.setAttribute("aria-label", `Убрать ссылку «${link.title}»`);
  remove.addEventListener("click", async () => {
    const nextLinks = currentLinks.filter((entry) => entry.id !== link.id);
    await saveLinks(nextLinks);
    showToast(`Ссылка «${link.title}» убрана`);
  });

  card.append(anchor, remove);
  return card;
}

function renderLinks() {
  quickLinksElement.replaceChildren();

  if (currentLinks.length === 0) {
    const empty = document.createElement("div");
    empty.className = "quick-empty";
    empty.textContent = "Здесь появятся ваши ссылки. Нажмите «Добавить».";
    quickLinksElement.append(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const link of currentLinks) fragment.append(createLinkCard(link));
  quickLinksElement.append(fragment);
}

async function readLinks() {
  try {
    const result = await localStore.get(LINK_STORAGE_KEY);
    if (!Array.isArray(result[LINK_STORAGE_KEY])) return;

    const validLinks = result[LINK_STORAGE_KEY]
      .filter((link) => link && typeof link === "object")
      .map((link) => ({
        id: typeof link.id === "string" ? link.id : crypto.randomUUID(),
        title: typeof link.title === "string" ? link.title.trim().slice(0, 40) : "",
        url: safeWebUrl(link.url)
      }))
      .filter((link) => link.title && link.url)
      .slice(0, 18);

    currentLinks = validLinks;
    renderLinks();
  } catch {
    currentLinks = DEFAULT_LINKS.map((link) => ({ ...link }));
    renderLinks();
  }
}

async function saveLinks(nextLinks) {
  currentLinks = nextLinks.slice(0, 18);
  renderLinks();
  try {
    await localStore.set({ [LINK_STORAGE_KEY]: currentLinks });
  } catch {
    showToast("Не удалось сохранить ссылку. Проверьте доступ к хранилищу.");
  }
}

function showToast(message) {
  window.clearTimeout(toastTimer);
  toastElement.textContent = message;
  toastElement.classList.add("is-visible");
  toastTimer = window.setTimeout(() => toastElement.classList.remove("is-visible"), 2600);
}

function closeDialog(dialog) {
  if (dialog.open) dialog.close();
}

for (const closeButton of document.querySelectorAll("[data-close-dialog]")) {
  closeButton.addEventListener("click", () => {
    closeDialog(linkDialog);
    closeDialog(importDialog);
    closeDialog(customizeDialog);
  });
}

document.getElementById("open-customize").addEventListener("click", () => {
  customizeDialog.showModal();
});

for (const option of document.querySelectorAll(".mode-option[data-mode]")) {
  option.addEventListener("click", () => saveAppearance({
    ...currentAppearance,
    mode: option.dataset.mode
  }));
}

document.getElementById("reset-customize").addEventListener("click", async () => {
  await saveAppearance(DEFAULT_APPEARANCE);
  showToast("Дымчатое оформление восстановлено");
});

for (const swatch of document.querySelectorAll(".color-swatch[data-color]")) {
  swatch.addEventListener("click", () => saveAppearance({
    ...currentAppearance,
    color: swatch.dataset.color,
    theme: swatch.dataset.color === "#9a5d28" || swatch.dataset.color === "#936754"
      ? "amber"
      : swatch.dataset.color === "#815a70" || swatch.dataset.color === "#943a81" || swatch.dataset.color === "#7358a0"
        ? "dusk"
        : "smoke"
  }));
}

document.getElementById("custom-color-input").addEventListener("input", (event) => {
  saveAppearance({ ...currentAppearance, theme: "smoke", color: event.currentTarget.value });
});

document.getElementById("system-color-toggle").addEventListener("change", (event) => {
  saveAppearance({
    ...currentAppearance,
    mode: event.currentTarget.checked ? "system" : "dark"
  });
});

document.getElementById("add-link").addEventListener("click", () => {
  if (currentLinks.length >= 18) {
    showToast("Можно сохранить до 18 быстрых ссылок.");
    return;
  }
  linkForm.reset();
  linkError.hidden = true;
  linkDialog.showModal();
  window.setTimeout(() => linkNameInput.focus(), 0);
});

linkForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  linkError.hidden = true;

  const title = linkNameInput.value.trim();
  const url = safeWebUrl(linkUrlInput.value);
  if (!title || title.length > 40) {
    linkError.textContent = "Введите название длиной до 40 символов.";
    linkError.hidden = false;
    linkNameInput.focus();
    return;
  }
  if (!url) {
    linkError.textContent = "Укажите действительный адрес сайта, например example.com.";
    linkError.hidden = false;
    linkUrlInput.focus();
    return;
  }
  if (currentLinks.length >= 18) {
    closeDialog(linkDialog);
    showToast("Можно сохранить до 18 быстрых ссылок.");
    return;
  }

  await saveLinks([...currentLinks, { id: crypto.randomUUID(), title, url }]);
  closeDialog(linkDialog);
  showToast("Быстрая ссылка сохранена на устройстве");
});

document.getElementById("open-panel").addEventListener("click", async () => {
  try {
    if (!chrome.sidePanel?.open || !chrome.windows?.getCurrent) throw new Error("Side panel is not available");
    const currentWindow = await chrome.windows.getCurrent();
    if (typeof currentWindow.id !== "number") throw new Error("Current browser window not found");
    await chrome.sidePanel.open({ windowId: currentWindow.id });
  } catch {
    showToast("Откройте боковую панель CloudBrowser кнопкой расширения на панели браузера.");
  }
});

document.getElementById("open-import").addEventListener("click", () => importDialog.showModal());

document.getElementById("start-import").addEventListener("click", async () => {
  try {
    if (chrome.tabs?.create) {
      await chrome.tabs.create({ url: "chrome://settings/importData" });
    } else {
      window.open("chrome://settings/importData", "_blank", "noopener");
    }
    closeDialog(importDialog);
  } catch {
    showToast("Откройте импорт вручную: chrome://settings/importData");
  }
});

document.getElementById("open-password-manager").addEventListener("click", async () => {
  try {
    if (chrome.tabs?.create) {
      await chrome.tabs.create({ url: "chrome://password-manager/settings" });
    } else {
      window.open("chrome://password-manager/settings", "_blank", "noopener");
    }
    closeDialog(importDialog);
  } catch {
    showToast("Откройте менеджер паролей вручную: chrome://password-manager/settings");
  }
});

if (globalThis.chrome?.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    if (changes[LINK_STORAGE_KEY]) readLinks();
    if (changes[APPEARANCE_STORAGE_KEY]) {
      applyAppearance(changes[APPEARANCE_STORAGE_KEY].newValue);
    }
  });
}

renderLinks();
readLinks();
readAppearance();
