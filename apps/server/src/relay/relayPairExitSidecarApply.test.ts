import { describe, expect, test } from "bun:test";
import {
  listenChecksForSidecarConfig,
  renderSequentialSidecarReloadScript,
  sidecarUnitRequiresHardRestart,
} from "./relayPairExitSidecarApply";
import { planExitSidecarRoutingReload } from "./relayRoutingExitApply";
import { entryRestartUnitsForChangedPaths, exitRestartUnitsForChangedPaths } from "./relayApplyPaths";
import { isExitSidecarMainConfigPath } from "./relayUnitRuntimeApply";
import { exitSidecarConfigPath } from "./relaySidecarAuth";
import { buildRestartUnitsShell } from "./relayApplyPaths";
import { buildAdoptExistingPairFixture } from "./adoptExistingPairFixture";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair } from "./portAllocator";
import { buildRelayRenderContext, sequentialSidecarReloadRuntimeScriptPath, sidecarReloadScriptPath } from "./relayRenderContext";
import { renderExitSidecarAuthFiles } from "./relaySidecarAuth";
import { filterChangedFiles } from "./relayApplyPaths";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { backboneLayout } from "./relayBackboneLayout";
import { generateRelayPairSecrets } from "./keys";
import { runSidecarReloadScriptContent } from "./relayRemoteMock";

describe("relayPairExitSidecarApply", () => {
  test("sequential reload driver is not part of desired-state sidecar reload script path", async () => {
    const db = new Database(":memory:");
    migrate(db);
    db.run(`INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce) VALUES ('e','1.2.3.4',22,'root',X'',X'')`);
    db.run(`INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce) VALUES ('x','5.6.7.8',22,'root',X'',X'')`);
    db.run(`INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json) VALUES (1,'p',1,2,'{}')`);
    const allocated = allocatePortsForPair(db, {
      pairId: 1,
      entryProfileId: 1,
      exitProfileId: 2,
      shareBackbone: false,
      yahooEnabled: true,
      yahooSlitokEnabled: true,
    });
    const config = withDefaultRelayConfig({
      shareBackbone: false,
      allocatedPorts: allocated,
      entryAddresses: { ipv4: "1.2.3.4" },
      exitAddresses: { ipv4: "5.6.7.8", tlsName: "exit.test" },
    });
    const ctx = buildRelayRenderContext({ pairId: 1, entryProfileId: 1, exitProfileId: 2, config });
    const secrets = await generateRelayPairSecrets();
    const files = renderExitSidecarAuthFiles({ config, secrets, subscribers: [], ctx });
    const reloadPath = sidecarReloadScriptPath(ctx);
    const runtimePath = sequentialSidecarReloadRuntimeScriptPath(ctx);
    expect(files[reloadPath]).toBeDefined();
    expect(files[runtimePath]).toBeUndefined();
    const seq = renderSequentialSidecarReloadScript([]);
    expect(filterChangedFiles(files, files)).toEqual({});
    expect(seq).not.toBe(files[reloadPath]);
    db.close();
  });

  test("renderSequentialSidecarReloadScript restarts one unit at a time and writes stamp", () => {
    const script = renderSequentialSidecarReloadScript([
      {
        unit: "test-hy2.service",
        configPath: "/opt/vpn-manager/test-hy2/config.yaml",
        configSha256: "abc",
        listen: { tcp: [], udp: [443] },
      },
      {
        unit: "test-tuic.service",
        configPath: "/opt/vpn-manager/test-tuic/config.json",
        configSha256: "def",
        listen: { tcp: [], udp: [15831] },
      },
    ]);
    const firstIdx = script.indexOf("test-hy2.service");
    const secondIdx = script.indexOf("test-tuic.service");
    expect(firstIdx).toBeGreaterThanOrEqual(0);
    expect(secondIdx).toBeGreaterThan(firstIdx);
    expect(script).toContain("applied-sha256");
    expect(script).toContain("ss -lunH");
    expect(script).not.toMatch(/systemctl restart[^\n]*\|\| true/);
    expect(script).toContain('echo "RESTARTED test-hy2.service"');
  });

  test("renderSequentialSidecarReloadScript hard-restarts sing-box vision units", () => {
    expect(sidecarUnitRequiresHardRestart("test-vless-vision-p2.service")).toBe(true);
    const script = renderSequentialSidecarReloadScript([
      {
        unit: "test-vless-vision-p2.service",
        configPath: "/opt/vpn-manager/sidecars/p2/vless-vision/config.json",
        configSha256: "abc",
      },
    ]);
    expect(script).toContain("systemctl restart 'test-vless-vision-p2.service'");
    expect(script).not.toContain("try-reload-or-restart 'test-vless-vision-p2.service'");
    expect(script).toContain('echo "RESTARTED test-vless-vision-p2.service"');
  });

  test("sequential reload script executes under bash and emits RESTARTED markers", () => {
    const script = renderSequentialSidecarReloadScript([
      {
        unit: "test-vless-vision-p2.service",
        configPath: "/opt/vpn-manager/sidecars/p2/vless-vision/config.json",
        configSha256: "abc",
      },
    ]);
    const r = runSidecarReloadScriptContent(script);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("RESTARTED test-vless-vision-p2.service");
  });

  test("renderSequentialSidecarReloadScript no-op when nothing to restart", () => {
    const script = renderSequentialSidecarReloadScript([]);
    expect(script).toContain("exit 0");
    expect(script).not.toContain("systemctl");
  });

  test("listenChecksForSidecarConfig parses hy2 udp port", () => {
    expect(
      listenChecksForSidecarConfig("/opt/vpn-manager/test-hy2/config.yaml", "listen: :49577\n"),
    ).toEqual({ tcp: [], udp: [49577] });
  });

  test("adding a subscriber restarts only sidecars whose config hash changed", () => {
    const hy2Path = "/opt/vpn-manager/test-hy2/config.yaml";
    const tuicPath = "/opt/vpn-manager/test-tuic/config.json";
    const hy2Sha = "a".repeat(64);
    const tuicSha = "b".repeat(64);
    const uploadFiles = [
      { remotePath: hy2Path, content: "listen: :1\n" },
      { remotePath: tuicPath, content: "{}" },
    ];
    const { reloadTargets } = planExitSidecarRoutingReload({
      uploadFiles,
      localDigestByPath: { [hy2Path]: hy2Sha, [tuicPath]: tuicSha },
      remoteConfigDigestByPath: { [hy2Path]: "stale", [tuicPath]: tuicSha },
      remoteAppliedStampByConfigPath: { [hy2Path]: hy2Sha, [tuicPath]: tuicSha },
      renderCtx: undefined,
      includeVision: false,
      includeExitXray: false,
    });
    expect(reloadTargets.map((t) => t.unit)).toEqual(["test-hy2.service"]);
  });

  test("plan skips restart when config and applied stamp match", () => {
    const hy2Path = "/opt/vpn-manager/test-hy2/config.yaml";
    const sha = "f".repeat(64);
    const { reloadTargets } = planExitSidecarRoutingReload({
      uploadFiles: [{ remotePath: hy2Path, content: "listen: :1\n" }],
      localDigestByPath: { [hy2Path]: sha },
      remoteConfigDigestByPath: { [hy2Path]: sha },
      remoteAppliedStampByConfigPath: { [hy2Path]: sha },
      renderCtx: undefined,
      includeVision: false,
      includeExitXray: false,
    });
    expect(reloadTargets).toHaveLength(0);
  });
});

