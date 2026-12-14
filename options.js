import { DEFAULT_SETTINGS, DEFAULT_PORTS, SCHEMES, formatEndpoint, parseProxyUrl } from "./core.js";
import { readStored, writeStored, saveCustomSettings, runExclusive } from "./proxy-service.js";

const $ = id => document.getElementById(id);
let draft = { ...DEFAULT_SETTINGS, mode: "custom" };
let busy = true;
let savingTimer;
const hints = {
  http: "HTTP 代理也可用于访问 HTTPS 网站。",
  https: "连接代理服务器时使用 TLS；请确认服务器支持 HTTPS 代理。",
  socks4: "通过 SOCKS4 代理连接；适用于支持 SOCKS4 的服务器。",
  socks5: "通过 SOCKS5 代理连接，域名由代理服务器解析。"
};
function feedback(text = "", tone = "info") {
  $("feedback").textContent = text;
  $("feedback").dataset.tone = tone;
  $("feedback").hidden = !text;
}
function setBusy(value) {
  busy = value;
  $("custom-settings").disabled = value;
  $("save-button").disabled = value;
  $("save-and-apply").disabled = value;
}
function renderDraft() {
  for (const id of ["scheme", "host", "port", "bypass"]) $(id).value = draft[id];
  for (const button of document.querySelectorAll("[data-scheme]")) {
    button.setAttribute("aria-pressed", String(button.dataset.scheme === draft.scheme));
  }
  $("protocol-hint").textContent = hints[draft.scheme];
}
function readFields() {
  for (const id of ["scheme", "host", "port", "bypass"]) draft[id] = $(id).value;
}
function draftChanged() {
  clearTimeout(savingTimer);
  feedback();
  const snapshot = { ...draft };
  savingTimer = setTimeout(() => {
    void runExclusive(() => writeStored({ customDraft: snapshot })).catch(error => feedback(error.message, "error"));
  }, 150);
}
$("protocol-options").addEventListener("click", event => {
  const button = event.target.closest("[data-scheme]");
  if (!button || busy) return;
  readFields();
  if (Number(draft.port) === DEFAULT_PORTS[draft.scheme]) draft.port = String(DEFAULT_PORTS[button.dataset.scheme]);
  draft.scheme = button.dataset.scheme;
  renderDraft();
  draftChanged();
});
for (const id of ["host", "port", "bypass"]) $(id).addEventListener("input", () => {
  readFields();
  draftChanged();
});
function importUrl(text) {
  if (busy) return;
  try {
    const parsed = parseProxyUrl(text, draft.scheme);
    draft = { ...draft, scheme: parsed.scheme, host: parsed.host, port: parsed.port };
    renderDraft();
    draftChanged();
    feedback(`已填入 ${formatEndpoint(parsed)}。`);
    return true;
  } catch (error) { feedback(error.message, "error"); }
}
function importFromField() {
  if (importUrl($("proxy-url").value)) $("proxy-url").value = "";
}
$("host").addEventListener("paste", event => {
  const text = event.clipboardData?.getData("text/plain").trim() ?? "";
  // Leave plain hostnames and bare IPv6 literals to the input's native paste.
  const hasPort = /^[^:]+:[^:]*$/.test(text) || /^\[[^\]]+\]:/.test(text);
  if (!hasPort && !text.includes("://") && !text.includes("@")) return;
  event.preventDefault();
  importUrl(text);
});
$("import-url").addEventListener("click", importFromField);
$("proxy-url").addEventListener("keydown", event => {
  if (event.key === "Enter") { event.preventDefault(); importFromField(); }
});
$("settings-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (busy) return;
  const activate = event.submitter === $("save-and-apply");
  clearTimeout(savingTimer);
  readFields();
  feedback();
  setBusy(true);
  try {
    draft = await saveCustomSettings(draft, { activate });
    renderDraft();
    feedback(activate ? `当前已启用 ${formatEndpoint(draft)}。` : "配置已保存，可在弹窗点击「自定义」启用。", "success");
  } catch (error) { feedback(error.message, "error"); }
  finally { setBusy(false); }
});
async function initialize() {
  document.documentElement.dataset.state = "loading";
  $("retry-settings").hidden = true;
  setBusy(true);
  try {
    const stored = await readStored(["customDraft", "customSettings", "draft"]);
    draft = { ...DEFAULT_SETTINGS, ...(stored.customDraft ?? stored.customSettings ?? stored.draft), mode: "custom" };
    if (!SCHEMES.includes(draft.scheme)) draft.scheme = "http";
    renderDraft();
    setBusy(false);
    document.documentElement.dataset.state = "ready";
  } catch (error) {
    document.documentElement.dataset.state = "error";
    feedback(error.message, "error");
    $("retry-settings").hidden = false;
  }
}
$("retry-settings").addEventListener("click", () => void initialize());
void initialize();
