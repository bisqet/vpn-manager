import { describe, expect, test } from "bun:test";
import { entryRestartUnitsForChangedPaths } from "./relayApplyPaths";

describe("entryRestartUnitsForChangedPaths", () => {
  test("rathole-server.toml change restarts vpn-relay only", () => {
    const units = entryRestartUnitsForChangedPaths(new Set(["/etc/vpn-relay/rathole-server.toml"]));
    expect(units).toEqual(["vpn-relay.service"]);
  });

  test("legacy fast.json path change does not restart vpn-fast", () => {
    const units = entryRestartUnitsForChangedPaths(new Set(["/etc/vpn-relay/fast.json"]));
    expect(units).toEqual(["vpn-relay.service"]);
    expect(units).not.toContain("vpn-fast.service");
  });

  test("systemd unit file paths do not schedule data-plane restarts", () => {
    const changed = new Set([
      "/etc/systemd/system/vpn-subs-sync.service",
      "/etc/systemd/system/vpn-subs-sync.timer",
      "/etc/systemd/system/cdn-quota-guard.service",
      "/etc/systemd/system/cdn-quota-guard.timer",
    ]);
    const entryUnits = entryRestartUnitsForChangedPaths(changed);
    expect(entryUnits).toEqual([]);
  });
});