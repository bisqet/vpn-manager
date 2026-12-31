import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  DEFAULT_TEST_MASTER_KEY,
  prepareProtectedDb,
  seedRelaySubscriber,
} from "../testHelpers/protectedSeed";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import {
  buildConversionDryRun,
  commitConversion,
  rollbackConversion,
  stageConversionApply,
  switchConversionSubscription,
  type ConversionRow,
} from "./legacyConversion/service";
import { mergeConfigAfterStageApply as mergeAfterStage } from "./legacyConversion/conversionConfig";
import { legacyTieredDefaultBusyKeys } from "./legacyConversion/busyPorts";
import { planPortsForPair } from "./portAllocator";
import { assertScopedCleanupUnitsSafe, LEGACY_CONVERSION_EXIT_UNITS } from "./legacyConversion/scopedCleanup";
import { buildExitRelayApplyPhases } from "./applyPhases";
import { buildRelayRenderContext } from "./relayRenderContext";
import { renderXrayTieredExitFiles } from "./xrayTieredBackbone/renderBundle";
import { pairStaysLegacyOnApply } from "./isolatedRelay";
import { HY2_PORT, HY2B_PORT, TUIC_PORT, VISION_PORT, XHTTP_REALITY_PORT } from "./relayProfilePorts";
import { buildRelayRollbackScript } from "./relayRollback";
import { needsSidecarCertPin, renderSidecarCertPinScript } from "./sidecarCertPin";
import { renderIsolatedBackboneTlsProvisionScript } from "./xrayTieredBackbone/isolatedBackboneTls";
import { resolveTier2TlsPlan } from "./xrayTieredBackbone/tier2Domain";
import { resolvePairEffectiveBackboneMode } from "./resolvePairBackboneMode";
import { usesXrayTieredBackbone } from "./xrayTieredBackbone/transport";
import { renderReenableLegacyUnitsShell, renderStopIsolatedConversionStackShell } from "./legacyConversion/scopedCleanup";
import { backboneNamespace, pairNamespace } from "./isolation";
import {
  TIER2_XHTTP_INTERNAL_PORT,
  TIER2_XHTTP_TLS_PORT,
} from "./xrayTieredBackbone/constants";
import {
  conversionStageScriptsTouchNginx,
  persistLegacyTier2PortPinsInDb,
} from "./legacyConversion/tier2Reuse";
import { buildRelaySubscriberArtifacts } from "./relayExitSubscriptionBuild";
import { enrichRelaySubscriberArtifacts } from "./relaySubscriberRealityEnrich";
import { loadChainRoutingForRelayPair } from "./chainRoutingCompile";
import { relayPairConfigSchema } from "./types";
import { writeRelayPairConfigOnly } from "./cdnFallback/routePersist";

function legacyPairFixture(): {
  db: Database;
  row: ConversionRow;
  masterKey: Uint8Array;
} {
  const db = new Database(":memory:");
  prepareProtectedDb(db);
  db.run(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, panel_hostname)
     VALUES ('entry-e2e', '203.0.113.10', 22, 'root', X'', X'', '203.0.113.10')`,
  );
  db.run(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, panel_hostname)
     VALUES ('exit-e2e', '203.0.113.11', 22, 'root', X'', X'', '203.0.113.11')`,
  );
  const entryId = db.query<{ id: number }, []>("SELECT id FROM vpn_profiles WHERE label = 'entry-e2e'").get()!
    .id;
  const exitId = db.query<{ id: number }, []>("SELECT id FROM vpn_profiles WHERE label = 'exit-e2e'").get()!.id;
  const config = withDefaultRelayConfig({
    name: "legacy-conv",
    entryAddresses: { ipv4: "203.0.113.10" },
    exitAddresses: { ipv4: "203.0.113.11", tlsName: "exit.example.test" },
    cdnFallback: {
      enabled: false,
    },
  });
  db.run(
    `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, last_apply_at)
     VALUES (1, 'legacy-conv', ?, ?, ?, '2020-01-01T00:00:00Z')`,
    [entryId, exitId, JSON.stringify(config)],
  );
  const masterKey = DEFAULT_TEST_MASTER_KEY;
  return {
    db,
    row: db
      .query<ConversionRow, [number]>(
        `SELECT id, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, last_apply_at
         FROM relay_pairs WHERE id = 1`,
      )
      .get(1)!,
    masterKey,
  };
}

