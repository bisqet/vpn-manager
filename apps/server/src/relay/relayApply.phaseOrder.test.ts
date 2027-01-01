import { describe, expect, test } from "bun:test";
import { pairApplyRelayHostPhaseOrder } from "./relayApply";
import {
  buildRestartUnitsShell,
  renderBackboneFailoverGraceBumpShell,
  unitRestartShouldBumpBackboneFailoverGrace,
} from "./relayApplyPaths";

describe("pair apply host phase order", () => {
  test("exit before entry when both sides have work", () => {
    expect(pairApplyRelayHostPhaseOrder(true, true)).toEqual(["exit", "entry"]);
  });

  test("single-side work keeps that side only", () => {
    expect(pairApplyRelayHostPhaseOrder(true, false)).toEqual(["exit"]);
    expect(pairApplyRelayHostPhaseOrder(false, true)).toEqual(["entry"]);
    expect(pairApplyRelayHostPhaseOrder(false, false)).toEqual([]);
  });
});

describe("backbone restart grace bump", () => {
  test("exit xray/udp units bump grace; watchdog does not", () => {
    expect(unitRestartShouldBumpBackboneFailoverGrace("vpn-backbone-xray-exit-bb-1-2.service")).toBe(
      true,
    );
    expect(unitRestartShouldBumpBackboneFailoverGrace("vpn-backbone-udp-exit-bb-1-2.service")).toBe(
      true,
    );
    expect(unitRestartShouldBumpBackboneFailoverGrace("vpn-backbone-watchdog.service")).toBe(false);
  });

  test("restart shell writes grace file after backbone unit restart when state dir provided", () => {
    const script = buildRestartUnitsShell(["vpn-backbone.service"], {
      daemonReload: false,
      backboneFailoverGraceStateDir: "/var/lib/vpn-backbone-bb-1-2",
    });
    const without = buildRestartUnitsShell(["vpn-backbone.service"], { daemonReload: false });
    expect(without).not.toContain("failover-grace-until");
    expect(script).toContain("failover-grace-until");
    expect(script).toContain("WATCHDOG_TIER5_GRACE_S");
    expect(renderBackboneFailoverGraceBumpShell("/var/lib/vpn-backbone-bb-1-2")).toContain(
      "/var/lib/vpn-backbone-bb-1-2/failover-grace-until",
    );
  });
});