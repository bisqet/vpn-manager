import { describe, expect, test } from "bun:test";
import { entryRestartUnitsForChangedPaths } from "./relayApplyPaths";

describe("entryRestartUnitsForChangedPaths", () => {
  test("fast.json-only change restarts vpn-fast.service only", () => {
    const units = entryRestartUnitsForChangedPaths(new Set(["/etc/vpn-relay/fast.json"]));
    expect(units).toEqual(["vpn-fast.service"]);
  });

  test("fast.json plus rathole restarts both relay units", () => {
    const units = entryRestartUnitsForChangedPaths(
      new Set(["/etc/vpn-relay/fast.json", "/etc/vpn-relay/rathole-server.toml"]),
    );
    expect(units.sort()).toEqual(["vpn-fast.service", "vpn-relay.service"].sort());
  });
  test("skips restarting or enabling timer-paired oneshot service when its timer is in changed", () => {
    const changed = new Set([
      "/etc/systemd/system/vpn-subs-sync.service",
      "/etc/systemd/system/vpn-subs-sync.timer",
      "/etc/systemd/system/cdn-quota-guard.service",
      "/etc/systemd/system/cdn-quota-guard.timer",
    ]);
    const entryUnits = entryRestartUnitsForChangedPaths(changed);
    expect(entryUnits).toContain("vpn-subs-sync.timer");
    expect(entryUnits).not.toContain("vpn-subs-sync.service");
    expect(entryUnits).toContain("cdn-quota-guard.timer");
    expect(entryUnits).not.toContain("cdn-quota-guard.service");
  });

  test("vpn-fast-check.sh change restarts vpn-fast.service", () => {
    const units = entryRestartUnitsForChangedPaths(new Set(["/usr/local/sbin/vpn-fast-check.sh"]));
    expect(units).toEqual(["vpn-fast.service"]);
  });
});
