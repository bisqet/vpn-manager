import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair } from "./portAllocator";
import { generateRelayPairSecrets } from "./keys";
import { buildRelayRenderContext } from "./relayRenderContext";
import { exitSidecarConfigPath, exitSidecarDir } from "./relaySidecarAuth";
import {
  computeUnitRuntimeFingerprint,
  exitSidecarSystemdUnit,
  managedExitSidecarSlots,
  planExitSidecarUnitReloads,
  runtimeInputPathsForExitSidecarUnit,
  systemdUnitFromUnitFilePath,
  unitRuntimeStampPath,
} from "./relayUnitRuntimeApply";
import {
  entryRestartUnitsForChangedPaths,
  exitRestartUnitsForChangedPaths,
} from "./relayApplyPaths";
import { buildRelayRollbackScript } from "./relayRollback";
import { buildAdoptExistingPairFixture } from "./adoptExistingPairFixture";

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

describe("relayUnitRuntimeApply", () => {
  test("systemdUnitFromUnitFilePath maps unit, timer, and drop-ins", () => {
    expect(systemdUnitFromUnitFilePath("/etc/systemd/system/vpn-relay.service")).toBe("vpn-relay.service");
    expect(systemdUnitFromUnitFilePath("/etc/systemd/system/vpn-subs-sync.timer")).toBe("vpn-subs-sync.timer");
    expect(systemdUnitFromUnitFilePath("/etc/systemd/system/test-hy2.service.d/override.conf")).toBe(
      "test-hy2.service",
    );
  });

  test("entry unit file change schedules that unit for restart", () => {
    const units = entryRestartUnitsForChangedPaths(
      new Set(["/etc/systemd/system/vpn-backbone.service"]),
    );
    expect(units).toContain("vpn-backbone.service");
  });

  test("cert path change schedules tuic reload via pair apply fingerprint", async () => {
    const { ctx, config } = isolatedCtx();
    const secrets = await generateRelayPairSecrets();
    const cert = `${exitSidecarDir(ctx, "tuic")}/tuic.crt`;
    const units = exitRestartUnitsForChangedPaths(new Set([cert]), {
      renderCtx: ctx,
      config,
      secrets,
      xrayTieredBackbone: true,
    });
    expect(units).toEqual([]);
    const unit = ctx.exit.systemd.sidecarTuic;
    const material: Record<string, string> = {
      [exitSidecarConfigPath(ctx, "tuic", "json")]: "{}",
      [`/etc/systemd/system/${unit}`]: "[Service]\n",
      [cert]: "cert-bytes",
    };
    const plans = planExitSidecarUnitReloads({
      renderCtx: ctx,
      config,
      secrets,
      material,
      remoteStampByPath: {},
      changedPaths: new Set([cert]),
    });
    expect(plans.map((p) => p.unit)).toContain(unit);
  });

  test("Caddyfile change is handled in pair sidecar reload (not exit systemd phase)", () => {
    const { ctx, config } = isolatedCtx();
    const caddy = `${exitSidecarDir(ctx, "selfsteal")}/Caddyfile`;
    const units = exitRestartUnitsForChangedPaths(new Set([caddy]), {
      renderCtx: ctx,
      config,
      xrayTieredBackbone: true,
    });
    expect(units).toEqual([]);
  });

  test("main sidecar config paths are deferred to stamp reload phase", async () => {
    const { ctx, config } = isolatedCtx();
    const secrets = await generateRelayPairSecrets();
    const hy2Cfg = exitSidecarConfigPath(ctx, "hy2", "yaml");
    const units = exitRestartUnitsForChangedPaths(new Set([hy2Cfg]), {
      renderCtx: ctx,
      config,
      secrets,
      xrayTieredBackbone: true,
    });
    expect(units).toEqual([]);
  });

  test("planExitSidecarUnitReloads reloads selfsteal when Caddyfile changes", async () => {
    const { ctx, config } = isolatedCtx();
    const secrets = await generateRelayPairSecrets();
    const caddy = `${exitSidecarDir(ctx, "selfsteal")}/Caddyfile`;
    const unit = ctx.exit.systemd.sidecarSelfsteal;
    const material: Record<string, string> = {
      [caddy]: "{\n}\n",
      [`/etc/systemd/system/${unit}`]: "[Service]\n",
    };
    const plans = planExitSidecarUnitReloads({
      renderCtx: ctx,
      config,
      secrets,
      material,
      remoteStampByPath: {},
      changedPaths: new Set([caddy]),
    });
    expect(plans.map((p) => p.unit)).toContain(unit);
  });

  test("planExitSidecarUnitReloads no-op when stamp matches fingerprint", async () => {
    const { ctx, config } = isolatedCtx();
    const secrets = await generateRelayPairSecrets();
    const remoteStampByPath: Record<string, string | null> = {};
    const material: Record<string, string> = {};
    const slots = managedExitSidecarSlots(config, secrets);
    for (const slot of slots) {
      const unit = exitSidecarSystemdUnit(ctx, slot);
      const ext = slot === "hy2" || slot === "hy2b" ? "yaml" : "json";
      const cfg = exitSidecarConfigPath(ctx, slot, ext);
      material[cfg] = "cfg";
      material[`/etc/systemd/system/${unit}`] = "[Service]\n";
    }
    for (const slot of slots) {
      const unit = exitSidecarSystemdUnit(ctx, slot);
      const inputPaths = runtimeInputPathsForExitSidecarUnit(slot, ctx, config, secrets, material);
      const fp = computeUnitRuntimeFingerprint(inputPaths, material);
      remoteStampByPath[unitRuntimeStampPath(ctx, unit)] = fp;
    }
    const plans = planExitSidecarUnitReloads({
      renderCtx: ctx,
      config,
      secrets,
      material,
      remoteStampByPath,
    });
    expect(plans).toHaveLength(0);
  });

  test("rollback includes unit when unit file changed", () => {
    const { config, secrets } = buildAdoptExistingPairFixture();
    const changed = new Set(["/etc/systemd/system/vpn-relay.service"]);
    const script = buildRelayRollbackScript("t", "entry", config, secrets, { changedPaths: changed });
    expect(script).toContain("vpn-relay.service");
    expect(script).toContain("systemctl restart");
  });
});