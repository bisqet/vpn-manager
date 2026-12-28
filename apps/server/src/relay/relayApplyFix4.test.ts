import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { prepareProtectedDb } from "../testHelpers/protectedSeed";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair } from "./portAllocator";
import { generateRelayPairSecrets } from "./keys";
import { buildRelayRenderContext } from "./relayRenderContext";
import {
  parseIsolatedBackboneTlsStdout,
  renderIsolatedBackboneTlsProvisionScript,
} from "./xrayTieredBackbone/isolatedBackboneTls";
import { resolveTier2TlsPlan } from "./xrayTieredBackbone/tier2Domain";
import { buildRollbackScript } from "./relayApplyPaths";
import { clientEntryPort } from "./relayProfilePorts";
import { XHTTP_REALITY_PORT } from "./relayProfilePorts";

function bashN(script: string): void {
  const r = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
  expect(r.status).toBe(0);
}

function seedPair(
  db: Database,
  pairId: number,
): { entry: number; exit: number } {
  const ins = db.query<{ id: number }, [string, string]>(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, panel_hostname)
     VALUES (?, ?, 22, 'root', x'00', x'00', ?) RETURNING id`,
  );
  const entry = ins.get("e", "10.0.0.1", "10.0.0.1")!.id;
  const exit = ins.get("x", "10.0.0.2", "10.0.0.2")!.id;
  db.query(
    `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
     VALUES (?, ?, ?, ?, '{}', x'00', x'00')`,
  ).run(pairId, `pair-${pairId}`, entry, exit);
  return { entry, exit };
}

describe("isolated relay fix-4", () => {
  test("backbone TLS provision script passes bash -n", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const { entry, exit } = seedPair(db, 3);
    const config = withDefaultRelayConfig({
      name: "tls-bash-n",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "exit.custom.example" },
      allocatedPorts: allocatePortsForPair(db, {
        pairId: 3,
        entryProfileId: entry,
        exitProfileId: exit,
        shareBackbone: true,
      }),
    });
    const ctx = buildRelayRenderContext({
      pairId: 3,
      entryProfileId: entry,
      exitProfileId: exit,
      config,
    });
    const plan = resolveTier2TlsPlan(config, ctx)!;
    bashN(renderIsolatedBackboneTlsProvisionScript(plan, config, ctx, { effectiveBackboneMode: "censored" }));
  });

  test("parse backbone TLS stdout markers", () => {
    expect(parseIsolatedBackboneTlsStdout("noise\nBACKBONE_TLS=available\n").available).toBe(true);
    expect(parseIsolatedBackboneTlsStdout("BACKBONE_TLS=unavailable\n").unexpected).toBe(false);
    expect(parseIsolatedBackboneTlsStdout("oops\n").unexpected).toBe(true);
  });

  test("legacy xreality uses ratholeServices entryBindPort", () => {
    const config = withDefaultRelayConfig({
      ratholeServices: [
        {
          name: "xreality",
          protocol: "tcp",
          entryBindPort: 2083,
          exitLocalPort: 2083,
        },
      ],
    });
    const port = clientEntryPort(
      config,
      "xreality",
      config.ratholeServices?.find((s) => s.name === "xreality")?.entryBindPort ?? XHTTP_REALITY_PORT,
    );
    expect(port).toBe(2083);
  });

  test("two isolated pairs use distinct api-in and tier5-portal-in in rendered xray", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const { entry, exit } = seedPair(db, 1);
    const allocA = allocatePortsForPair(db, {
      pairId: 1,
      entryProfileId: entry,
      exitProfileId: exit,
      shareBackbone: false,
    });
    const allocB: typeof allocA = structuredClone(allocA);
    allocB.entry.bb_xray_api_in = { ...allocA.entry.bb_xray_api_in!, port: allocA.entry.bb_xray_api_in!.port + 20 };
    allocB.entry.bb_tier5_portal_in = {
      ...allocA.entry.bb_tier5_portal_in!,
      port: allocA.entry.bb_tier5_portal_in!.port + 20,
    };
    const secrets = await generateRelayPairSecrets();
    const base = withDefaultRelayConfig({
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2" },
    });
    const configA = { ...base, allocatedPorts: allocA };
    const configB = { ...base, allocatedPorts: allocB };
    const ctxA = buildRelayRenderContext({ pairId: 1, entryProfileId: entry, exitProfileId: exit, config: configA });
    const ctxB = buildRelayRenderContext({ pairId: 2, entryProfileId: entry, exitProfileId: exit, config: configB });
    const { backboneLayout } = await import("./relayBackboneLayout");
    const { renderXrayTieredEntryFiles } = await import("./xrayTieredBackbone/renderBundle");
    const filesA = renderXrayTieredEntryFiles(configA, secrets, ctxA);
    const filesB = renderXrayTieredEntryFiles(configB, secrets, ctxB);
    const layoutA = backboneLayout(ctxA);
    const layoutB = backboneLayout(ctxB);
    const parseIn = (files: Record<string, string>, path: string) => {
      const doc = JSON.parse(files[path]!) as { inbounds: { tag: string; port: number }[] };
      return Object.fromEntries(doc.inbounds.map((i) => [i.tag, i.port]));
    };
    const inA = parseIn(filesA, layoutA.xrayConfigPath);
    const inB = parseIn(filesB, layoutB.xrayConfigPath);
    expect(inA["api-in"]).not.toBe(inB["api-in"]);
    expect(inA["tier5-portal-in"]).not.toBe(inB["tier5-portal-in"]);
  });

  test("rollback script does not blanket-stop all managed units", () => {
    const rollback = buildRollbackScript("stamp", ["/etc/vpn-relay/x"], ["vpn-relay-p1.service"]);
    expect(rollback).not.toMatch(/for u in/);
    expect(rollback).toContain("stop_disable_created_unit");
  });
});