describe("relay apply restart unit classification (Z3)", () => {
  function isolatedCtx() {
    const db = new Database(":memory:");
    migrate(db);
    db.run(`INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce) VALUES ('e','203.0.113.1',22,'root',X'',X'')`);
    db.run(`INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce) VALUES ('x','203.0.113.2',22,'root',X'',X'')`);
    const entryId = 1;
    const exitId = 2;
    db.run(`INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json) VALUES (1,'p',?,?, '{}')`, [
      entryId,
      exitId,
    ]);
    const allocated = allocatePortsForPair(db, {
      pairId: 1,
      entryProfileId: entryId,
      exitProfileId: exitId,
      shareBackbone: false,
      yahooEnabled: true,
      yahooSlitokEnabled: true,
    });
    const config = withDefaultRelayConfig({
      shareBackbone: false,
      allocatedPorts: allocated,
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "exit.example.test" },
    });
    const ctx = buildRelayRenderContext({
      pairId: 1,
      entryProfileId: entryId,
      exitProfileId: exitId,
      config,
    });
    db.close();
    return { ctx, config };
  }

  test("only main sidecar configs are excluded from phase restarts", async () => {
    const { ctx, config } = isolatedCtx();
    const secrets = await generateRelayPairSecrets();
    const hy2 = exitSidecarConfigPath(ctx, "hy2", "yaml");
    expect(isExitSidecarMainConfigPath(hy2, ctx)).toBe(true);
    const units = exitRestartUnitsForChangedPaths(new Set([hy2]), {
      xrayTieredBackbone: true,
      renderCtx: ctx,
      config,
      secrets,
    });
    expect(units).toEqual([]);
  });

  test("entry ladder json change restarts watchdog only, not backbone data plane", () => {
    const { ctx } = isolatedCtx();
    const layout = backboneLayout(ctx);
    const units = entryRestartUnitsForChangedPaths(new Set([layout.ladderPath]), ctx);
    expect(units).toEqual([layout.backboneWatchdogUnit]);
    expect(units).not.toContain(layout.backboneUnit);
  });

  test("systemd unit file change restarts that unit", () => {
    const { ctx } = isolatedCtx();
    const layout = backboneLayout(ctx);
    const unitFile = `/etc/systemd/system/${layout.backboneUnit}`;
    const entryUnits = entryRestartUnitsForChangedPaths(new Set([unitFile]), ctx);
    expect(entryUnits).toContain(layout.backboneUnit);
  });

  test("buildRestartUnitsShell waits for each unit before starting the next", () => {
    const script = buildRestartUnitsShell(["a.service", "b.service"], { daemonReload: false });
    const aRestart = script.indexOf("a.service");
    const bRestart = script.indexOf("b.service");
    expect(aRestart).toBeLessThan(bRestart);
    expect(script.match(/not active after restart/g)?.length).toBe(2);
  });
});

describe("legacy adopt pair paths", () => {
  test("nginx-only exit change does not schedule sidecar units in exit restart list", () => {
    const units = exitRestartUnitsForChangedPaths(
      new Set(["/etc/nginx/conf.d/vpn-relay-tier2.conf"]),
      { backboneActive: "v6" },
    );
    expect(units).toEqual([]);
  });
});