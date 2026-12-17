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
});