async function seedProfileSsh(db: Database, masterKey: Uint8Array) {
  const sshEnc = await encryptVpnPassword(masterKey, "pw");
  db.run(
    `UPDATE vpn_profiles SET ssh_password_ciphertext = ?, ssh_password_nonce = ? WHERE label IN ('entry-e2e', 'exit-e2e')`,
    [sshEnc.ciphertext, sshEnc.nonce],
  );
}

async function seedSecrets(db: Database, masterKey: Uint8Array) {
  const secrets = await generateRelayPairSecrets();
  const enc = await encryptRelaySecrets(masterKey, secrets);
  db.run(`UPDATE relay_pairs SET secrets_ciphertext = ?, secrets_nonce = ? WHERE id = 1`, [
    enc.ciphertext,
    enc.nonce,
  ]);
  return secrets;
}

function unifiedSubscriptionFingerprint(
  db: Database,
  row: ConversionRow,
  config: ReturnType<typeof relayPairConfigSchema.parse>,
  secrets: Awaited<ReturnType<typeof generateRelayPairSecrets>>,
): string {
  const entryRouting = loadChainRoutingForRelayPair(db, row.id).entry;
  const subs = db
    .query<{ id: number; display_name: string; token: string }, [number]>(
      `SELECT id, display_name, token FROM relay_subscribers WHERE relay_pair_id = ? ORDER BY id`,
    )
    .all(row.id);
  const parts: string[] = [];
  for (const sub of subs) {
    const built = enrichRelaySubscriberArtifacts(
      config,
      secrets,
      { displayName: sub.display_name, token: sub.token },
      buildRelaySubscriberArtifacts(config, secrets, {
        displayName: sub.display_name,
        token: sub.token,
        entryRouting,
      }),
    );
    parts.push(JSON.stringify(built.bundle));
  }
  return parts.join("\n---\n");
}

function reloadRow(db: Database): ConversionRow {
  return db
    .query<ConversionRow, [number]>(
      `SELECT id, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, last_apply_at FROM relay_pairs WHERE id = 1`,
    )
    .get(1)!;
}

