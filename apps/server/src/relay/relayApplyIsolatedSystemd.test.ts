import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair } from "./portAllocator";
import { generateRelayPairSecrets } from "./keys";
import { buildRelayRenderContext } from "./relayRenderContext";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { buildEntryRelayApplyPhases } from "./applyPhases";
import { backboneLayout } from "./relayBackboneLayout";
import { buildRelayRollbackScript } from "./relayRollback";
import { buildOrphanUnitCleanupShell, entryRestartUnitsForChangedPaths } from "./relayApplyPaths";

function isolatedFixture() {
  const db = new Database(":memory:");
  migrate(db);
  db.run(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
     VALUES ('e', '203.0.113.10', 22, 'root', X'', X'')`,
  );
  db.run(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
     VALUES ('x', '203.0.113.11', 22, 'root', X'', X'')`,
  );
  const entryId = db.query<{ id: number }, []>(`SELECT id FROM vpn_profiles WHERE label = 'e'`).get()!.id;
  const exitId = db.query<{ id: number }, []>(`SELECT id FROM vpn_profiles WHERE label = 'x'`).get()!.id;
  db.run(
    `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json)
     VALUES (3, 'iso', ?, ?, '{}')`,
    [entryId, exitId],
  );
  const allocated = allocatePortsForPair(db, {
    pairId: 3,
    entryProfileId: entryId,
    exitProfileId: exitId,
    shareBackbone: false,
    yahooEnabled: true,
    yahooSlitokEnabled: true,
  });
  const config = withDefaultRelayConfig({
    name: "iso",
    shareBackbone: false,
    entryAddresses: { ipv4: "203.0.113.10" },
    exitAddresses: { ipv4: "203.0.113.11", tlsName: "test.example" },
    allocatedPorts: allocated,
  });
  const ctx = buildRelayRenderContext({
    pairId: 3,
    entryProfileId: entryId,
    exitProfileId: exitId,
    config,
  });
  return { config, ctx, entryId, exitId };
}

describe("isolated relay apply systemd + rollback", () => {
  test("watchdog.py change targets isolated watchdog unit and isolated ladder preflight", async () => {
    const { config, ctx } = isolatedFixture();
    const secrets = await generateRelayPairSecrets();
    const layout = backboneLayout(ctx);
    const entryFiles = renderEntryRelayFiles(config, secrets, undefined, undefined, ctx, {
      pairId: 3,
      entryProfileId: ctx.entryProfileId,
      exitProfileId: ctx.exitProfileId,
    }).files;
    const changed = new Set(Object.keys(entryFiles));
    const units = entryRestartUnitsForChangedPaths(changed, ctx);
    expect(units).toContain(layout.backboneWatchdogUnit);
    expect(units).not.toContain("vpn-backbone-watchdog.service");

    const phases = buildEntryRelayApplyPhases({
      backupStamp: "t",
      backupPaths: Object.keys(entryFiles),
      renderCtx: ctx,
      xrayTieredBackbone: true,
      changedPaths: changed,
    });
    const systemd = phases.find((p) => p.id === "systemd")!.script;
    expect(systemd).toContain(layout.backboneWatchdogUnit);
    expect(systemd).toContain(layout.ladderPath);
    expect(systemd).not.toContain("/etc/vpn-relay/backbone-ladder.json");
  });

  test("failed apply rollback stops isolated units before removing unit files", async () => {
    const { config, ctx } = isolatedFixture();
    const secrets = await generateRelayPairSecrets();
    const layout = backboneLayout(ctx);
    const entryFiles = renderEntryRelayFiles(config, secrets, undefined, undefined, ctx, {
      pairId: 3,
      entryProfileId: ctx.entryProfileId,
      exitProfileId: ctx.exitProfileId,
    }).files;
    const watchdogUnit = layout.backboneWatchdogUnit;
    const unitPath = `/etc/systemd/system/${watchdogUnit}`;
    const created = [unitPath];
    const rollback = buildRelayRollbackScript("t1", "entry", config, secrets, {
      xrayTieredBackbone: true,
      renderCtx: ctx,
      createdPaths: created,
      changedPaths: new Set([unitPath, layout.ladderPath]),
    });
    expect(rollback).toContain(`systemctl stop "$u"`);
    expect(rollback).toContain(watchdogUnit);
    expect(rollback).toContain("stop_disable_created_unit");
    expect(rollback).not.toContain("vpn-backbone-watchdog.service");

  });

  test("orphan unit cleanup shell targets not-found load with active unit", () => {
    const { ctx } = isolatedFixture();
    const layout = backboneLayout(ctx);
    const cleanup = buildOrphanUnitCleanupShell([layout.backboneWatchdogUnit], { geoRefreshEntryTimer: true });
    expect(cleanup).toContain('LoadState');
    expect(cleanup).toContain("not-found");
    expect(cleanup).toContain(layout.backboneWatchdogUnit);
    expect(cleanup).toContain("vpn-geo-refresh-entry.timer");
  });

  test("entry subs sync script uses allocated tunnel port and pair promote path", async () => {
    const { config, ctx } = isolatedFixture();
    const secrets = await generateRelayPairSecrets();
    const entryFiles = renderEntryRelayFiles(config, secrets, undefined, undefined, ctx, {
      pairId: 3,
      entryProfileId: ctx.entryProfileId,
      exitProfileId: ctx.exitProfileId,
    }).files;
    const syncKey = Object.keys(entryFiles).find((p) => p.includes("vpn-subs-sync-p3"))!;
    const syncScript = entryFiles[syncKey]!;
    expect(syncScript).not.toContain(":8445/");
    expect(syncScript).toContain(config.allocatedPorts!.entry.subs!.port.toString());
    expect(syncScript).toContain("/usr/local/bin/vpn-subs-promote-p3");
  });
});