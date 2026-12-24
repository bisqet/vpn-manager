import { describe, expect, test } from "bun:test";
import {
  BACKBONE_LADDER_PATH,
  XRAY_BACKBONE_CONFIG_PATH,
  XRAY_BACKBONE_EXIT_SYSTEMD_UNIT,
} from "./xrayTieredBackbone/constants";
import {
  buildEntryRelayApplyPhases,
  buildExitPreflightPhases,
  buildExitRelayApplyPhases,
  buildRelayTeardownScript,
  renderCoreBinsInstallScript,
} from "./applyPhases";

describe("apply phase targeted restarts", () => {
  test("tiered entry deploy_configs requires backbone ladder and udp bridge", () => {
    const phases = buildEntryRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [],
      xrayTieredBackbone: true,
      changedPaths: new Set(["/etc/vpn-relay/backbone.json"]),
    });
    const deploy = phases.find((p) => p.id === "deploy_configs")!.script;
    expect(deploy).toContain(BACKBONE_LADDER_PATH);
    expect(deploy).toContain("backbone-udp-bridge.json");
  });

  test("entry ladder change restarts watchdog with ladder preflight", () => {
    const phases = buildEntryRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [],
      xrayTieredBackbone: true,
      changedPaths: new Set([BACKBONE_LADDER_PATH]),
    });
    const systemd = phases.find((p) => p.id === "systemd")!.script;
    expect(systemd).toContain("vpn-backbone-watchdog.service");
    expect(systemd).toContain(BACKBONE_LADDER_PATH);
    expect(systemd).toContain("__pycache__");
  });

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
  test("renderCoreBinsInstallScript auto-installs rathole, sing-box, and optional CDN prereqs on real hosts", () => {
    const baseScript = renderCoreBinsInstallScript({ dockerE2e: false });
    expect(baseScript).toContain("rathole-org/rathole");
    expect(baseScript).toContain("bisqet/vpn-manager/releases/download/sing-box-v1.11.5-v2ray-api");
    expect(baseScript).toContain("with_v2ray_api");
    expect(baseScript).not.toContain("XTLS/Xray-core");

    const cdnScript = renderCoreBinsInstallScript({
      dockerE2e: false,
      cdnPrereqs: { installXray: true, installNginx: true, installNftables: true },
    });
    expect(cdnScript).toContain("XTLS/Xray-core");
    expect(cdnScript).toContain("nginx");
    expect(cdnScript).toContain("nftables");
  });

  test("buildExitPreflightPhases runs only install_bins before SFTP uploads sidecar script", () => {
    const preflight = buildExitPreflightPhases({ dockerE2e: false });
    expect(preflight.map((p) => p.id)).toEqual(["install_bins"]);
  });

  test("exit xray tiered apply restarts vpn-backbone-xray-exit not vpn-backbone.service", () => {
    const phases = buildExitRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [],
      xrayTieredBackbone: true,
      changedPaths: new Set([XRAY_BACKBONE_CONFIG_PATH]),
    });
    const systemd = phases.find((p) => p.id === "systemd")!.script;
    expect(systemd).toContain(XRAY_BACKBONE_EXIT_SYSTEMD_UNIT);
    expect(systemd).not.toContain("vpn-backbone.service");
    expect(systemd).not.toContain("systemctl restart 'vpn-fast.service'");
    expect(systemd).toContain("systemctl stop 'vpn-fast.service'");
  });

  test("buildRelayTeardownScript exit xray tiered stops exit backbone unit", () => {
    const script = buildRelayTeardownScript("exit", { xrayTieredBackbone: true });
    expect(script).toContain(XRAY_BACKBONE_EXIT_SYSTEMD_UNIT);
    expect(script).not.toContain("vpn-backbone.service");
    expect(script).not.toContain("vpn-fast.service");
  });
});