describe("legacy conversion", () => {
  test("dry-run planner writes nothing to DB and avoids legacy listener ports", () => {
    const { db, row } = legacyPairFixture();
    const allocBefore = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM host_port_allocations WHERE relay_pair_id = 1")
      .get()!.n;
    const busy = {
      entry: legacyTieredDefaultBusyKeys("entry"),
      exit: legacyTieredDefaultBusyKeys("exit"),
    };
    const plan = planPortsForPair(db, {
      pairId: row.id,
      entryProfileId: row.entry_profile_id,
      exitProfileId: row.exit_profile_id,
      shareBackbone: true,
      externallyBusy: busy,
      cdnFallbackEnabled: false,
    });
    const allocAfter = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM host_port_allocations WHERE relay_pair_id = 1")
      .get()!.n;
    expect(allocAfter).toBe(allocBefore);
    expect(plan.entry.hy2?.port).not.toBe(HY2_PORT);
    expect(busy.entry.has(`udp:${HY2_PORT}`)).toBe(true);
  });

  test("commit persists allocation without colliding on legacy port 25443", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    await seedSecrets(db, masterKey);
    const next = await commitConversion({ db, masterKey, row });
    expect(next.legacyConversion?.state).toBe("committed");
    expect(next.allocatedPorts).toBeUndefined();
    expect(next.legacyConversion?.pendingAllocatedPorts?.entry.hy2?.port).not.toBe(HY2_PORT);
    expect(pairStaysLegacyOnApply(withDefaultRelayConfig({ name: "other" }), "2020-01-01")).toBe(true);
    const rowAfter = reloadRow(db);
    await rollbackConversion({ db, masterKey, row: rowAfter });
    const restored = JSON.parse(
      db.query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = 1").get(1)!
        .config_json,
    );
    expect(restored.allocatedPorts).toBeUndefined();
    expect(restored.legacyConversion).toBeUndefined();
  });

  test("unified subscription is unchanged after commit and after stage metadata merge", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    const secrets = await seedSecrets(db, masterKey);
    seedRelaySubscriber(db, { relayPairId: 1, displayName: "alice", token: "tok-a" });
    const baselineConfig = relayPairConfigSchema.parse(JSON.parse(row.config_json));
    const before = unifiedSubscriptionFingerprint(db, row, baselineConfig, secrets);
    await commitConversion({ db, masterKey, row });
    const afterCommit = reloadRow(db);
    const committedCfg = relayPairConfigSchema.parse(JSON.parse(afterCommit.config_json));
    const afterCommitSub = unifiedSubscriptionFingerprint(db, afterCommit, committedCfg, secrets);
    expect(afterCommitSub).toBe(before);

    const withApplySideEffects = {
      ...committedCfg,
      backboneTls: {
        domain: "exit.example.test",
        available: true,
        checkedAt: new Date().toISOString(),
      },
      sidecarCertSha256: "a".repeat(64),
    };
    await writeRelayPairConfigOnly(db, 1, withApplySideEffects);
    const staged = mergeAfterStage(
      relayPairConfigSchema.parse(
        JSON.parse(
          db.query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = 1").get(1)!
            .config_json,
        ),
      ),
      { stagedAt: new Date().toISOString(), stageBackupStamp: "stamp-1" },
    );
    await writeRelayPairConfigOnly(db, 1, staged);
    const afterStageSub = unifiedSubscriptionFingerprint(db, reloadRow(db), staged, secrets);
    expect(afterStageSub).toBe(before);
  });

  test("tier2 port pins are stored in host_port_allocations on commit", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    await seedSecrets(db, masterKey);
    await commitConversion({ db, masterKey, row });
    const pins = db
      .query<{ purpose: string; port: number }, []>(
        `SELECT purpose, port FROM host_port_allocations WHERE purpose LIKE 'bb_tier2%' ORDER BY purpose`,
      )
      .all();
    expect(pins.find((p) => p.purpose === "bb_tier2_xhttp_tls")?.port).toBe(TIER2_XHTTP_TLS_PORT);
    expect(pins.find((p) => p.purpose === "bb_tier2_xhttp_internal")?.port).toBe(TIER2_XHTTP_INTERNAL_PORT);
  });

  test("merge after stage keeps backboneTls from apply and does not drop pending pins", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    await seedSecrets(db, masterKey);
    await commitConversion({ db, masterKey, row });
    const committed = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    const simulatedApplyRow = {
      ...committed,
      backboneTls: {
        domain: "exit.example.test",
        available: true,
        checkedAt: "2026-01-01T00:00:00.000Z",
      },
      sidecarCertSha256: "b".repeat(64),
      allocatedPorts: committed.legacyConversion?.pendingAllocatedPorts,
    };
    const merged = mergeAfterStage(simulatedApplyRow, {
      stagedAt: "2026-01-02T00:00:00.000Z",
      stageBackupStamp: "backup-1",
    });
    expect(merged.backboneTls?.available).toBe(true);
    expect(merged.sidecarCertSha256).toBe("b".repeat(64));
    expect(merged.allocatedPorts).toBeUndefined();
    expect(merged.legacyConversion?.state).toBe("staged");
    expect(merged.legacyConversion?.pendingAllocatedPorts?.entry.bb_tier2_xhttp_tls?.port).toBe(
      TIER2_XHTTP_TLS_PORT,
    );
    persistLegacyTier2PortPinsInDb(db, 1, row.entry_profile_id, row.exit_profile_id);
    const tier2 = db
      .query<{ port: number }, []>(
        `SELECT port FROM host_port_allocations WHERE purpose = 'bb_tier2_xhttp_tls' LIMIT 1`,
      )
      .get();
    expect(tier2?.port).toBe(TIER2_XHTTP_TLS_PORT);
  });

  test("dry-run subscription preview uses planned ports and leaves DB unchanged", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    const secrets = await seedSecrets(db, masterKey);
    const freshRow = reloadRow(db);
    seedRelaySubscriber(db, { relayPairId: 1, displayName: "dry-alice", token: "tok-dry" });
    const allocBefore = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM host_port_allocations WHERE relay_pair_id = 1")
      .get()!.n;
    const baseline = relayPairConfigSchema.parse(JSON.parse(freshRow.config_json));
    const beforeLinks = unifiedSubscriptionFingerprint(db, freshRow, baseline, secrets);
    const preview = await buildConversionDryRun({ db, masterKey, row: freshRow });
    const allocAfter = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM host_port_allocations WHERE relay_pair_id = 1")
      .get()!.n;
    expect(allocAfter).toBe(allocBefore);
    expect(preview.unitsToStart.entry.length).toBeGreaterThan(0);
    expect(preview.unitsToStart.exit.length).toBeGreaterThan(0);
    const plannedHy2 = preview.allocatedPorts.entry.hy2?.port;
    expect(plannedHy2).toBeDefined();
    expect(plannedHy2).not.toBe(HY2_PORT);
    const legacyPorts = [HY2_PORT, HY2B_PORT, TUIC_PORT, VISION_PORT];
    const panelSubPort = baseline.reserved?.subscriptionHttpsPort ?? 8443;
    const allPreviewLinks = preview.subscriptionLinks.flatMap((s) => s.links);
    expect(allPreviewLinks.length).toBeGreaterThan(0);
    for (const link of allPreviewLinks) {
      for (const lp of legacyPorts) {
        expect(link).not.toContain(`:${lp}`);
      }
      expect(link).not.toMatch(new RegExp(`:${panelSubPort}([/?#]|$)`));
    }
    expect(allPreviewLinks.some((l) => l.includes(`:${plannedHy2}`))).toBe(true);
    expect(beforeLinks).not.toBe(
      JSON.stringify(preview.subscriptionLinks.map((s) => s.links)),
    );
  });

  test("converted pair exit stage scripts include TLS pin and rollback but touch no nginx", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    const secrets = await seedSecrets(db, masterKey);
    const dryBeforeCommit = await buildConversionDryRun({ db, masterKey, row: reloadRow(db) });
    expect(dryBeforeCommit.exitNginxWouldChange).toBe(false);
    await commitConversion({ db, masterKey, row });
    const cfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    const renderCfg = {
      ...cfg,
      shareBackbone: true,
      allocatedPorts: cfg.legacyConversion!.pendingAllocatedPorts!,
    };
    const renderCtx = buildRelayRenderContext({
      pairId: 1,
      entryProfileId: row.entry_profile_id,
      exitProfileId: row.exit_profile_id,
      config: renderCfg,
    });
    const exitFiles = renderXrayTieredExitFiles(renderCfg, secrets, renderCtx, { effectiveBackboneMode: "censored" });
    expect(Object.keys(exitFiles).some((p) => p.includes("nginx"))).toBe(false);
    const exitChanged = new Set(Object.keys(exitFiles));
    const phases = buildExitRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [],
      config: renderCfg,
      renderCtx,
      conversionParallelStage: true,
      xrayTieredBackbone: true,
      changedPaths: exitChanged,
      desiredPaths: exitChanged,
    });
    const scripts = phases.map((p) => p.script);
    const tier2Plan = resolveTier2TlsPlan(renderCfg, renderCtx);
    if (tier2Plan) {
      scripts.push(
        renderIsolatedBackboneTlsProvisionScript(tier2Plan, renderCfg, renderCtx, {
          effectiveBackboneMode: resolvePairEffectiveBackboneMode(
            db,
            row.entry_profile_id,
            row.exit_profile_id,
            renderCfg,
          ),
        }),
      );
    }
    if (needsSidecarCertPin(renderCfg)) {
      scripts.push(renderSidecarCertPinScript(renderCfg, renderCtx, secrets));
    }
    scripts.push(
      buildRelayRollbackScript("t", "exit", renderCfg, secrets, {
        changedPaths: exitChanged,
        xrayTieredBackbone: usesXrayTieredBackbone(renderCfg),
        renderCtx,
        conversionParallelStage: true,
      }),
    );
    expect(phases.some((p) => p.id === "nginx_validate_reload")).toBe(false);
    expect(conversionStageScriptsTouchNginx(scripts)).toBe(false);
  });

  test("illegal conversion transitions are rejected", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    await seedSecrets(db, masterKey);
    const fakeSsh = async () => ({ code: 0, stdout: "", stderr: "" });
    await expect(
      stageConversionApply({ db, masterKey, row, sshExec: fakeSsh as never }),
    ).rejects.toThrow(/stage apply not allowed/);
    await commitConversion({ db, masterKey, row });
    await expect(switchConversionSubscription({ db, masterKey, row: reloadRow(db) })).rejects.toThrow(
      /subscription switch not allowed/,
    );
  });

  test("rollback from committed releases DB allocation without SSH", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    await seedSecrets(db, masterKey);
    await commitConversion({ db, masterKey, row });
    expect(
      db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM host_port_allocations WHERE relay_pair_id = 1").get(1)!
        .n,
    ).toBeGreaterThan(0);
    await rollbackConversion({ db, masterKey, row: reloadRow(db) });
    expect(
      db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM host_port_allocations WHERE relay_pair_id = 1").get(1)!
        .n,
    ).toBe(0);
  });

  test("rollback from staged runs isolated stop scripts on both hosts", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    await seedSecrets(db, masterKey);
    await seedProfileSsh(db, masterKey);
    await commitConversion({ db, masterKey, row: reloadRow(db) });
    const staged = mergeAfterStage(relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json)), {
      stagedAt: new Date().toISOString(),
      stageBackupStamp: "s1",
    });
    await writeRelayPairConfigOnly(db, 1, staged);
    const scripts: string[] = [];
    const sshExec = async (args: { remoteScript: string }) => {
      scripts.push(args.remoteScript);
      return { code: 0, stdout: "", stderr: "" };
    };
    const bbNs = backboneNamespace({
      pairId: 1,
      entryProfileId: row.entry_profile_id,
      exitProfileId: row.exit_profile_id,
      shareBackbone: true,
    });
    const pairNs = pairNamespace(1);
    const expectedStop = renderStopIsolatedConversionStackShell(bbNs, pairNs);
    await rollbackConversion({ db, masterKey, row: reloadRow(db), sshExec: sshExec as never });
    expect(scripts.length).toBe(2);
    expect(scripts[0]).toBe(expectedStop);
    expect(scripts[1]).toBe(expectedStop);
    const restored = relayPairConfigSchema.parse(
      JSON.parse(
        db.query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = 1").get(1)!
          .config_json,
      ),
    );
    expect(restored.legacyConversion).toBeUndefined();
  });

  test("rollback from done re-enables legacy units and restores subscription", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    const secrets = await seedSecrets(db, masterKey);
    await seedProfileSsh(db, masterKey);
    const freshRow = reloadRow(db);
    seedRelaySubscriber(db, { relayPairId: 1, displayName: "done-bob", token: "tok-done" });
    const baselineCfg = relayPairConfigSchema.parse(JSON.parse(freshRow.config_json));
    const baselineSub = unifiedSubscriptionFingerprint(db, freshRow, baselineCfg, secrets);
    await commitConversion({ db, masterKey, row: reloadRow(db) });
    let cfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    cfg = {
      ...cfg,
      allocatedPorts: cfg.legacyConversion!.pendingAllocatedPorts,
      legacyConversion: {
        ...cfg.legacyConversion!,
        state: "done",
        switchedAt: new Date().toISOString(),
        cleanedAt: new Date().toISOString(),
      },
    };
    await writeRelayPairConfigOnly(db, 1, cfg);
    const scripts: string[] = [];
    const sshExec = async (args: { remoteScript: string }) => {
      scripts.push(args.remoteScript);
      return { code: 0, stdout: "", stderr: "" };
    };
    await rollbackConversion({ db, masterKey, row: reloadRow(db), sshExec: sshExec as never });
    const joined = scripts.join("\n");
    expect(joined).toContain("systemctl enable");
    expect(joined).toContain("vpn-backbone.service");
    expect(joined).toContain("systemctl stop");
    const afterCfg = relayPairConfigSchema.parse(
      JSON.parse(
        db.query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = 1").get(1)!
          .config_json,
      ),
    );
    expect(afterCfg.legacyConversion).toBeUndefined();
    expect(afterCfg.allocatedPorts).toBeUndefined();
    expect(unifiedSubscriptionFingerprint(db, reloadRow(db), afterCfg, secrets)).toBe(baselineSub);
  });

  test("rollback from switched restores subscriber link snapshots", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    const secrets = await seedSecrets(db, masterKey);
    seedRelaySubscriber(db, { relayPairId: 1, displayName: "bob", token: "tok-b" });
    await commitConversion({ db, masterKey, row });
    let cfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    cfg = mergeAfterStage(cfg, { stagedAt: new Date().toISOString(), stageBackupStamp: "s1" });
    cfg = {
      ...cfg,
      allocatedPorts: cfg.legacyConversion!.pendingAllocatedPorts,
      legacyConversion: { ...cfg.legacyConversion!, state: "staged" as const },
    };
    await writeRelayPairConfigOnly(db, 1, cfg);
    const stagedRow = reloadRow(db);
    await switchConversionSubscription({ db, masterKey, row: stagedRow });
    await rollbackConversion({ db, masterKey, row: reloadRow(db) });
    const baseline = unifiedSubscriptionFingerprint(db, row, relayPairConfigSchema.parse(JSON.parse(row.config_json)), secrets);
    const afterRollback = unifiedSubscriptionFingerprint(
      db,
      reloadRow(db),
      relayPairConfigSchema.parse(
        JSON.parse(
          db.query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = 1").get(1)!
            .config_json,
        ),
      ),
      secrets,
    );
    expect(afterRollback).toBe(baseline);
  });

  test("scoped cleanup unit list excludes production CDN and nginx", () => {
    assertScopedCleanupUnitsSafe(LEGACY_CONVERSION_EXIT_UNITS);
    for (const u of LEGACY_CONVERSION_EXIT_UNITS) {
      expect(u).not.toMatch(/xray-cdn/);
      expect(u).not.toMatch(/nginx/);
      expect(u).not.toMatch(/cdn-/);
    }
  });
});