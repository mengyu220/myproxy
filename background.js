import { getState, applySettings, restoreSavedProxy, updateBadge, readProxy, writeStored } from "./proxy-service.js";

// Compatibility for old popup pages. The current popup directly calls browser
// APIs and remains usable even when this worker cannot start or respond.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !["getState", "applySettings"].includes(message?.type)) return false;
  Promise.resolve().then(() => message.type === "getState" ? getState() : applySettings(message.settings))
    .then(state => sendResponse({ ok: true, state }))
    .catch(error => sendResponse({ ok: false, error: error.message || "操作失败，请重试。" }));
  return true;
});
chrome.runtime.onInstalled.addListener(() => restoreSavedProxy());
chrome.runtime.onStartup.addListener(() => restoreSavedProxy());
chrome.proxy.settings.onChange.addListener(() => { void updateBadge(); });
chrome.proxy.onProxyError.addListener(details => {
  void readProxy().then(current => {
    if (current.levelOfControl !== "controlled_by_this_extension") return;
    return writeStored({ lastProxyError: {
      error: String(details.error).slice(0, 300), fatal: details.fatal, time: Date.now()
    } });
  }).catch(error => console.warn("无法记录代理错误", error.message));
});
