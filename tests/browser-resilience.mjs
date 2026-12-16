// Regression for the real failure mode: a worker that receives messages but
// never replies, plus a browser proxy API that never invokes its callback.
import assert from "node:assert/strict";
import { mkdtemp, rm, cp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const temporary = await mkdtemp(join(tmpdir(), "myproxy-resilience-"));
const root = fileURLToPath(new URL("../", import.meta.url));
const fixture = join(temporary, "extension");
let context;
try {
  await cp(root, fixture, { recursive: true, filter: path => !path.split("/").includes("node_modules") });
  await writeFile(join(fixture, "service-worker.js"), "chrome.runtime.onMessage.addListener(() => true);\n");
  context = await chromium.launchPersistentContext(join(temporary, "profile"), {
    headless: true,
    ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}),
    args: [`--disable-extensions-except=${fixture}`, `--load-extension=${fixture}`, "--disable-background-networking"]
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  const id = new URL(worker.url()).host;
  async function openPopup() {
    const page = await context.newPage();
    await page.goto(`chrome-extension://${id}/popup.html`);
    await page.waitForFunction(() => document.documentElement.dataset.state === "ready", {}, { timeout: 3000 });
    return page;
  }
  let popup = await openPopup();
  const messageResult = await popup.evaluate(() => Promise.race([
    new Promise(resolve => chrome.runtime.sendMessage({ type: "getState" }, () => {
      void chrome.runtime.lastError;
      resolve("replied");
    })),
    new Promise(resolve => setTimeout(() => resolve("no reply"), 100))
  ]));
  assert.equal(messageResult, "no reply");
  console.log("PASS: proxy state loads even when the worker never replies");
  for (const mode of ["direct", "system", "custom"]) {
    const closed = popup.waitForEvent("close", { timeout: 3000 });
    await popup.locator(`input[value="${mode}"]`).click({ force: true });
    await closed;
    popup = await openPopup();
    const active = await popup.evaluate(() => chrome.proxy.settings.get({}));
    assert.equal(active.value.mode, mode === "custom" ? "fixed_servers" : mode);
  }
  console.log("PASS: direct, system and custom apply and auto-close without background responses");

  await context.addInitScript(() => {
    if (location.protocol !== "chrome-extension:" || sessionStorage.getItem("proxy-hang-tested")) return;
    sessionStorage.setItem("proxy-hang-tested", "yes");
    chrome.proxy.settings.get = () => undefined;
  });
  await popup.reload();
  await popup.waitForFunction(() => document.documentElement.dataset.state === "error", {}, { timeout: 5500 });
  assert.match(await popup.locator("#feedback").innerText(), /读取代理设置超时/);
  assert.equal(await popup.locator("#retry-state").isVisible(), true);
  console.log("PASS: unresponsive proxy API shows a timeout and retry button");
  await popup.locator("#retry-state").click();
  await popup.waitForFunction(() => document.documentElement.dataset.state === "ready", {}, { timeout: 3000 });
  assert.equal(await popup.locator("#retry-state").isVisible(), false);
  assert.equal(await popup.locator('input[value="direct"]').isEnabled(), true);
  console.log("PASS: retry recovers the popup when the proxy API responds again");
} finally {
  if (context) await context.close();
  await rm(temporary, { recursive: true, force: true });
}
