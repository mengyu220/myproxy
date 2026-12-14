import test from "node:test";
import assert from "node:assert/strict";
import { callApi } from "../proxy-service.js";

globalThis.chrome = { runtime: {} };

test("callback-only browser APIs work without Promise support", async () => {
  const receiver = { get(details, callback) { queueMicrotask(() => callback({ mode: details.mode })); } };
  assert.deepEqual(await callApi(receiver, "get", [{ mode: "system" }], "读取", 100), { mode: "system" });
});

test("a browser API that never responds is rejected instead of loading forever", async () => {
  await assert.rejects(callApi({ get() {} }, "get", [], "读取代理设置", 20), /读取代理设置超时/);
});

test("runtime.lastError is read inside the callback and displayed to the user", async () => {
  const receiver = { get(callback) {
    chrome.runtime.lastError = { message: "代理权限不可用" };
    callback();
    delete chrome.runtime.lastError;
  } };
  await assert.rejects(callApi(receiver, "get", [], "读取", 100), /代理权限不可用/);
});

test("Promise-only and dual callback/Promise implementations settle once", async () => {
  assert.equal(await callApi({ get: async () => "promise" }, "get", [], "读取", 100), "promise");
  assert.equal(await callApi({ get(callback) { callback("callback"); return Promise.resolve("promise"); } }, "get", [], "读取", 100), "callback");
});
