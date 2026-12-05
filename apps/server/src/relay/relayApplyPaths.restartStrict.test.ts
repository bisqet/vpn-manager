import { describe, expect, test } from "bun:test";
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
});