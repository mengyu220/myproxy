import { DEFAULT_SETTINGS, buildProxyConfig, normalizeSettings, configsMatch, describeConfig } from "./core.js";

let queue = Promise.resolve();

// Callback compatibility plus a deadline: a missing browser response must not
// leave the popup loading forever. Promise implementations are also supported.
export function callApi(receiver, method, args, label, timeout = 4000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error instanceof Error ? error : new Error(String(error)));
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error(`${label}超时，请点击重试。`)), timeout);
    try {
      const result = receiver[method](...args, value => {
        const error = chrome.runtime.lastError;
        finish(error ? new Error(`${label}失败：${error.message}`) : null, value);
      });
      if (result && typeof result.then === "function") result.then(value => finish(null, value), error => finish(error));
    } catch (error) { finish(error); }
  });
}

export async function readProxy() {
  const current = await callApi(chrome.proxy.settings, "get", [{ incognito: false }], "读取代理设置");
  if (!current?.value?.mode) throw new Error("浏览器未返回有效的代理设置，请点击重试。");
  return current;
}

export const readStored = keys => callApi(chrome.storage.local, "get", [keys], "读取本机配置");
export const writeStored = values => callApi(chrome.storage.local, "set", [values], "保存本机配置");

export function runExclusive(operation) {
  const task = () => globalThis.navigator?.locks
    ? navigator.locks.request("myproxy-settings", operation)
    : operation();
  const result = queue.then(task);
  queue = result.catch(() => {});
  return result;
}

export async function updateBadge() {
  try {
    const current = await readProxy();
    const description = describeConfig(current.value);
    const ours = current.levelOfControl === "controlled_by_this_extension";
    await Promise.all([
      callApi(chrome.action, "setBadgeText", [{ text: ours ? description.badge : "" }], "更新图标"),
      callApi(chrome.action, "setBadgeBackgroundColor", [{ color: description.color }], "更新图标"),
      callApi(chrome.action, "setTitle", [{ title: `Myproxy · ${description.name}${ours ? "" : "（尚未接管）"}` }], "更新图标")
    ]);
  } catch (error) { console.warn("无法刷新代理状态", error.message); }
}

export async function getState() {
  const [current, stored] = await Promise.all([readProxy(), readStored(["draft", "customSettings", "lastProxyError"])]);
  return {
    current, draft: { ...DEFAULT_SETTINGS, ...stored.draft },
    customSettings: { ...DEFAULT_SETTINGS, ...(stored.customSettings ?? stored.draft), mode: "custom" },
    lastProxyError: stored.lastProxyError ?? null
  };
}

// Keep the saved profile independent of the currently applied mode.
// Migrate existing 1.0.x settings on first save without losing the selected mode.
export function saveCustomSettings(input, { activate = false } = {}) {
  const settings = normalizeSettings({ ...input, mode: "custom" });
  return runExclusive(async () => {
    const { draft } = await readStored("draft");
    await writeStored({
      customSettings: settings, customDraft: settings,
      draft: { ...settings, mode: draft?.mode ?? DEFAULT_SETTINGS.mode }
    });
    if (activate) {
      try { await applyProxy(settings); }
      catch (error) { throw new Error(`配置已保存。${error.message}`); }
    }
    return settings;
  });
}

async function applyProxy(settings) {
  const value = buildProxyConfig(settings);
  const before = await readProxy();
  if (before.levelOfControl === "not_controllable") throw new Error("代理设置受浏览器或组织策略管理，当前无法修改。");
  if (before.levelOfControl === "controlled_by_other_extensions") throw new Error("代理正由另一个扩展控制，请先停用该扩展的代理功能。");
  await callApi(chrome.proxy.settings, "set", [{ value, scope: "regular" }], "应用代理设置");
  const after = await readProxy();
  if (after.levelOfControl !== "controlled_by_this_extension" || !configsMatch(value, after.value)) {
    throw new Error("代理设置未生效，可能有其他扩展或组织策略覆盖了设置。");
  }
  await writeStored({
    draft: settings, applied: settings, lastProxyError: null,
    ...(settings.mode === "custom" ? { customSettings: settings } : {})
  });
  await updateBadge();
}

export function applySettings(input) {
  const settings = normalizeSettings(input);
  return runExclusive(async () => {
    await applyProxy(settings);
    return getState();
  });
}

export function applySavedMode(mode) {
  return runExclusive(async () => {
    const stored = await readStored(["customSettings", "draft"]);
    const settings = normalizeSettings({ ...(stored.customSettings ?? stored.draft), mode });
    await applyProxy(settings);
    return getState();
  });
}

export async function reloadActiveTab() {
  if (!globalThis.chrome?.tabs?.query || !globalThis.chrome?.tabs?.reload) return;
  try {
    let [tab] = await callApi(chrome.tabs, "query", [{ active: true, currentWindow: true }], "查询当前标签页", 1000) ?? [];
    if (!tab) [tab] = await callApi(chrome.tabs, "query", [{ active: true, lastFocusedWindow: true }], "查询当前标签页", 1000) ?? [];
    if (typeof tab?.id !== "number" || tab.id < 0 || tab.url?.startsWith("chrome-extension://")) return;
    await callApi(chrome.tabs, "reload", [tab.id], "刷新当前页面", 1000);
  } catch (error) { console.warn("无法刷新当前页面", error.message); }
}

export function restoreSavedProxy() {
  return runExclusive(async () => {
    const { applied } = await readStored("applied");
    const before = await readProxy();
    if (applied && before.levelOfControl === "controllable_by_this_extension") {
      await callApi(chrome.proxy.settings, "set", [{ value: buildProxyConfig(applied), scope: "regular" }], "恢复代理设置");
    }
    void updateBadge();
  }).catch(error => console.warn("无法恢复上次代理设置", error.message));
}
