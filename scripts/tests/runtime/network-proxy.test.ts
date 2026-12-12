import { expect, test } from "bun:test";
import { join } from "node:path";
import { normalizeBypassList, proxyBypassRules } from "../../../src/main/services/proxy-bypass";

test("normalize comma and newline separated hosts without accepting URLs or proxy directives", () => {
  expect(normalizeBypassList(" Model.example.test,\r\nmodel.example.test，192.0.2.1\n[2001:db8::1] "))
    .toBe("model.example.test\n192.0.2.1\n2001:db8::1");
  for (const invalid of ["https://example.test", "example.test:80", "*", "<-loopback>", "example.test;*", 123]) {
    expect(() => normalizeBypassList(invalid)).toThrow();
  }
});

test("merge both environment spellings and translate only supported Chromium rules", () => {
  const original = new Map([
    ["NO_PROXY", "localhost,[::1],.example.test,service.test:8080"],
    ["no_proxy", "LOCALHOST,other.test,<-loopback>"],
  ]);
  const rules = proxyBypassRules(original, "other.test\n2001:db8::1");
  expect(rules.environment).toBe("localhost,127.0.0.1,::1,.example.test,service.test:8080,other.test,<-loopback>,2001:db8::1");
  expect(rules.electron).toBe("<local>,localhost,127.0.0.1,[::1],*.example.test,other.test,[2001:db8::1]");
});

test("legacy settings, edits and disabling use the startup environment without persisting it", () => {
  // Keep the Electron module mock, fetch hook and environment changes out of other tests.
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "network-proxy.fixture.ts")], {
    stderr: "inherit",
  });
  expect(result.exitCode).toBe(0);
});
