import { DEFAULT_SETTINGS, buildProxyConfig, configsMatch, describeConfig, formatEndpoint } from "./core.js";
import { getState, applySavedMode, reloadActiveTab, callApi } from "./proxy-service.js";

const $ = id => document.getElementById(id);
let current = null;
let busy = true;
let custom = { ...DEFAULT_SETTINGS, mode: "custom" };
let selectedMode = "system";

function feedback(text = "", tone = "info") {
  $("feedback").textContent = text;
  $("feedback").dataset.tone = tone;
  $("feedback").hidden = !text;
}

function setBusy(value) {
  busy = value;
  const blocked = ["not_controllable", "controlled_by_other_extensions"].includes(current?.levelOfControl);
  $("mode-options").disabled = value || blocked;
}

function renderSelection() {
  document.querySelector(`input[name="mode"][value="${selectedMode}"]`).checked = true;
  const help = {
    direct: "所有网站直接连接，不经过系统或自定义代理。",
    system: "使用操作系统中配置的代理，无需重复填写。",
    custom: "使用已保存的代理服务器，可在独立设置页修改。"
  };
  $("mode-help").textContent = help[selectedMode];
  $("mode-explanation").querySelector("use").setAttribute("href", ({ direct: "#i-globe", system: "#i-system", custom: "#i-sliders" })[selectedMode]);
  const endpoint = formatEndpoint(custom);
  $("custom-endpoint").textContent = endpoint;
  $("custom-endpoint").title = endpoint;
  let applied = false;
  try {
    applied = current?.levelOfControl === "controlled_by_this_extension" && configsMatch(buildProxyConfig({ ...custom, mode: selectedMode }), current.value);
  } catch { /* An invalid legacy profile can be corrected on the settings page. */ }
  $("draft-indicator").textContent = applied ? "已生效 · 点击切换" : "点击即可切换";
}

function renderCurrent(state) {
  current = state.current;
  const description = describeConfig(current.value);
  $("current-mode").textContent = description.name;
  $("current-detail").textContent = description.detail;
  $("current-detail").title = description.detail;
  const controlled = current.levelOfControl === "controlled_by_this_extension";
  $("status-dot").classList.toggle("controlled", controlled);
  $("ownership").textContent = ({
    controlled_by_this_extension: "本插件已接管",
    controlled_by_other_extensions: "其他扩展控制",
    not_controllable: "受策略管理",
    controllable_by_this_extension: "尚未接管"
  })[current.levelOfControl] ?? "尚未接管";
  selectedMode = current.value.mode === "fixed_servers" ? "custom" : ["direct", "system"].includes(current.value.mode) ? current.value.mode : "system";
  $("status-icon").querySelector("use").setAttribute("href", ({ direct: "#i-globe", system: "#i-system", custom: "#i-sliders" })[selectedMode]);
  if (current.levelOfControl === "controlled_by_other_extensions") feedback("代理正由另一个扩展控制，请先停用该扩展的代理功能。", "error");
  else if (current.levelOfControl === "not_controllable") feedback("当前代理受浏览器或组织策略管理，无法修改。", "error");
  else if (controlled && state.lastProxyError) feedback(`浏览器最近报告代理错误：${state.lastProxyError.error}。请检查代理服务是否已启动。`, "error");
  renderSelection();
}

async function applyMode(mode) {
  if ($("mode-options").disabled) return;
  feedback();
  setBusy(true);
  $("draft-indicator").textContent = "正在切换…";
  try {
    const state = await applySavedMode(mode);
    custom = state.customSettings;
    renderCurrent(state);
    await reloadActiveTab();
    window.close();
  } catch (error) {
    renderSelection();
    feedback(error.message, "error");
  } finally { setBusy(false); }
}

$("mode-options").addEventListener("click", event => {
  if (event.target.matches('input[name="mode"]')) void applyMode(event.target.value);
});

$("open-settings").addEventListener("click", () => {
  void callApi(chrome.runtime, "openOptionsPage", [], "打开自定义设置").catch(error => feedback(error.message, "error"));
});

async function refresh() {
  if (busy) return;
  try {
    const state = await getState();
    if (busy) return;
    feedback();
    custom = state.customSettings;
    renderCurrent(state);
    setBusy(false);
  } catch (error) { feedback(error.message, "error"); }
}
chrome.proxy.settings.onChange.addListener(() => void refresh());
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.customSettings) void refresh();
});

async function initialize() {
  document.documentElement.dataset.state = "loading";
  $("retry-state").hidden = true;
  try {
    const state = await getState();
    custom = state.customSettings;
    renderCurrent(state);
    setBusy(false);
    document.documentElement.dataset.state = "ready";
  } catch (error) {
    document.documentElement.dataset.state = "error";
    $("current-mode").textContent = "状态读取失败";
    $("current-detail").textContent = "点击重试，重新读取浏览器代理设置。";
    $("ownership").textContent = "读取失败";
    $("retry-state").hidden = false;
    feedback(error.message, "error");
  }
}
void initialize();
