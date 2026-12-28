import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  DEFAULT_TEST_MASTER_KEY,
  prepareProtectedDb,
  seedRelaySubscriber,
  seedVpnUser,
} from "../testHelpers/protectedSeed";
import type { SshExecFn } from "../vpn/sshExec";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair } from "./portAllocator";
import { generateRelayPairSecrets } from "./keys";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import { buildRelayDesiredState } from "./relayDesiredState";
import {
  AWG_PORT,
  HY2_PORT,
  HY2B_PORT,
  TCP_REALITY_PORT,
  TUIC_PORT,
  VISION_PORT,
  XHTTP_H3_PORT,
  XHTTP_REALITY_PORT,
  XHTTP_SELFSTEAL_PORT,
} from "./relayProfilePorts";
import { listRelaySubscriberDetailRows } from "../db/relaySubscriberSecrets";
import { renderUnifiedUserSubscription } from "../users/unifiedSubscription";

const LEGACY_ENTRY_PORTS = [
  HY2_PORT,
  HY2B_PORT,
  TUIC_PORT,
  VISION_PORT,
  XHTTP_H3_PORT,
  XHTTP_SELFSTEAL_PORT,
  XHTTP_REALITY_PORT,
  TCP_REALITY_PORT,
  AWG_PORT,
  42801,
  8443,
];

function mockRelaySshStdout(script: string): string {
  const fetchPaths = [...script.matchAll(/echo "___FILE___([^"]+)___"/g)].map((m) => m[1]!);
  const lines: string[] = [];
  for (const p of fetchPaths) {
    lines.push(`___FILE___${p}___`, "___BYTES___0___", "___END___");
  }
  lines.push("___FETCH_DONE___");
  return `${lines.join("\n")}\n`;
}

const mockSsh: SshExecFn = async (opts) => ({
  code: 0,
  stdout: mockRelaySshStdout(opts.remoteScript ?? ""),
  stderr: "",
});

describe("isolated relay subscriber artifacts", () => {
  test("buildRelayDesiredState uses only allocated entry ports in all artifact formats", async () => {
    const masterKey = DEFAULT_TEST_MASTER_KEY;
    const db = new Database(":memory:");
    prepareProtectedDb(db, masterKey);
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
       VALUES (9, 'iso-pending', ?, ?, '{}')`,
      [entryId, exitId],
    );
    const allocated = allocatePortsForPair(db, {
      pairId: 9,
      entryProfileId: entryId,
      exitProfileId: exitId,
      shareBackbone: false,
      yahooEnabled: true,
      yahooSlitokEnabled: true,
    });
    const config = withDefaultRelayConfig({
      name: "iso-artifacts",
      shareBackbone: false,
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.11", tlsName: "test.example" },
      allocatedPorts: allocated,
    });
    const secrets = await generateRelayPairSecrets();
    const enc = await encryptRelaySecrets(masterKey, secrets);
    db.run(
      `UPDATE relay_pairs SET name = 'iso', config_json = ?, secrets_ciphertext = ?, secrets_nonce = ? WHERE id = 9`,
      [JSON.stringify(config), enc.ciphertext, enc.nonce],
    );
    const token = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const subId = seedRelaySubscriber(db, {
      relayPairId: 9,
      displayName: "alice",
      token,
      linksB64Lines: "",
    });

    await buildRelayDesiredState({
      db,
      relayPairId: 9,
      config,
      secrets,
      sshExec: mockSsh,
      entryConn: { host: "203.0.113.10", port: 22, user: "root", password: "x" },
      exitConn: { host: "203.0.113.11", port: 22, user: "root", password: "x" },
    });

    const row = listRelaySubscriberDetailRows(db, 9)[0]!;
    const entryPorts = new Set(Object.values(allocated.entry).map((p) => p.port));
    const blobs = [
      Buffer.from(row.links_b64_lines, "base64").toString("utf8"),
      row.xray_json,
      row.singbox_json,
      row.clash_json ?? "",
      row.amneziawg_config ?? "",
    ].join("\n");

    for (const legacy of LEGACY_ENTRY_PORTS) {
      expect(blobs.includes(`:${legacy}`)).toBe(false);
      expect(blobs.includes(`"${legacy}"`)).toBe(false);
    }
    const emittedPorts = [...blobs.matchAll(/:(\d{4,5})[/?\s"]/g)].map((m) => Number(m[1]));
    for (const p of emittedPorts) {
      expect(entryPorts.has(p)).toBe(true);
    }

    seedVpnUser(db, { id: "u1", name: "User", subscriptionToken: token });
    db.run(`INSERT INTO chains (id, name) VALUES (1, 'c1')`);
    db.run(
      `INSERT INTO vpn_user_chains (user_id, chain_id, relay_subscriber_id) VALUES ('u1', 1, ?)`,
      [subId],
    );

    const unified = await renderUnifiedUserSubscription({
      db,
      masterKey,
      token,
      formatParam: "clash",
    });
    expect(unified).not.toBeNull();
    for (const legacy of LEGACY_ENTRY_PORTS) {
      expect(unified.body.includes(`:${legacy}`)).toBe(false);
    }

    const tcpRealityPort = allocated.entry.yahoo!.port;
    expect(row.singbox_json).toContain(`"server_port": ${tcpRealityPort}`);
    expect(row.singbox_json).not.toContain(`"server_port": ${TCP_REALITY_PORT}`);
    expect(row.singbox_json).toContain("tcp-reality");
  });
});