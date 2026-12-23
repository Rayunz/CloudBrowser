"use strict";

const NOTE_STORAGE_KEY = "cloudbrowser.notes";
const NOTE_LIMIT = 12_000;
const permissionDialog = document.getElementById("bookmark-permission-dialog");
const bookmarkList = document.getElementById("bookmark-list");
const bookmarkCount = document.getElementById("bookmark-count");
const bookmarkFilter = document.getElementById("bookmark-filter");
const bookmarkNote = document.getElementById("bookmark-note");
const noteEditor = document.getElementById("note-editor");
const noteCount = document.getElementById("note-count");
const saveState = document.getElementById("save-state");
const toastElement = document.getElementById("toast");

let allBookmarks = [];
let bookmarkEventsAttached = false;
let noteSaveTimer = null;
let saveStateTimer = null;
let toastTimer = null;

function hostnameFor(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return url;
  }
}

function safeBookmarkUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

function showToast(message) {
  window.clearTimeout(toastTimer);
  toastElement.textContent = message;
  toastElement.classList.add("is-visible");
  toastTimer = window.setTimeout(() => toastElement.classList.remove("is-visible"), 2800);
}

function renderPermissionRequest() {
  bookmarkList.replaceChildren();
  bookmarkCount.textContent = "";
  const empty = document.createElement("div");
  empty.className = "bookmark-empty";
  empty.textContent = "Разрешите доступ, чтобы увидеть закладки, сохранённые в CloudBrowser.";

  const button = document.createElement("button");
  button.className = "connect-button";
  button.type = "button";
  button.setAttribute("aria-haspopup", "dialog");
  button.innerHTML = '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M10 4v12M4 10h12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg> Подключить закладки';
  button.addEventListener("click", () => permissionDialog.showModal());

  empty.append(document.createElement("br"), button);
  bookmarkList.append(empty);
  bookmarkNote.hidden = false;
}

function collectBookmarks(items, folderName = "", output = []) {
  for (const item of items) {
    if (item.url) {
      const url = safeBookmarkUrl(item.url);
      if (url) {
        output.push({
          id: String(item.id || output.length),
          title: (typeof item.title === "string" && item.title.trim()) || hostnameFor(url),
          url,
          folder: folderName
        });
      }
      continue;
    }

    if (Array.isArray(item.children)) {
      const nextFolder = typeof item.title === "string" && item.title
        ? (folderName ? `${folderName} / ${item.title}` : item.title)
        : folderName;
      collectBookmarks(item.children, nextFolder, output);
    }
  }

  return output;
}

