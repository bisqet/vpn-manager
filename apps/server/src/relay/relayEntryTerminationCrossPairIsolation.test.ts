import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { DEFAULT_TEST_MASTER_KEY, prepareProtectedDb } from "../testHelpers/protectedSeed";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair } from "./portAllocator";
import { generateRelayPairSecrets } from "./keys";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import { buildRelayRenderContext } from "./relayRenderContext";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { applyEntryTermination } from "./relayEntryTerminationApply";
import type { SftpUploadFile } from "../vpn/sshSftp";
import type { SshExecFn } from "../vpn/sshExec";

const PAIR1_ENTRY = 1;
const PAIR1_EXIT = 2;
const PAIR2_ENTRY = 6;
const PAIR2_EXIT = 5;

function renderPairFiles(opts: {
  pairId: number;
  entryProfileId: number;
  exitProfileId: number;
  config: ReturnType<typeof withDefaultRelayConfig>;
  secrets: Awaited<ReturnType<typeof generateRelayPairSecrets>>;
}) {
  const ctx = buildRelayRenderContext({
    pairId: opts.pairId,
    entryProfileId: opts.entryProfileId,
    exitProfileId: opts.exitProfileId,
    config: opts.config,
  });
  const pairIds = {
    pairId: opts.pairId,
    entryProfileId: opts.entryProfileId,
    exitProfileId: opts.exitProfileId,
  };
  return {
    entry: renderEntryRelayFiles(opts.config, opts.secrets, undefined, [], ctx, pairIds).files,
    exit: renderExitRelayFiles(opts.config, opts.secrets, undefined, ctx, pairIds).files,
  };
}

