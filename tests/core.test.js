import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS, buildProxyConfig, configsMatch, normalizeHost, normalizeSettings, parseBypass, parseProxyUrl } from "../core.js";

test("direct/system ignore an incomplete custom draft and contain no proxy rules", () => {
  for (const mode of ["direct", "system"]) {
    assert.deepEqual(buildProxyConfig({ mode, host: "", port: "" }), { mode });
  }
});

test("all supported protocols route both HTTP and HTTPS through singleProxy", () => {
  for (const scheme of ["http", "https", "socks4", "socks5"]) {
    assert.deepEqual(buildProxyConfig({ ...DEFAULT_SETTINGS, mode: "custom", scheme }).rules.singleProxy,
      { scheme, host: "127.0.0.1", port: 7890 });
  }
});

test("host parsing supports IPv6, Unicode and canonical IP literals", () => {
  assert.equal(normalizeHost(" [2001:db8::1] "), "2001:db8::1");
  assert.equal(normalizeHost("::1"), "::1");
  assert.equal(normalizeHost("例子.测试"), "xn--fsqu00a.xn--0zwm56d");
  for (const host of ["", "http://proxy.example", "user:pass@proxy", "proxy/path", "proxy:7890", "invalid host", "256.1.1.1", "proxy?x", "proxy\\path"]) {
    assert.throws(() => normalizeHost(host), Error, host);
  }
});

test("port validation rejects missing, fractional, negative and out-of-range values", () => {
  for (const port of ["", "0", "65536", "-1", "1.5", "8e3", "abc"]) {
    assert.throws(() => normalizeSettings({ ...DEFAULT_SETTINGS, mode: "custom", port }), /端口/);
  }
  for (const port of ["1", "65535", "07890"]) {
    assert.equal(buildProxyConfig({ ...DEFAULT_SETTINGS, mode: "custom", port }).rules.singleProxy.port, Number(port));
  }
});

test("bypass entries preserve browser patterns, deduplicate and accept common separators", () => {
  assert.deepEqual(parseBypass("localhost, *.example.com\n192.168.0.0/16；[::1] localhost;<local>"),
    ["localhost", "*.example.com", "192.168.0.0/16", "[::1]", "<local>"]);
  assert.deepEqual(parseBypass(""), []);
});

test("proxy URL import preserves explicit default ports for every scheme", () => {
  for (const [url, scheme, host, port] of [
    ["http://127.0.0.1:7890", "http", "127.0.0.1", "7890"],
    ["https://proxy.example", "https", "proxy.example", "443"],
    ["https://proxy.example:80", "https", "proxy.example", "80"],
    ["socks5://[::1]:80", "socks5", "::1", "80"],
    ["socks4://proxy.example/", "socks4", "proxy.example", "1080"]
  ]) {
    const result = parseProxyUrl(url);
    assert.deepEqual([result.scheme, result.host, result.port], [scheme, host, port]);
  }
  for (const url of ["ftp://proxy:21", "http://user:pass@proxy:8080", "http://proxy:0", "http://proxy/path", "http://proxy?x=1"]) {
    assert.throws(() => parseProxyUrl(url));
  }
});

test("pasted host:port uses the selected protocol, and a full URL overrides it", () => {
  const ipv6 = parseProxyUrl("[::1]:1081", "socks5");
  assert.deepEqual([ipv6.scheme, ipv6.host, ipv6.port], ["socks5", "::1", "1081"]);
  assert.equal(parseProxyUrl("proxy.example:443", "https").scheme, "https");
  assert.equal(parseProxyUrl("HTTPS://proxy.example:80", "http").port, "80");
  assert.equal(parseProxyUrl("HTTPS://proxy.example:80", "http").scheme, "https");
  for (const input of ["proxy.example:", "proxy.example:65536", "ftp://proxy.example:21", "name:secret@proxy.example:80", "::1:1080"]) {
    assert.throws(() => parseProxyUrl(input, "http"));
  }
});

test("effective configuration comparison accepts Chrome-expanded rules but rejects differences", () => {
  const expected = buildProxyConfig({ ...DEFAULT_SETTINGS, mode: "custom" });
  const server = expected.rules.singleProxy;
  const expanded = { mode: "fixed_servers", rules: {
    proxyForHttp: server, proxyForHttps: server, proxyForFtp: server,
    bypassList: [...expected.rules.bypassList].reverse()
  } };
  assert.ok(configsMatch(expected, expanded));
  assert.ok(configsMatch(expected, expected));
  assert.ok(!configsMatch(expected, { mode: "direct" }));
  assert.ok(!configsMatch(expected, { ...expected, rules: { ...expected.rules, bypassList: [] } }));
  assert.ok(!configsMatch(expected, { ...expected, rules: { ...expected.rules, singleProxy: { ...server, port: 1080 } } }));
});
