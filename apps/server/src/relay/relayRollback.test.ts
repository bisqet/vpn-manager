import { describe, expect, test } from "bun:test";
import { MGMT_PORTAL_SERVICE_NAME } from "../vpn/mgmtTunnelConfig";
import { buildAdoptExistingPairFixture } from "./adoptExistingPairFixture";
import { EXIT_DEPLOY_ACTIVE_PATHS, buildRestartUnitsShell } from "./relayApplyPaths";
import { XRAY_BACKBONE_EXIT_SYSTEMD_UNIT } from "./xrayTieredBackbone/constants";
import { buildRelayRollbackScript } from "./relayRollback";

describe("relay rollback scripts", () => {
  test("exit rollback restores deploy_configs targets and runs nginx -t on entry", () => {
    const { config, secrets } = buildAdoptExistingPairFixture();
    const exitScript = buildRelayRollbackScript("stamp-1", "exit", config, secrets, {
      createdPaths: ["/root/vpn-subs/new-file.txt"],
    });
    for (const p of EXIT_DEPLOY_ACTIVE_PATHS) {
      expect(exitScript).toContain(p);
    }
    expect(exitScript).toContain("unit-enablement.txt");
    const entryScript = buildRelayRollbackScript("stamp-1", "entry", config, secrets, {
      changedPaths: new Set(["/etc/nginx/conf.d/vpn-subs.conf"]),
    });
    expect(entryScript).toContain("nginx -t");
    expect(entryScript).toContain("__pycache__");
    expect(exitScript).toContain('status path');
    expect(exitScript).toContain("absent");
    expect(exitScript).toContain('systemctl mask');
  });

  test("rollback restart skips systemd units that are not installed", () => {
    const shell = buildRestartUnitsShell(["vpn-backbone.service"], { skipMissingUnits: true });
    expect(shell).toContain("list-unit-files 'vpn-backbone.service'");
    expect(shell).not.toMatch(/^systemctl restart 'vpn-backbone\.service'$/m);
  });

  test("tiered entry rollback daemon-reloads and restarts backbone stack units", () => {
    const { config, secrets } = buildAdoptExistingPairFixture();
    const script = buildRelayRollbackScript("stamp-tiered", "entry", config, secrets, {
      xrayTieredBackbone: true,
      changedPaths: new Set(["/etc/nginx/conf.d/vpn-subs.conf"]),
    });
    expect(script).toContain("systemctl daemon-reload");
    expect(script).toContain("vpn-backbone.service");
    expect(script).toContain("vpn-backbone-watchdog.service");
    expect(script).toContain(MGMT_PORTAL_SERVICE_NAME);
  });

  test("tiered exit rollback restarts xray exit backbone unit", () => {
    const { config, secrets } = buildAdoptExistingPairFixture();
    const script = buildRelayRollbackScript("stamp-tiered-exit", "exit", config, secrets, {
      xrayTieredBackbone: true,
      changedPaths: new Set(),
    });
    expect(script).toContain("systemctl daemon-reload");
    expect(script).toContain(XRAY_BACKBONE_EXIT_SYSTEMD_UNIT);
  });
});