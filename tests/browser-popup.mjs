// Verify instant mode switching and error recovery in the real toolbar popup.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../", import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), "myproxy-popup-"));
let context;
try {
  context = await chromium.launchPersistentContext(temporary, {
    headless: true,
    ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}),
    args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`, "--disable-background-networking"]
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  const cdp = await context.browser().newBrowserCDPSession();
  const id = new URL(worker.url()).host;
  // Toolbar popups are CDP targets but may not surface as Playwright pages.
  const received = new Map();
  cdp.on("Target.receivedMessageFromTarget", ({ message }) => {
    const reply = JSON.parse(message);
    const pending = received.get(reply.id);
    if (pending) { received.delete(reply.id); pending(reply); }
  });
  let sequence = 0;
  async function evaluate(sessionId, expression) {
    const command = ++sequence;
    const result = new Promise(resolve => received.set(command, resolve));
    await cdp.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({
      id: command, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true }
    }) });
    const response = await result;
    assert.equal(response.error, undefined, JSON.stringify(response));
    assert.equal(response.result.exceptionDetails, undefined, JSON.stringify(response));
    return response.result.result.value;
  }
  async function waitFor(check, label) {
    for (let i = 0; i < 100; i++) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    throw new Error(`Timed out: ${label}`);
  }
  async function openPopup() {
    await worker.evaluate(() => chrome.action.openPopup());
    let target;
    await waitFor(async () => {
      target = (await cdp.send("Target.getTargets")).targetInfos.find(item => item.url === `chrome-extension://${id}/popup.html`);
      return Boolean(target);
    }, "open toolbar popup");
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: false });
    await waitFor(async () => await evaluate(sessionId, 'document.documentElement.dataset.state === "ready"'), "initialize toolbar popup");
    return { targetId: target.targetId, sessionId };
  }
  const { sessionId } = await openPopup();
  assert.equal(await evaluate(sessionId, 'Boolean(document.querySelector("button[type=submit]"))'), false);
  await evaluate(sessionId, 'document.querySelector("input[value=direct]").click()');
  await waitFor(() => evaluate(sessionId, '!document.getElementById("mode-options").disabled && document.getElementById("current-mode").textContent === "直接连接"'), "instant mode switch");
  assert.equal(await worker.evaluate(async () => (await chrome.proxy.settings.get({})).value.mode), "direct");
  console.log("PASS: a single mode click in the toolbar popup switches the browser proxy");

  await evaluate(sessionId, `{
    const original = chrome.proxy.settings.set;
    chrome.proxy.settings.set = () => {
      chrome.proxy.settings.set = original;
      throw new Error("模拟写入失败");
    };
    document.querySelector("input[value=system]").click();
  }`);
  await waitFor(() => evaluate(sessionId, 'document.getElementById("feedback").dataset.tone === "error" && !document.getElementById("feedback").hidden'), "show switch failure");
  assert.match(await evaluate(sessionId, 'document.getElementById("feedback").textContent'), /模拟写入失败/);
  assert.equal(await evaluate(sessionId, 'document.querySelector("input:checked").value'), "direct");
  await evaluate(sessionId, 'document.querySelector("input[value=system]").click()');
  await waitFor(() => evaluate(sessionId, '!document.getElementById("mode-options").disabled && document.getElementById("current-mode").textContent === "系统代理"'), "retry mode switch");
  assert.equal(await worker.evaluate(async () => (await chrome.proxy.settings.get({})).value.mode), "system");
  console.log("PASS: a failed switch shows the error and the user can retry the same mode");
} finally {
  if (context) await context.close();
  await rm(temporary, { recursive: true, force: true });
}
