import { expect, mock } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimePaths } from "../../../src/shared/contracts";

const setProxy = mock(async (_config: unknown) => {});
mock.module("electron", () => ({
  app: { isReady: () => true },
  net: {},
  session: { defaultSession: { setProxy, closeAllConnections: async () => {} } },
}));
const { NetworkProxyManager } = await import("../../../src/main/services/network-proxy-manager");
const root = await mkdtemp(join(tmpdir(), "maibot-proxy-"));
const path = join(root, "network-proxy.json");
const paths = { userDataRoot: root } as RuntimePaths;
try {
  delete process.env.no_proxy;
  delete process.env.HTTPS_PROXY;
  process.env.NO_PROXY = "inherited.test";
  await writeFile(path, JSON.stringify({ enabled: true, port: 8080 }));
  const manager = new NetworkProxyManager(paths);
  const settings = manager.getSettings();
  expect(settings).toEqual({ enabled: true, port: 8080, bypassList: "" });
  expect(process.env.NO_PROXY).toBe("localhost,127.0.0.1,::1,inherited.test");
  await manager.saveSettings({ ...settings, bypassList: "model.test, MODEL.test" });
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ ...settings, bypassList: "model.test" });
  expect(process.env.no_proxy).toBe("localhost,127.0.0.1,::1,inherited.test,model.test");
  expect(setProxy).toHaveBeenCalledWith({
    mode: "fixed_servers", proxyRules: "http://127.0.0.1:8080",
    proxyBypassRules: "<local>,localhost,127.0.0.1,[::1],inherited.test,model.test",
  });
  await expect(manager.saveSettings({ ...settings, bypassList: "*" })).rejects.toThrow();
  expect(manager.getSettings().bypassList).toBe("model.test");
  await manager.saveSettings(settings);
  expect(process.env.NO_PROXY).toBe("localhost,127.0.0.1,::1,inherited.test");
  await manager.saveSettings({ ...settings, enabled: false });
  expect(process.env.NO_PROXY).toBe("inherited.test");
  expect(process.env.HTTPS_PROXY).toBeUndefined();
  expect(setProxy).toHaveBeenLastCalledWith({ mode: "system" });
} finally {
  await rm(root, { recursive: true, force: true });
}
