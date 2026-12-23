chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// The browser opens the native side panel from its toolbar action. This listener
// is a fallback for Chromium builds that do not implement the action behavior.
chrome.action.onClicked.addListener((tab) => {
  if (typeof tab.windowId !== "number") return;
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
});
