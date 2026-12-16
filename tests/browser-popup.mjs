// Verify instant mode switching, active-tab auto-reload, auto-close and error recovery in the real toolbar popup.
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../", import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), "myproxy-popup-"));
const servers = [];
async function listen(handler) {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}
let context;
try {
  let directHits = 0;
  let proxyHits = 0;
  const targetPort = await listen((request, response) => {
    if (request.url === "/favicon.ico") { response.writeHead(204); response.end(); return; }
    directHits++;
    response.end(`direct-${directHits}`);
  });
  const proxyPort = await listen((request, response) => {
    if (request.url.endsWith("/favicon.ico")) { response.writeHead(204); response.end(); return; }
    proxyHits++;
    response.end(`proxied-${proxyHits}`);
  });
  context = await chromium.launchPersistentContext(temporary, {
    headless: true,
    ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}),
    args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`, "--disable-background-networking"]
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  await worker.evaluate(port => chrome.storage.local.set({
    customSettings: { mode: "custom", scheme: "http", host: "127.0.0.1", port: String(port), bypass: "<-loopback>" }
  }), proxyPort);
  const activePage = context.pages()[0] || await context.newPage();
  await activePage.bringToFront();
  await activePage.goto(`http://127.0.0.1:${targetPort}/app`);
  assert.equal(await activePage.locator("body").innerText(), "direct-1");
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
  const popupUrl = `chrome-extension://${id}/popup.html`;
  const findPopupTarget = async () => (await cdp.send("Target.getTargets")).targetInfos.find(item => item.url === popupUrl);
  async function openPopup() {
    await worker.evaluate(() => chrome.action.openPopup());
    let target;
    await waitFor(async () => {
      target = await findPopupTarget();
      return Boolean(target);
    }, "open toolbar popup");
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: false });
    await waitFor(async () => await evaluate(sessionId, 'document.documentElement.dataset.state === "ready"'), "initialize toolbar popup");
    return { targetId: target.targetId, sessionId };
  }
  let { sessionId } = await openPopup();
  assert.equal(await evaluate(sessionId, 'Boolean(document.querySelector("button[type=submit]"))'), false);
  await evaluate(sessionId, 'document.querySelector("input[value=custom]").click()');
  await waitFor(async () => !(await findPopupTarget()), "auto-close toolbar popup after switching to custom");
  await waitFor(async () => (await activePage.locator("body").innerText()) === "proxied-1", "auto-reload active tab through newly enabled custom proxy");
  assert.equal(await worker.evaluate(async () => (await chrome.proxy.settings.get({})).value.mode), "fixed_servers");
  assert.equal(await worker.evaluate(() => chrome.action.getBadgeText({})), "HTTP");
  console.log("PASS: switching mode in toolbar popup applies proxy, reloads active page through new proxy and closes popup");

  ({ sessionId } = await openPopup());
  assert.equal(await evaluate(sessionId, 'document.getElementById("current-mode").textContent'), "HTTP 代理");
  await evaluate(sessionId, 'document.querySelector("input[value=direct]").closest(".mode-card").click()');
  await waitFor(async () => !(await findPopupTarget()), "auto-close toolbar popup after switching to direct");
  await waitFor(async () => (await activePage.locator("body").innerText()) === "direct-2", "auto-reload active tab directly after switching to direct");
  assert.equal(await worker.evaluate(async () => (await chrome.proxy.settings.get({})).value.mode), "direct");
  assert.equal(await worker.evaluate(() => chrome.action.getBadgeText({})), "OFF");
  console.log("PASS: switching back to direct reloads active page directly and closes toolbar popup");

  ({ sessionId } = await openPopup());
  await evaluate(sessionId, `{
    const original = chrome.proxy.settings.set;
    chrome.proxy.settings.set = () => {
      chrome.proxy.settings.set = original;
      throw new Error("模拟写入失败");
    };
    document.querySelector("input[value=system]").click();
  }`);
  await waitFor(() => evaluate(sessionId, 'document.getElementById("feedback").dataset.tone === "error" && !document.getElementById("feedback").hidden'), "show switch failure");
  assert.ok(await findPopupTarget(), "popup stays open when switching fails");
  assert.equal(directHits, 2, "failed switch must not reload active page");
  assert.match(await evaluate(sessionId, 'document.getElementById("feedback").textContent'), /模拟写入失败/);
  assert.equal(await evaluate(sessionId, 'document.querySelector("input:checked").value'), "direct");
  await evaluate(sessionId, 'document.querySelector("input[value=system]").click()');
  await waitFor(async () => !(await findPopupTarget()), "auto-close toolbar popup after retry");
  await waitFor(() => directHits === 3, "auto-reload active tab after successful retry");
  assert.equal(await worker.evaluate(async () => (await chrome.proxy.settings.get({})).value.mode), "system");
  assert.equal(await worker.evaluate(() => chrome.action.getBadgeText({})), "SYS");
  console.log("PASS: a failed switch stays open without reloading, then reloads and auto-closes after a successful retry");
} finally {
  if (context) await context.close();
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  await rm(temporary, { recursive: true, force: true });
}
