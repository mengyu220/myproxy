// Optional real-browser check. Install Playwright separately, or pass an absolute
// PLAYWRIGHT_MODULE path. Always uses a disposable browser profile.
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { mkdtemp, readFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../", import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), "myproxy-browser-"));
const sockets = new Set();
const servers = [];
let context;
let proxyHits = { http: 0, https: 0, socks4: 0, socks5: 0, connect: 0 };

async function listen(server) {
  servers.push(server);
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}
function tunnel(client, port, reply, remainder = Buffer.alloc(0)) {
  const upstream = net.connect(port, "127.0.0.1", () => {
    client.write(reply);
    if (remainder.length) upstream.write(remainder);
    upstream.pipe(client); client.pipe(upstream);
  });
  sockets.add(upstream);
  upstream.on("close", () => sockets.delete(upstream));
  upstream.on("error", () => client.destroy());
  client.on("close", () => upstream.destroy());
}
function socksServer(version) {
  return net.createServer(socket => {
    let data = Buffer.alloc(0), greeted = false;
    function receive(chunk) {
      data = Buffer.concat([data, chunk]);
      if (version === 5 && !greeted) {
        if (data.length < 2 || data.length < 2 + data[1]) return;
        data = data.subarray(2 + data[1]); greeted = true; socket.write(Buffer.from([5, 0]));
      }
      let port, length;
      if (version === 5) {
        if (data.length < 5) return;
        const addressLength = data[3] === 1 ? 4 : data[3] === 3 ? data[4] + 1 : 16;
        length = 4 + addressLength + 2;
        if (data.length < length) return;
        port = data.readUInt16BE(length - 2);
      } else {
        if (data.length < 9) return;
        const end = data.indexOf(0, 8);
        if (end === -1) return;
        length = end + 1;
        port = data.readUInt16BE(2);
      }
      proxyHits[`socks${version}`]++;
      socket.off("data", receive);
      tunnel(socket, port, Buffer.from(version === 5 ? [5, 0, 0, 1, 127, 0, 0, 1, 0, 0] : [0, 90, 0, 0, 127, 0, 0, 1]), data.subarray(length));
    }
    socket.on("data", receive);
  });
}

try {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(temporary, "key.pem"),
    "-out", join(temporary, "cert.pem"), "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" });
  const tls = { key: await readFile(join(temporary, "key.pem")), cert: await readFile(join(temporary, "cert.pem")) };
  const targetPort = await listen(http.createServer((request, response) => response.end("direct-target")));
  const securePort = await listen(https.createServer(tls, (request, response) => response.end("secure-target")));
  const ports = {};
  for (const scheme of ["http", "https"]) {
    const handler = (request, response) => { proxyHits[scheme]++; response.end(`${scheme}-proxy`); };
    const server = scheme === "https" ? https.createServer(tls, handler) : http.createServer(handler);
    server.on("connect", (request, socket, head) => {
      proxyHits.connect++;
      // This fixture deliberately only tunnels to the local test target.
      tunnel(socket, securePort, "HTTP/1.1 200 Connection Established\r\n\r\n", head);
    });
    ports[scheme] = await listen(server);
  }
  ports.socks4 = await listen(socksServer(4));
  ports.socks5 = await listen(socksServer(5));
  const launchOptions = {
    headless: true,
    ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}),
    ignoreHTTPSErrors: true,
    args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`, "--ignore-certificate-errors", "--disable-background-networking"]
  };
  context = await chromium.launchPersistentContext(join(temporary, "profile"), launchOptions);
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  const id = new URL(worker.url()).host;
  const errors = [];
  async function openPopup() {
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    await page.setViewportSize({ width: 408, height: 600 });
    await page.goto(`chrome-extension://${id}/popup.html`);
    await page.waitForFunction(() => !document.getElementById("mode-options").disabled).catch(async error => {
      console.error("Popup failure:", await page.locator("body").innerText(), errors);
      throw error;
    });
    return page;
  }
  let popup = await openPopup();
  assert.equal(await worker.evaluate(async () => (await chrome.proxy.settings.get({})).levelOfControl), "controllable_by_this_extension");
  console.log("PASS: initial installation leaves browser proxy unchanged");

  async function applyMode(mode) {
    const closed = popup.waitForEvent("close");
    await popup.locator(`input[name="mode"][value="${mode}"]`).click({ force: true });
    await closed;
    popup = await openPopup();
    await popup.waitForFunction(expected => !document.getElementById("mode-options").disabled &&
      document.getElementById("current-mode").textContent === expected,
      ({ direct: "直接连接", system: "系统代理", custom: "HTTP 代理" })[mode]);
  }
  await applyMode("direct");
  assert.equal(await worker.evaluate(async () => (await chrome.proxy.settings.get({})).value.mode), "direct");
  await applyMode("system");
  assert.equal(await worker.evaluate(async () => (await chrome.proxy.settings.get({})).value.mode), "system");
  console.log("PASS: mode cards apply immediately through real Chrome APIs");

  const beforeCustomHeight = await popup.evaluate(() => document.body.scrollHeight);
  await applyMode("custom");
  assert.equal(await popup.locator("#custom-settings").count(), 0);
  assert.equal(await popup.evaluate(() => document.body.scrollHeight), beforeCustomHeight);
  await applyMode("system");
  const settingsOpened = context.waitForEvent("page");
  await popup.locator("#open-settings").click();
  const settings = await settingsOpened;
  await settings.waitForURL(`chrome-extension://${id}/options.html`);
  await settings.waitForFunction(() => document.documentElement.dataset.state === "ready");
  settings.on("pageerror", error => errors.push(error.message));
  const settingsOpenedAgain = context.waitForEvent("page", { timeout: 1000 }).catch(() => null);
  await popup.locator("#open-settings").click();
  assert.equal(await settingsOpenedAgain, null, "opening settings twice should reuse the existing tab");
  console.log("PASS: custom mode stays compact; configuration opens in a separate, reusable tab");

  await settings.locator("#host").fill("127.0.0.1");
  await settings.locator("#port").fill("0");
  await settings.locator("#save-button").click();
  await settings.waitForFunction(() => document.getElementById("feedback").dataset.tone === "error");
  assert.equal(await worker.evaluate(async () => (await chrome.proxy.settings.get({})).value.mode), "system");
  console.log("PASS: invalid custom settings do not change the effective proxy");

  await settings.locator("#advanced-settings summary").click();
  await settings.locator("#bypass").fill("<-loopback>");
  const target = await context.newPage();
  async function pasteServer(text) {
    await settings.locator("#host").evaluate((input, value) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", value);
      input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
    }, text);
  }
  await pasteServer("socks5://[::1]:1080");
  assert.equal(await settings.locator("#scheme").inputValue(), "socks5");
  assert.equal(await settings.locator("#host").inputValue(), "::1");
  await pasteServer(`127.0.0.1:${ports.socks5}`);
  assert.equal(await settings.locator("#port").inputValue(), String(ports.socks5));
  await pasteServer("http://user:pass@proxy.example:80");
  assert.match(await settings.locator("#feedback").innerText(), /账号密码/);
  assert.equal(await settings.locator("#host").inputValue(), "127.0.0.1");
  assert.equal(await settings.locator("#bypass").inputValue(), "<-loopback>");
  await settings.locator("#save-and-apply").click();
  await settings.waitForFunction(() => document.getElementById("feedback").dataset.tone === "success");
  await target.goto(`http://127.0.0.1:${targetPort}/quick-setup`);
  assert.ok(proxyHits.socks5 > 0);
  await popup.waitForFunction(() => document.getElementById("current-mode").textContent === "SOCKS5 代理");
  console.log("PASS: pasted addresses preserve bypass rules and Save and enable immediately routes traffic");
  for (const scheme of ["http", "https", "socks4", "socks5"]) {
    await settings.locator(`[data-scheme="${scheme}"]`).click();
    await settings.locator("#port").fill(String(ports[scheme]));
    const beforeSave = await worker.evaluate(async () => (await chrome.proxy.settings.get({})).value);
    await settings.locator("#save-button").click();
    await settings.waitForFunction(() => document.getElementById("feedback").dataset.tone === "success");
    assert.deepEqual(await worker.evaluate(async () => (await chrome.proxy.settings.get({})).value), beforeSave);
    await popup.waitForFunction(() => !document.getElementById("mode-options").disabled);
    const closed = popup.waitForEvent("close");
    await popup.locator('input[value="custom"]').click({ force: true });
    await closed;
    popup = await openPopup();
    await popup.waitForFunction(() => !document.getElementById("mode-options").disabled && document.getElementById("current-mode").textContent.endsWith("代理"));
    const config = await worker.evaluate(async () => (await chrome.proxy.settings.get({})).value);
    const server = config.rules.singleProxy ?? config.rules.proxyForHttp;
    assert.equal(server.scheme, scheme);
    assert.equal(server.port, ports[scheme]);
    const before = proxyHits[scheme];
    await target.goto(`http://127.0.0.1:${targetPort}/test-${scheme}`, { waitUntil: "domcontentloaded" });
    assert.equal(await target.locator("body").innerText(), scheme.startsWith("socks") ? "direct-target" : `${scheme}-proxy`);
    assert.ok(proxyHits[scheme] > before);
    await target.goto(`https://127.0.0.1:${securePort}/secure-${scheme}`, { waitUntil: "domcontentloaded" });
    assert.equal(await target.locator("body").innerText(), "secure-target");
    console.log(`PASS: ${scheme.toUpperCase()} routes real HTTP and HTTPS traffic through local fixture`);
  }

  await settings.locator("#proxy-url").fill("socks5://127.0.0.1:1080");
  await settings.locator("#import-url").click();
  assert.equal(await settings.locator("#port").inputValue(), "1080");
  await settings.locator("#host").fill("127.0.0.1");
  await settings.locator("#port").fill("7890");
  await settings.locator("#bypass").fill("localhost\n127.0.0.1\n[::1]");
  await settings.locator("#advanced-settings summary").click();
  await settings.waitForTimeout(250);
  await settings.reload();
  await settings.waitForFunction(() => document.documentElement.dataset.state === "ready");
  assert.equal(await settings.locator("#port").inputValue(), "7890");
  assert.equal(await settings.locator("#scheme").inputValue(), "socks5");
  // Unsaved edits must not be used when switching modes.
  await applyMode("direct");
  const customClosed = popup.waitForEvent("close");
  await popup.locator('input[value="custom"]').click({ force: true });
  await customClosed;
  popup = await openPopup();
  assert.equal(await worker.evaluate(async () => (await chrome.proxy.settings.get({})).value.rules.singleProxy.port), ports.socks5);
  console.log("PASS: URL import and editor draft persist; mode switching uses only saved custom settings");
  const artifacts = resolve(root, "..", "artifacts");
  await mkdir(artifacts, { recursive: true });
  await popup.locator("body").screenshot({ path: join(artifacts, "proxy-switcher-preview.png") });
  await settings.screenshot({ path: join(artifacts, "myproxy-settings-preview.png"), fullPage: true });
  const dimensions = await popup.evaluate(() => ({ width: document.body.scrollWidth, height: document.body.scrollHeight,
    statusHeight: document.querySelector(".status-card").getBoundingClientRect().height,
    statusWidth: document.querySelector(".status-card").getBoundingClientRect().width }));
  console.log("Popup dimensions:", dimensions);
  assert.equal(dimensions.width, 408);
  assert.equal(dimensions.statusWidth, 360);
  assert.ok(dimensions.statusHeight < 75);
  assert.ok(dimensions.height < 460);
  assert.deepEqual(errors, []);
  console.log("PASS: compact popup keeps its width, shortens the status card and has no JavaScript errors");
  await context.close();
  context = await chromium.launchPersistentContext(join(temporary, "profile"), launchOptions);
  const restartedWorker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  await restartedWorker.evaluate(async () => {
    for (let i = 0; i < 100; i++) {
      if ((await chrome.proxy.settings.get({})).levelOfControl === "controlled_by_this_extension") return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  });
  const persisted = await restartedWorker.evaluate(async () => ({
    current: await chrome.proxy.settings.get({}), customDraft: (await chrome.storage.local.get("customDraft")).customDraft
  }));
  assert.equal(persisted.current.levelOfControl, "controlled_by_this_extension");
  assert.equal((persisted.current.value.rules.singleProxy ?? persisted.current.value.rules.proxyForHttp).port, ports.socks5);
  assert.equal(persisted.customDraft.port, "7890");
  console.log("PASS: applied proxy and independent draft both persist across browser restart");
  console.log("Traffic counters:", proxyHits);
} finally {
  if (context) await context.close();
  for (const socket of sockets) socket.destroy();
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  await rm(temporary, { recursive: true, force: true });
}
