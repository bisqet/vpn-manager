import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  DEFAULT_TEST_MASTER_KEY,
  prepareProtectedDb,
  seedRelaySubscriber,
} from "../testHelpers/protectedSeed";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import {
  commitConversion,
  rollbackConversion,
  type ConversionRow,
} from "./legacyConversion/service";
import { legacyTieredDefaultBusyKeys } from "./legacyConversion/busyPorts";
import { planPortsForPair } from "./portAllocator";
import { assertScopedCleanupUnitsSafe, LEGACY_CONVERSION_EXIT_UNITS } from "./legacyConversion/scopedCleanup";
import { buildExitRelayApplyPhases } from "./applyPhases";
import { buildRelayRenderContext } from "./relayRenderContext";
import { renderXrayTieredExitFiles } from "./xrayTieredBackbone/renderBundle";
import { pairStaysLegacyOnApply } from "./isolatedRelay";
import { HY2_PORT, XHTTP_REALITY_PORT } from "./relayProfilePorts";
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
    const secrets = await generateRelayPairSecrets();
    const enc = await encryptRelaySecrets(masterKey, secrets);
    db.run(`UPDATE relay_pairs SET secrets_ciphertext = ?, secrets_nonce = ? WHERE id = 1`, [
      enc.ciphertext,
      enc.nonce,
    ]);
    const next = await commitConversion({ db, masterKey, row });
    expect(next.legacyConversion?.state).toBe("staged");
    expect(next.allocatedPorts?.entry.hy2?.port).not.toBe(HY2_PORT);
    expect(pairStaysLegacyOnApply(withDefaultRelayConfig({ name: "other" }), "2020-01-01")).toBe(true);
    const rowAfter = db
      .query<ConversionRow, [number]>(
        `SELECT id, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, last_apply_at FROM relay_pairs WHERE id = 1`,
      )
      .get(1)!;
    await rollbackConversion({ db, masterKey, row: rowAfter });
    const restored = JSON.parse(
      db.query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = 1").get(1)!
        .config_json,
    );
    expect(restored.allocatedPorts).toBeUndefined();
  });

  test("converted pair exit apply plan has no nginx paths (option b)", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    const secrets = await generateRelayPairSecrets();
    const enc = await encryptRelaySecrets(masterKey, secrets);
    db.run(`UPDATE relay_pairs SET secrets_ciphertext = ?, secrets_nonce = ? WHERE id = 1`, [
      enc.ciphertext,
      enc.nonce,
    ]);
    await commitConversion({ db, masterKey, row });
    const cfg = JSON.parse(
      db.query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = 1").get(1)!
        .config_json,
    );
    const renderCtx = buildRelayRenderContext({
      pairId: 1,
      entryProfileId: row.entry_profile_id,
      exitProfileId: row.exit_profile_id,
      config: cfg,
    });
    const exitFiles = renderXrayTieredExitFiles(cfg, secrets, renderCtx, { effectiveBackboneMode: "censored" });
    expect(Object.keys(exitFiles).some((p) => p.includes("nginx"))).toBe(false);
    const phases = buildExitRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [],
      config: cfg,
      renderCtx,
      conversionParallelStage: true,
      xrayTieredBackbone: true,
      changedPaths: new Set(Object.keys(exitFiles)),
      desiredPaths: new Set(Object.keys(exitFiles)),
    });
    expect(phases.some((p) => p.id === "nginx_validate_reload")).toBe(false);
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