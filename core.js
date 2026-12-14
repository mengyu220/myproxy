export const SCHEMES = ["http", "https", "socks4", "socks5"];
export const DEFAULT_SETTINGS = Object.freeze({
  mode: "system", scheme: "http", host: "127.0.0.1", port: "7890",
  bypass: "localhost\n127.0.0.1\n[::1]"
});
export const DEFAULT_PORTS = Object.freeze({ http: 80, https: 443, socks4: 1080, socks5: 1080 });

export function normalizeHost(input) {
  const host = String(input ?? "").trim();
  if (!host) throw new Error("请填写代理服务器地址。");
  if (/[\s/@?#\\%]/u.test(host) || host.includes("://")) {
    throw new Error("地址中只填写主机名或 IP；完整代理链接请在高级设置中导入。");
  }
  // URL canonicalizes IPv4, IPv6 and internationalized domain names.
  const literal = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  let parsed;
  try { parsed = new URL(`http://${literal}`); }
  catch { throw new Error("代理服务器地址无效，请填写域名、IPv4 或 IPv6 地址。"); }
  if (parsed.port || parsed.pathname !== "/" || !parsed.hostname) {
    throw new Error("请将服务器地址和端口分别填写。");
  }
  return parsed.hostname.replace(/^\[|\]$/g, "");
}

export function parseBypass(input) {
  const entries = String(input ?? "").split(/[\s,;，；]+/u).filter(Boolean);
  if (entries.length > 200) throw new Error("直连例外最多支持 200 条。");
  if (entries.some(item => item.length > 512)) throw new Error("单条直连例外过长。");
  return [...new Set(entries)];
}

export function normalizeSettings(input) {
  if (!input || !["direct", "system", "custom"].includes(input.mode)) {
    throw new Error("请选择有效的连接模式。");
  }
  const settings = {
    mode: input.mode,
    scheme: input.scheme ?? DEFAULT_SETTINGS.scheme,
    host: String(input.host ?? DEFAULT_SETTINGS.host).trim(),
    port: String(input.port ?? DEFAULT_SETTINGS.port).trim(),
    bypass: String(input.bypass ?? DEFAULT_SETTINGS.bypass)
  };
  // An incomplete custom draft must never prevent switching back to direct/system.
  if (settings.mode !== "custom") return settings;
  if (!SCHEMES.includes(settings.scheme)) throw new Error("请选择 HTTP、HTTPS、SOCKS4 或 SOCKS5。");
  settings.host = normalizeHost(settings.host);
  if (!/^\d{1,5}$/.test(settings.port) || Number(settings.port) < 1 || Number(settings.port) > 65535) {
    throw new Error("端口必须是 1–65535 之间的整数。");
  }
  settings.port = String(Number(settings.port));
  settings.bypass = parseBypass(settings.bypass).join("\n");
  return settings;
}

export function buildProxyConfig(input) {
  const settings = normalizeSettings(input);
  if (settings.mode !== "custom") return { mode: settings.mode };
  return {
    mode: "fixed_servers",
    rules: {
      singleProxy: { scheme: settings.scheme, host: settings.host, port: Number(settings.port) },
      bypassList: parseBypass(settings.bypass)
    }
  };
}

export function parseProxyUrl(input, selectedScheme) {
  const raw = String(input ?? "").trim();
  if (raw.includes("@")) throw new Error("请移除代理地址中的账号密码后再填入。");
  const match = /^(?:(http|https|socks4|socks5):\/\/)?(\[[^\]]+\]|[^:/\s?#]+)(?::(\d+))?\/?$/i.exec(raw);
  if (!match || (!match[1] && (!selectedScheme || !match[3]))) {
    throw new Error("请输入完整代理链接或主机:端口，IPv6 地址带端口时请使用方括号。");
  }
  const scheme = match[1]?.toLowerCase() ?? selectedScheme;
  return normalizeSettings({ mode: "custom", scheme, host: match[2], port: match[3] ?? DEFAULT_PORTS[scheme] });
}

export function formatEndpoint(server) {
  if (!server) return "";
  const host = server.host.includes(":") && !server.host.startsWith("[") ? `[${server.host}]` : server.host;
  return `${server.scheme ?? "http"}://${host}:${server.port ?? DEFAULT_PORTS[server.scheme ?? "http"]}`;
}

export function configsMatch(expected, actual) {
  if (!actual || expected.mode !== actual.mode) return false;
  if (expected.mode !== "fixed_servers") return true;
  const wanted = expected.rules.singleProxy;
  const servers = actual.rules?.singleProxy
    ? [actual.rules.singleProxy]
    : [actual.rules?.proxyForHttp, actual.rules?.proxyForHttps, actual.rules?.proxyForFtp];
  if (!servers.every(server => server &&
    (server.scheme ?? "http") === wanted.scheme &&
    normalizeHost(server.host) === normalizeHost(wanted.host) &&
    Number(server.port ?? DEFAULT_PORTS[server.scheme ?? "http"]) === wanted.port)) return false;
  const wantedBypass = [...(expected.rules.bypassList ?? [])].sort();
  const actualBypass = [...(actual.rules?.bypassList ?? [])].sort();
  return JSON.stringify(wantedBypass) === JSON.stringify(actualBypass);
}

export function describeConfig(value = {}) {
  if (value.mode === "direct") return { name: "直接连接", detail: "浏览器不使用代理服务器", badge: "OFF", color: "#64748b" };
  if (value.mode === "system") return { name: "系统代理", detail: "跟随操作系统的代理设置", badge: "SYS", color: "#2563eb" };
  if (value.mode === "fixed_servers") {
    const server = value.rules?.singleProxy ?? value.rules?.proxyForHttps ?? value.rules?.proxyForHttp ?? value.rules?.fallbackProxy;
    const labels = { http: "HTTP", https: "HTTPS", socks4: "SOCKS4", socks5: "SOCKS5" };
    return { name: `${labels[server?.scheme ?? "http"] ?? "自定义"} 代理`, detail: formatEndpoint(server),
      badge: ({ http: "HTTP", https: "TLS", socks4: "S4", socks5: "S5" })[server?.scheme ?? "http"] ?? "ON", color: "#087f6b" };
  }
  return { name: value.mode === "pac_script" ? "自动代理脚本" : "自动检测代理", detail: "当前浏览器使用自动代理配置", badge: "AUTO", color: "#7c3aed" };
}
