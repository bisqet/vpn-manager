import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  buildRequireUnitsActiveShell,
  buildRestartUnitsShell,
  exitRestartUnitsForChangedPaths,
} from "./relayApplyPaths";

describe("strict systemd restart scripts", () => {
  test("restart script does not hide systemctl failures", () => {
    const script = buildRestartUnitsShell(["vpn-relay.service"], { daemonReload: false });
    expect(script).toContain("systemctl restart 'vpn-relay.service'");
    expect(script).not.toContain("|| true");
    expect(script).toContain("systemctl is-active");
  });

  test("require active shell fails after retries", () => {
    const script = buildRequireUnitsActiveShell(["vpn-fast.service"]);
    expect(script).toContain("not active after restart");
    expect(script).toContain("exit 1");
  });

  test("inactive stack file change does not restart relay tunnel", () => {
    const units = exitRestartUnitsForChangedPaths(new Set(["/etc/vpn-relay/fast.v4.json"]), {
      backboneActive: "v6",
    });
    expect(units).not.toContain("vpn-relay.service");
  });

  test("skipMissingUnits scripts pass bash -n and only continue inside loops", () => {
    const script = buildRestartUnitsShell(["vpn-backbone.service", "vpn-backbone-udp-bridge.service"], {
      skipMissingUnits: true,
    });
    const syntax = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
    expect(syntax.status).toBe(0);

    const requireOnly = buildRequireUnitsActiveShell(["vpn-backbone.service"], { skipMissingUnits: true });
    expect(spawnSync("bash", ["-n"], { input: requireOnly, encoding: "utf8" }).status).toBe(0);
    expect(requireOnly).toContain("for u in");
    expect(requireOnly).toContain("continue");
    const topLevelContinue = requireOnly
      .split("\n")
      .some((line) => /^\s*continue\s*;?\s*$/.test(line));
    expect(topLevelContinue).toBe(false);
  });
});