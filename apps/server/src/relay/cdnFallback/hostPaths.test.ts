import { describe, expect, test } from "bun:test";
import { cdnProbeScriptPath, cdnQuotaGuardScriptPath, cdnQuotaGuardUnitBase } from "./hostPaths";

describe("cdn hostPaths", () => {
  test("legacy unscoped pair uses global probe and quota paths regardless of serviceName", () => {
    const cf = { scopedHostFiles: undefined as boolean | undefined };
    expect(cdnProbeScriptPath("xray-cdn-retzor", cf)).toBe("/usr/local/sbin/vpn-cdn-probe.sh");
    expect(cdnQuotaGuardScriptPath("xray-cdn-retzor", cf)).toBe(
      "/usr/local/lib/cdn-quota-guard/guard.py",
    );
    expect(cdnQuotaGuardUnitBase("xray-cdn-retzor", cf)).toBe("cdn-quota-guard");
  });

  test("scoped pair uses per-service paths", () => {
    const cf = { scopedHostFiles: true as const };
    expect(cdnProbeScriptPath("xray-cdn-retzor", cf)).toBe(
      "/usr/local/sbin/vpn-cdn-probe-xray-cdn-retzor.sh",
    );
  });
});