function renderBookmarks() {
  const filter = bookmarkFilter.value.trim().toLocaleLowerCase("ru-RU");
  const visibleBookmarks = filter
    ? allBookmarks.filter((bookmark) => `${bookmark.title} ${hostnameFor(bookmark.url)} ${bookmark.folder}`.toLocaleLowerCase("ru-RU").includes(filter))
    : allBookmarks;

  bookmarkList.replaceChildren();
  bookmarkCount.textContent = allBookmarks.length ? String(allBookmarks.length) : "";
  bookmarkNote.hidden = false;

  if (visibleBookmarks.length === 0) {
    const empty = document.createElement("div");
    empty.className = "bookmark-empty";
    empty.textContent = allBookmarks.length
      ? "Ничего не нашлось. Попробуйте другое название."
      : "В CloudBrowser пока нет закладок для показа.";
    bookmarkList.append(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  const shownBookmarks = visibleBookmarks.slice(0, 100);
  let previousFolder = null;

  for (const bookmark of shownBookmarks) {
    const folder = bookmark.folder && bookmark.folder !== "Bookmarks bar" && bookmark.folder !== "Bookmarks Bar" && bookmark.folder !== "Панель закладок"
      ? bookmark.folder
      : "";

    if (filter && folder !== previousFolder && folder) {
      const folderLabel = document.createElement("div");
      folderLabel.className = "folder-caption";
      folderLabel.textContent = folder;
      fragment.append(folderLabel);
    }

    const anchor = document.createElement("a");
    anchor.className = "bookmark-item";
    anchor.href = bookmark.url;
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
    anchor.title = `${bookmark.title} — ${hostnameFor(bookmark.url)}`;

    const mark = document.createElement("span");
    mark.className = "bookmark-mark";
    mark.setAttribute("aria-hidden", "true");
    mark.textContent = Array.from(bookmark.title)[0]?.toLocaleUpperCase("ru-RU") || "↗";

    const copy = document.createElement("span");
    copy.className = "bookmark-copy";
    const title = document.createElement("span");
    title.className = "bookmark-title";
    title.textContent = bookmark.title;
    const host = document.createElement("span");
    host.className = "bookmark-host";
    host.textContent = hostnameFor(bookmark.url);
    copy.append(title, host);
    anchor.append(mark, copy);
    fragment.append(anchor);
    previousFolder = folder;
  }

  if (visibleBookmarks.length > shownBookmarks.length) {
    const remainder = document.createElement("div");
    remainder.className = "bookmark-empty";
    remainder.textContent = `Показаны первые ${shownBookmarks.length} закладок. Уточните поиск, чтобы найти остальные.`;
    fragment.append(remainder);
  }

  bookmarkList.append(fragment);
}

async function refreshBookmarks() {
  if (!chrome.bookmarks?.getTree) return;

  bookmarkList.setAttribute("aria-busy", "true");
  try {
    const tree = await chrome.bookmarks.getTree();
    allBookmarks = collectBookmarks(Array.isArray(tree) ? tree : []);
    renderBookmarks();
  } catch {
    bookmarkList.replaceChildren();
    const message = document.createElement("div");
    message.className = "bookmark-empty";
    message.textContent = "Не удалось прочитать закладки. Проверьте разрешение и повторите попытку.";
    bookmarkList.append(message);
  } finally {
    bookmarkList.setAttribute("aria-busy", "false");
  }
}

function attachBookmarkEvents() {
  if (bookmarkEventsAttached || !chrome.bookmarks) return;
  bookmarkEventsAttached = true;

  chrome.bookmarks.onCreated.addListener(refreshBookmarks);
  chrome.bookmarks.onRemoved.addListener(refreshBookmarks);
  chrome.bookmarks.onChanged.addListener(refreshBookmarks);
  chrome.bookmarks.onMoved.addListener(refreshBookmarks);
  chrome.bookmarks.onChildrenReordered.addListener(refreshBookmarks);
  chrome.bookmarks.onImportEnded.addListener(refreshBookmarks);
}

async function updateBookmarkAccess() {
  try {
    const granted = await chrome.permissions.contains({ permissions: ["bookmarks"] });
    if (granted) {
      bookmarkNote.hidden = false;
      attachBookmarkEvents();
      await refreshBookmarks();
    } else {
      allBookmarks = [];
      renderPermissionRequest();
    }
    return granted;
  } catch {
    allBookmarks = [];
    renderPermissionRequest();
    return false;
  }
}

document.getElementById("grant-bookmarks").addEventListener("click", async () => {
  try {
    const granted = await chrome.permissions.request({ permissions: ["bookmarks"] });
    permissionDialog.close();
    if (!granted) {
      showToast("Доступ не предоставлен. Закладки можно подключить позже.");
      return;
    }
    await updateBookmarkAccess();
    showToast("Закладки подключены");
  } catch {
    permissionDialog.close();
    showToast("Не удалось запросить доступ к закладкам.");
  }
});

for (const id of ["dismiss-permission", "cancel-permission"]) {
  document.getElementById(id).addEventListener("click", () => permissionDialog.close());
}

document.getElementById("bookmarks-tab").addEventListener("click", () => activateTab("bookmarks"));
document.getElementById("notes-tab").addEventListener("click", () => activateTab("notes"));

function activateTab(tabName) {
  const bookmarksActive = tabName === "bookmarks";
  document.getElementById("bookmarks-tab").classList.toggle("is-active", bookmarksActive);
  document.getElementById("notes-tab").classList.toggle("is-active", !bookmarksActive);
  document.getElementById("bookmarks-tab").setAttribute("aria-selected", String(bookmarksActive));
  document.getElementById("notes-tab").setAttribute("aria-selected", String(!bookmarksActive));
  document.getElementById("bookmarks-panel").hidden = !bookmarksActive;
  document.getElementById("notes-panel").hidden = bookmarksActive;
}

bookmarkFilter.addEventListener("input", renderBookmarks);

function updateNoteCount() {
  noteCount.textContent = `${noteEditor.value.length.toLocaleString("ru-RU")} / ${NOTE_LIMIT.toLocaleString("ru-RU")}`;
}

async function loadNote() {
  try {
    const result = await chrome.storage.local.get(NOTE_STORAGE_KEY);
    if (typeof result[NOTE_STORAGE_KEY] === "string") {
      noteEditor.value = result[NOTE_STORAGE_KEY].slice(0, NOTE_LIMIT);
    }
  } catch {
    setSaveState("Не удалось прочитать заметку", "is-error");
  }
  updateNoteCount();
}

function setSaveState(label, className = "") {
  window.clearTimeout(saveStateTimer);
  saveState.textContent = label;
  saveState.classList.toggle("is-saving", className === "is-saving");
  saveState.classList.toggle("is-error", className === "is-error");
}

async function saveNote() {
  setSaveState("Сохранение…", "is-saving");
  try {
    await chrome.storage.local.set({ [NOTE_STORAGE_KEY]: noteEditor.value.slice(0, NOTE_LIMIT) });
    setSaveState("Сохранено локально");
    saveStateTimer = window.setTimeout(() => setSaveState("Сохраняется автоматически"), 2500);
  } catch {
    setSaveState("Не удалось сохранить", "is-error");
  }
}

noteEditor.addEventListener("input", () => {
  updateNoteCount();
  setSaveState("Будет сохранено…", "is-saving");
  window.clearTimeout(noteSaveTimer);
  noteSaveTimer = window.setTimeout(() => {
    noteSaveTimer = null;
    saveNote();
  }, 450);
});

noteEditor.addEventListener("blur", () => {
  if (noteSaveTimer !== null) {
    window.clearTimeout(noteSaveTimer);
    noteSaveTimer = null;
    saveNote();
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local" || !changes[NOTE_STORAGE_KEY] || document.activeElement === noteEditor) return;
  noteEditor.value = typeof changes[NOTE_STORAGE_KEY].newValue === "string"
    ? changes[NOTE_STORAGE_KEY].newValue.slice(0, NOTE_LIMIT)
    : "";
  updateNoteCount();
});

if (chrome.permissions?.onAdded) {
  chrome.permissions.onAdded.addListener((permissions) => {
    if (permissions.permissions?.includes("bookmarks")) updateBookmarkAccess();
  });
  chrome.permissions.onRemoved.addListener((permissions) => {
    if (permissions.permissions?.includes("bookmarks")) updateBookmarkAccess();
  });
}

document.querySelectorAll('[role="tab"]').forEach((tab) => {
  tab.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const nextTab = tab.id === "bookmarks-tab" ? document.getElementById("notes-tab") : document.getElementById("bookmarks-tab");
    nextTab.focus();
    nextTab.click();
  });
});

updateBookmarkAccess();
loadNote();
