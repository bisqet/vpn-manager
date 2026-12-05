import { describe, expect, test } from "bun:test";
import { buildEntryRelayApplyPhases, buildExitRelayApplyPhases } from "./applyPhases";

describe("apply phase targeted restarts", () => {
  test("entry nginx-only change skips vpn-relay restart", () => {
    const phases = buildEntryRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [],
      changedPaths: new Set(["/etc/nginx/conf.d/vpn-subs.conf"]),
    });
    const ids = phases.map((p) => p.id);
    expect(ids).toContain("nginx_validate_reload");
    expect(ids).not.toContain("systemd");
  });

  test("entry firewall-only restarts vpn-relay-fw not vpn-relay", () => {
    const phases = buildEntryRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [],
      changedPaths: new Set(["/usr/local/sbin/vpn-relay-fw.sh"]),
    });
    const systemd = phases.find((p) => p.id === "systemd")!.script;
    expect(phases.some((p) => p.id === "firewall")).toBe(true);
    expect(systemd).toContain("vpn-relay-fw.service");
    expect(systemd).not.toContain("vpn-relay.service");
  });

  test("exit script-only change restarts matching unit only", () => {
    const phases = buildExitRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [],
      changedPaths: new Set(["/usr/local/sbin/vpn-backbone-watch.sh"]),
    });
    const systemd = phases.find((p) => p.id === "systemd")!.script;
    expect(systemd).toContain("vpn-backbone-watch.service");
    expect(systemd).not.toContain("vpn-relay.service");
    expect(systemd).not.toContain("test-hy2.service");
  });

  test("exit subs-users.json alone does not publish or restart stack", () => {
    const phases = buildExitRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [],
      changedPaths: new Set(["/root/vpn-subs/subs-users.json"]),
    });
    expect(phases.some((p) => p.id === "systemd")).toBe(false);
    expect(phases.some((p) => p.id === "publish_subs")).toBe(false);
  });

  test("exit subs user tree change publishes bundle", () => {
    const phases = buildExitRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [],
      changedPaths: new Set(["/root/vpn-subs/users/tok/xray.json"]),
    });
    expect(phases.some((p) => p.id === "publish_subs")).toBe(true);
  });
});