describe("early_terminate apply is scoped to one relay pair", () => {
  test("enabling on Pair 2 (bb-6-5) leaves Pair 1 renders byte-identical and touches only Pair 2 hosts", async () => {
    const db = new Database(":memory:");
    prepareProtectedDb(db, DEFAULT_TEST_MASTER_KEY);
    const sshEnc = await encryptVpnPassword(DEFAULT_TEST_MASTER_KEY, "pw");
    const chain2Id = Number(db.query("INSERT INTO chains (name) VALUES ('pair2-chain')").run().lastInsertRowid);

    for (const [id, label, host] of [
      [PAIR1_ENTRY, "retzor", "entry1.test"],
      [PAIR1_EXIT, "de-144", "exit1.test"],
      [PAIR2_ENTRY, "firstvds", "entry2.test"],
      [PAIR2_EXIT, "avoro", "exit2.test"],
    ] as const) {
      db.query(
        `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
         VALUES (?, ?, ?, 22, 'root', ?, ?, 'working')`,
      ).run(id, label, host, sshEnc.ciphertext, sshEnc.nonce);
    }

    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, apply_status)
       VALUES (1, 'pair-1', ?, ?, '{}', 'applied'), (2, 'pair-2', ?, ?, '{}', 'applied')`,
    ).run(PAIR1_ENTRY, PAIR1_EXIT, PAIR2_ENTRY, PAIR2_EXIT);

    db.query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 0, ?), (?, 1, ?)").run(
      chain2Id,
      PAIR2_ENTRY,
      chain2Id,
      PAIR2_EXIT,
    );
    const hop0 = db
      .query<{ id: number }, [number]>("SELECT id FROM chain_hops WHERE chain_id = ? AND position = 0")
      .get(chain2Id)!.id;
    const rp0 = Number(
      db
        .query(
          "INSERT INTO routing_profiles (name, chain_hop_id, default_action, termination_mode) VALUES (?, ?, ?, ?)",
        )
        .run("pair2-entry", hop0, "use_chain", "early_terminate").lastInsertRowid,
    );
    db.query(
      "INSERT INTO rules (routing_profile_id, position, match_kind, match_value, action) VALUES (?, 0, 'domain', ?, 'direct')",
    ).run(rp0, "probe.pair2.test");

    const alloc1 = allocatePortsForPair(db, {
      pairId: 1,
      entryProfileId: PAIR1_ENTRY,
      exitProfileId: PAIR1_EXIT,
      shareBackbone: true,
      yahooEnabled: true,
      yahooSlitokEnabled: true,
    });
    const alloc2 = allocatePortsForPair(db, {
      pairId: 2,
      entryProfileId: PAIR2_ENTRY,
      exitProfileId: PAIR2_EXIT,
      shareBackbone: true,
      chainGatewayPorts: true,
    });

    const secrets1 = await generateRelayPairSecrets();
    const secrets2 = await generateRelayPairSecrets();
    const config1 = withDefaultRelayConfig({
      name: "pair-1",
      shareBackbone: true,
      entryAddresses: { ipv4: "203.0.113.11" },
      exitAddresses: { ipv4: "203.0.113.21", tlsName: "relay1.test" },
      allocatedPorts: alloc1,
    });
    const config2 = withDefaultRelayConfig({
      name: "pair-2",
      shareBackbone: true,
      entryAddresses: { ipv4: "203.0.113.12" },
      exitAddresses: { ipv4: "203.0.113.22", tlsName: "relay2.test" },
      allocatedPorts: alloc2,
      backboneTls: { domain: "relay2.test", available: true, checkedAt: "2026-01-01T00:00:00.000Z" },
    });
    const enc1 = await encryptRelaySecrets(DEFAULT_TEST_MASTER_KEY, secrets1);
    const enc2 = await encryptRelaySecrets(DEFAULT_TEST_MASTER_KEY, secrets2);
    db.query("UPDATE relay_pairs SET config_json = ?, secrets_ciphertext = ?, secrets_nonce = ? WHERE id = 1").run(
      JSON.stringify(config1),
      enc1.ciphertext,
      enc1.nonce,
    );
    db.query("UPDATE relay_pairs SET config_json = ?, secrets_ciphertext = ?, secrets_nonce = ? WHERE id = 2").run(
      JSON.stringify(config2),
      enc2.ciphertext,
      enc2.nonce,
    );

    const baseline1 = renderPairFiles({
      pairId: 1,
      entryProfileId: PAIR1_ENTRY,
      exitProfileId: PAIR1_EXIT,
      config: config1,
      secrets: secrets1,
    });

    const touchedHosts: string[] = [];
    const sshExec: SshExecFn = async ({ host, remoteScript }) => {
      touchedHosts.push(host);
      if (remoteScript.includes("xray") && remoteScript.includes("run -test")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      if (remoteScript.includes("ENTRY_TERMINATION_HEALTH_OK")) {
        return { code: 0, stdout: "ENTRY_TERMINATION_HEALTH_OK\n", stderr: "" };
      }
      const cat = remoteScript.match(/base64 -w0 '([^']+)'/);
      if (cat) return { code: 0, stdout: Buffer.from("CERT", "utf8").toString("base64"), stderr: "" };
      return { code: 0, stdout: "__MISSING__", stderr: "" };
    };
    const sftpUpload = async (conn: { host: string }, _files: SftpUploadFile[]) => {
      touchedHosts.push(`sftp:${conn.host}`);
    };

    const result = await applyEntryTermination({
      db,
      masterKey: DEFAULT_TEST_MASTER_KEY,
      chainId: chain2Id,
      sshExec,
      sftpUpload,
    });
    expect(result.changed).toBe(true);
    expect(touchedHosts.every((h) => h.includes("entry1") || h.includes("exit1"))).toBe(false);
    expect(touchedHosts.some((h) => h.includes("entry2"))).toBe(true);
    expect(touchedHosts.some((h) => h.includes("exit2"))).toBe(true);

    const after1 = renderPairFiles({
      pairId: 1,
      entryProfileId: PAIR1_ENTRY,
      exitProfileId: PAIR1_EXIT,
      config: config1,
      secrets: secrets1,
    });
    expect(after1.entry).toEqual(baseline1.entry);
    expect(after1.exit).toEqual(baseline1.exit);
    expect(result.restartedUnits.some((u) => u.includes("bb-6-5"))).toBe(true);
    expect(result.restartedUnits.some((u) => u.includes("bb-1-2"))).toBe(false);
  });
});