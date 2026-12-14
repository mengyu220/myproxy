// Uses a separate Chrome profile to check the real installed browser, including
// reload and worker wakeup. No daily-use browser profile is read or modified.
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const profile = await mkdtemp(join(tmpdir(), "myproxy-registration-"));
const root = fileURLToPath(new URL("../", import.meta.url));
const expectedVersion = JSON.parse(await readFile(join(root, "manifest.json"), "utf8")).version;
let context;
try {
  context = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.CHROMIUM_EXECUTABLE || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--enable-unsafe-extension-debugging", "--disable-background-networking"]
  });
  const cdp = await context.browser().newBrowserCDPSession();
  console.log("Browser:", (await cdp.send("Browser.getVersion")).product);
  const { id } = await cdp.send("Extensions.loadUnpacked", { path: root });
  const manager = await context.newPage();
  await manager.goto("chrome://extensions/");
  // Match a manual unpacked install: enable Developer mode in this disposable
  // profile. Otherwise branded Chrome disables CDP-loaded extensions on reload.
  await manager.evaluate(() => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));

  async function checkPopup(label) {
    const popup = await context.newPage();
    const errors = [];
    popup.on("pageerror", error => errors.push(error.message));
    // Chrome's developerPrivate reload callback can run before navigation to
    // extension resources is allowed again. Retry only that transient state.
    for (let attempt = 0; ; attempt++) {
      try {
        await popup.goto(`chrome-extension://${id}/popup.html`);
        break;
      } catch (error) {
        if (attempt >= 19 || !error.message.includes("ERR_BLOCKED_BY_CLIENT")) {
          console.error("Reload diagnostics:", await manager.evaluate(async () =>
            (await chrome.developerPrivate.getExtensionsInfo({ includeDisabled: true, includeTerminated: true }))
              .filter(item => item.name === "Myproxy")
              .map(item => ({ state: item.state, disableReasons: item.disableReasons, runtimeErrors: item.runtimeErrors, manifestErrors: item.manifestErrors }))));
          throw error;
        }
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    await popup.waitForFunction(() => !document.getElementById("mode-options").disabled, {}, { timeout: 15000 });
    assert.equal(await popup.title(), "Myproxy");
    assert.equal(await popup.evaluate(() => chrome.runtime.getManifest().version), expectedVersion);
    assert.equal(await popup.evaluate(() => chrome.runtime.getManifest().background.type), undefined);
    assert.deepEqual(errors, []);
    await popup.close();
    const diagnostics = await manager.evaluate(async id => {
      const extensions = await chrome.developerPrivate.getExtensionsInfo({ includeDisabled: true, includeTerminated: true });
      const extension = extensions.find(item => item.id === id);
      return {
        state: extension.state,
        installWarnings: extension.installWarnings ?? [],
        runtimeErrors: extension.runtimeErrors ?? [],
        manifestErrors: extension.manifestErrors ?? []
      };
    }, id);
    assert.equal(diagnostics.state, "ENABLED");
    assert.deepEqual(diagnostics.installWarnings, []);
    assert.deepEqual(diagnostics.runtimeErrors, []);
    assert.deepEqual(diagnostics.manifestErrors, []);
    console.log(`PASS: ${label}; no manifest warnings, registration errors or runtime exceptions`);
  }

  await checkPopup("fresh registration");
  for (let i = 1; i <= 5; i++) {
    await manager.evaluate(id => new Promise((resolve, reject) => {
      chrome.developerPrivate.reload(id, {}, () => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve();
      });
    }), id);
    await checkPopup(`extension reload ${i}`);
  }
  const workerSession = await context.newCDPSession(manager);
  await workerSession.send("ServiceWorker.enable");
  await workerSession.send("ServiceWorker.stopAllWorkers");
  await checkPopup("worker wakeup after termination");
} finally {
  if (context) await context.close();
  await rm(profile, { recursive: true, force: true });
}
