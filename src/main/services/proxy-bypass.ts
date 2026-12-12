import { isIP, isIPv6 } from "node:net";

const LOOPBACK = ["localhost", "127.0.0.1", "::1"];
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function isHost(value: string): boolean {
  if (isIP(value)) return !value.includes("%");
  return value.length <= 253 && !/^[\d.]+$/.test(value) &&
    value.split(".").every((label) => HOST_LABEL.test(label));
}

function unbracketIPv6(value: string): string {
  const inner = value.slice(1, -1);
  return value.startsWith("[") && value.endsWith("]") && isIPv6(inner) ? inner : value;
}

export function normalizeBypassList(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value !== "string") throw new Error("代理例外需要是文本。");
  const hosts = new Set<string>();
  for (const entry of value.split(/[,，\r\n]/)) {
    const host = unbracketIPv6(entry.trim().toLowerCase());
    if (!host) continue;
    if (!isHost(host)) {
      throw new Error("代理例外请填写域名或 IP，不含协议、端口、路径或通配符，用逗号或换行分隔。");
    }
    hosts.add(host);
  }
  return [...hosts].join("\n");
}

export function proxyBypassRules(original: ReadonlyMap<string, string | undefined>, bypassList: string) {
  const entries = new Map(LOOPBACK.map((host) => [host, host]));
  for (const source of [original.get("NO_PROXY"), original.get("no_proxy"), bypassList]) {
    for (const token of source?.split(/[,\r\n]/) ?? []) {
      const entry = unbracketIPv6(token.trim());
      const key = entry.toLowerCase();
      if (entry && !entries.has(key)) entries.set(key, entry);
    }
  }

  // Only translate recognized NO_PROXY forms. Chromium also accepts control
  // rules such as <-loopback>, which must not be imported from the environment.
  const electron = new Set(["<local>"]);
  for (const entry of entries.values()) {
    if (entry === "*" || isHost(entry)) {
      electron.add(isIPv6(entry) ? `[${entry}]` : entry);
    } else if (/^\*?\./.test(entry) && isHost(entry.slice(entry.indexOf(".") + 1))) {
      electron.add(entry.startsWith(".") ? `*${entry}` : entry);
    }
  }
  return { environment: [...entries.values()].join(","), electron: [...electron].join(",") };
}
