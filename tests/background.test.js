import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInThisContext } from "node:vm";
import { DEFAULT_SETTINGS } from "../core.js";

const listeners = {};
let current, stored, setCalls, failSet, overrideSet;
const clone = value => structuredClone(value);
const event = key => ({ addListener: listener => { listeners[key] = listener; } });
function reset(level = "controllable_by_this_extension") {
  current = { value: { mode: "system" }, levelOfControl: level };
  stored = {}; setCalls = []; failSet = false; overrideSet = false;
}
reset();
globalThis.chrome = {
  runtime: { id: "test-extension", onMessage: event("message"), onInstalled: event("installed"), onStartup: event("startup") },
  proxy: {
    settings: {
      get: async () => clone(current),
      set: async details => {
        setCalls.push(clone(details));
        if (failSet) throw new Error("模拟浏览器写入失败");
        if (!overrideSet) current = { value: clone(details.value), levelOfControl: "controlled_by_this_extension" };
      },
      onChange: event("changed")
    },
    onProxyError: event("proxyError")
  },
  storage: { local: {
    get: async () => clone(stored),
    set: async values => { Object.assign(stored, clone(values)); }
  } },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} }
};
// Execute the exact classic worker shipped in the extension, including its bundle.
runInThisContext(await readFile(new URL("../service-worker.js", import.meta.url), "utf8"), { filename: "service-worker.js" });
function send(message, id = "test-extension") {
  return new Promise(resolve => {
    const handled = listeners.message(message, { id }, resolve);
    if (!handled) resolve(null);
  });
}

test("fresh installation and startup never modify the user's proxy without saved settings", async () => {
  reset(); listeners.installed(); listeners.startup();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(setCalls, []);
});

test("startup restores only the last applied settings and preserves the independent draft", async () => {
  reset();
  stored.applied = { ...DEFAULT_SETTINGS, mode: "custom", scheme: "socks5", port: "1080" };
  stored.draft = { ...DEFAULT_SETTINGS, mode: "direct" };
  await listeners.startup();
  assert.equal(current.value.rules.singleProxy.port, 1080);
  assert.equal(stored.draft.mode, "direct");
  await listeners.startup();
  assert.equal(setCalls.length, 1, "already effective settings must not be rewritten");
});

test("startup respects policies and other extensions even when saved settings exist", async () => {
  for (const level of ["not_controllable", "controlled_by_other_extensions"]) {
    reset(level);
    stored.applied = { ...DEFAULT_SETTINGS, mode: "direct" };
    await listeners.startup();
    assert.deepEqual(setCalls, []);
  }
});

test("applying all modes checks the browser result before saving", async () => {
  for (const mode of ["direct", "system", "custom"]) {
    reset();
    const result = await send({ type: "applySettings", settings: { ...DEFAULT_SETTINGS, mode } });
    assert.equal(result.ok, true, result.error);
    assert.equal(setCalls[0].scope, "regular");
    assert.equal(current.value.mode, mode === "custom" ? "fixed_servers" : mode);
    assert.equal(stored.draft.mode, mode);
  }
});

test("policies and extension conflicts block changes without writing settings", async () => {
  for (const level of ["not_controllable", "controlled_by_other_extensions"]) {
    reset(level);
    const result = await send({ type: "applySettings", settings: DEFAULT_SETTINGS });
    assert.equal(result.ok, false);
    assert.deepEqual(setCalls, []);
    assert.equal(stored.draft, undefined);
  }
});

test("invalid input never reaches the proxy API", async () => {
  reset();
  const result = await send({ type: "applySettings", settings: { ...DEFAULT_SETTINGS, mode: "custom", port: "65536" } });
  assert.equal(result.ok, false);
  assert.deepEqual(setCalls, []);
});

test("failed writes and overwritten settings never report success or save a false applied state", async () => {
  for (const failure of ["write", "override"]) {
    reset(); failSet = failure === "write"; overrideSet = failure === "override";
    const result = await send({ type: "applySettings", settings: { ...DEFAULT_SETTINGS, mode: "direct" } });
    assert.equal(result.ok, false);
    assert.equal(stored.draft, undefined);
  }
});

test("simultaneous apply requests are serialized and final settings match the last request", async () => {
  reset();
  const results = await Promise.all(["direct", "custom", "system"].map(mode =>
    send({ type: "applySettings", settings: { ...DEFAULT_SETTINGS, mode } })));
  assert.ok(results.every(result => result.ok));
  assert.deepEqual(setCalls.map(call => call.value.mode), ["direct", "fixed_servers", "system"]);
  assert.equal(stored.draft.mode, "system");
});

test("messages from other extension IDs are ignored", async () => {
  reset();
  assert.equal(await send({ type: "applySettings", settings: DEFAULT_SETTINGS }, "untrusted"), null);
  assert.deepEqual(setCalls, []);
});
