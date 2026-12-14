import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS } from "../core.js";
import { getState, saveCustomSettings, applySettings, applySavedMode } from "../proxy-service.js";

function fixture(initial) {
  const stored = structuredClone(initial);
  let current = { value: { mode: "system" }, levelOfControl: "controllable_by_this_extension" };
  let writes = 0;
  globalThis.chrome = {
    runtime: {},
    storage: { local: {
      get: async () => structuredClone(stored),
      set: async values => Object.assign(stored, structuredClone(values))
    } },
    proxy: { settings: {
      get: async () => structuredClone(current),
      set: async ({ value }) => { writes++; current = { value, levelOfControl: "controlled_by_this_extension" }; }
    } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} }
  };
  return { stored, writes: () => writes };
}

test("old custom settings migrate into the independent profile; saving never applies a proxy", async () => {
  const f = fixture({ draft: { ...DEFAULT_SETTINGS, mode: "direct", host: "legacy.example", port: "8080" } });
  assert.equal((await getState()).customSettings.host, "legacy.example");
  await saveCustomSettings({ ...DEFAULT_SETTINGS, host: "new.example", port: "443", scheme: "https" });
  assert.equal(f.writes(), 0);
  assert.equal(f.stored.draft.mode, "direct");
  assert.equal(f.stored.customSettings.host, "new.example");
  assert.deepEqual(f.stored.customDraft, f.stored.customSettings);
  assert.equal(f.stored.applied, undefined);
});

test("unsaved editor data cannot override the saved profile when switching modes", async () => {
  const saved = { ...DEFAULT_SETTINGS, mode: "custom", scheme: "socks5", port: "1080" };
  const f = fixture({ customSettings: saved, customDraft: { ...saved, port: "0" } });
  for (const mode of ["direct", "system", "custom"]) {
    const state = await getState();
    await applySettings({ ...state.customSettings, mode });
    assert.deepEqual(f.stored.customSettings, saved);
    assert.equal(f.stored.customDraft.port, "0");
  }
  assert.equal(f.stored.applied.port, "1080");
  assert.equal(f.writes(), 3);
});

test("saving and activating serializes with a popup switch to the saved server", async () => {
  const f = fixture({ draft: { ...DEFAULT_SETTINGS, host: "old.example" } });
  const profile = { ...DEFAULT_SETTINGS, scheme: "socks5", host: "new.example", port: "1080" };
  await Promise.all([saveCustomSettings(profile, { activate: true }), applySavedMode("custom")]);
  assert.equal(f.writes(), 2);
  assert.equal(f.stored.applied.host, "new.example");
  assert.deepEqual(f.stored.applied, f.stored.customDraft);
});

test("a blocked activation keeps the saved profile and last successful application", async () => {
  const f = fixture({ applied: { mode: "system" } });
  chrome.proxy.settings.get = async () => ({ value: { mode: "system" }, levelOfControl: "not_controllable" });
  await assert.rejects(saveCustomSettings(DEFAULT_SETTINGS, { activate: true }), /配置已保存.*策略/);
  assert.equal(f.writes(), 0);
  assert.equal(f.stored.customSettings.port, "7890");
  assert.deepEqual(f.stored.applied, { mode: "system" });
});
