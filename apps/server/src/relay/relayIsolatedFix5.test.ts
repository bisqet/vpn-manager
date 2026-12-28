import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair } from "./portAllocator";
import { generateRelayPairSecrets } from "./keys";
import { buildRelayRenderContext } from "./relayRenderContext";
import { backboneTlsLadderOpts } from "./xrayTieredBackbone/isolatedBackboneTls";
import { defaultSslipDomainForExit } from "./xrayTieredBackbone/tier2Domain";
import {
  renderXrayTieredEntryFiles,
  renderXrayTieredExitFiles,
} from "./xrayTieredBackbone/renderBundle";
import { backboneLayout } from "./relayBackboneLayout";
import { renderExitSidecarInstallScript } from "./relaySidecarInstall";
import { finalizeRelayApplyErrorMessage } from "./relayApplyErrors";
import type { EffectiveBackboneNetworkMode } from "../vpn/networkEnvironment";

const masterKey = crypto.getRandomValues(new Uint8Array(32));

function bashN(script: string): void {
  const r = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
  expect(r.status).toBe(0);
}

function seedIsolatedPair(db: Database, pairId: number) {
  const ins = db.query<{ id: number }, [string, string]>(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status, panel_hostname)
     VALUES (?, ?, 22, 'root', x'00', x'00', 'working', '203.0.113.2') RETURNING id`,
  );
  const entry = ins.get("entry", "entry.fix5.test")!.id;
  const exit = ins.get("exit", "exit.fix5.test")!.id;
  db.query(
    `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
     VALUES (?, ?, ?, ?, '{}', x'00', x'00')`,
  ).run(pairId, `pair-${pairId}`, entry, exit);
  const allocatedPorts = allocatePortsForPair(db, {
    pairId,
    entryProfileId: entry,
    exitProfileId: exit,
    shareBackbone: true,
  });
  const config = withDefaultRelayConfig({
    name: `pair-${pairId}`,
    entryAddresses: { ipv4: "203.0.113.1" },
    exitAddresses: { ipv4: "203.0.113.2", tlsName: defaultSslipDomainForExit("203.0.113.2") },
    allocatedPorts,
  });
  return { entry, exit, config };
}

describe("isolated relay fix-5", () => {
  test("legacy sidecar install script keeps master docker and openssl layout", () => {
    const legacy = renderExitSidecarInstallScript();
    expect(legacy).toContain("docker pull");
    expect(legacy).toContain("/opt/vpn-manager/test-tuic/tuic.crt");
    expect(legacy).toContain('2>/dev/null || true');
    expect(legacy).not.toContain("ensure_cert");
    const withConfig = renderExitSidecarInstallScript(
      withDefaultRelayConfig({
        name: "legacy-sidecar",
        entryAddresses: { ipv4: "203.0.113.1" },
        exitAddresses: { ipv4: "203.0.113.2" },
      }),
    );
    expect(withConfig).toBe(legacy);
  });

  test("render ladder and tier2 vhost across modes and backboneTls availability", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const secrets = await generateRelayPairSecrets();
    const modes: EffectiveBackboneNetworkMode[] = ["free", "auto", "censored"];
    for (const available of [true, false]) {
      for (const mode of modes) {
        const { entry, exit, config } = seedIsolatedPair(db, 60 + modes.indexOf(mode) + (available ? 0 : 10));
        const domain = defaultSslipDomainForExit(config.exitAddresses.ipv4);
        const withTls = {
          ...config,
          backboneTls: { domain, available, checkedAt: new Date().toISOString() },
        };
        const ctx = buildRelayRenderContext({
          pairId: 60,
          entryProfileId: entry,
          exitProfileId: exit,
          config: withTls,
        });
        const layout = backboneLayout(ctx);
        const entryFiles = renderXrayTieredEntryFiles(withTls, secrets, ctx, {
          effectiveBackboneMode: mode,
        });
        const exitFiles = renderXrayTieredExitFiles(withTls, secrets, ctx, { effectiveBackboneMode: mode });
        const entryLadder = JSON.parse(entryFiles[layout.ladderPath]!).tiers as string[];
        const exitLadder = JSON.parse(exitFiles[layout.exitLadderPath]!).tiers as string[];
        expect(entryLadder).toEqual(exitLadder);
        const tier2InLadder = entryLadder.includes("tier2-xhttp-tls");
        const hasVhost = layout.tier2NginxConfPath in exitFiles;
        expect(hasVhost).toBe(tier2InLadder);
        if (!available) {
          expect(backboneTlsLadderOpts(withTls).tier2Enabled).toBe(false);
        }
      }
    }
  });

  test("finalizeRelayApplyErrorMessage respects output cap", () => {
    const long = "x".repeat(10_000);
    const out = finalizeRelayApplyErrorMessage(long);
    expect(out.length).toBeLessThanOrEqual(4000);
  });
});