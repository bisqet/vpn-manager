import { afterEach, describe, expect, test } from "bun:test";
import { buildExitRelayApplyPhases } from "./applyPhases";

describe("applyPhases e2e inject", () => {
  afterEach(() => {
    delete process.env.RELAY_E2E_INJECT_FAIL_PHASE;
  });

  test("omits publish_subs when skipExitSubsPipeline is set", () => {
    const phases = buildExitRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [],
      skipExitSubsPipeline: true,
      changedPaths: new Set(["/root/vpn-subs/users/tok/xray.json"]),
      dockerE2e: true,
    });
    expect(phases.some((p) => p.id === "publish_subs")).toBe(false);
  });

  test("injects exit 1 into targeted phase when RELAY_E2E_INJECT_FAIL_PHASE is set", () => {
    process.env.RELAY_E2E_INJECT_FAIL_PHASE = "deploy_configs";
    const phases = buildExitRelayApplyPhases({
      backupStamp: "t",
      backupPaths: ["/etc/vpn-relay/fast.v4.json"],
      changedPaths: new Set(["/etc/vpn-relay/fast.v4.json"]),
      dockerE2e: true,
    });
    const deploy = phases.find((p) => p.id === "deploy_configs");
    expect(deploy?.script).toContain("RELAY_E2E_INJECT_FAIL_PHASE=deploy_configs");
    expect(deploy?.script).toContain("exit 1");
  });
});