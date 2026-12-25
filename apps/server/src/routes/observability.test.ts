import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { observabilityRoutes } from "./observability";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { relayPairConfigSchema } from "../relay/types";
import { generateRelayPairSecrets } from "../relay/keys";
import { encryptRelaySecrets } from "../relay/relaySecretsCrypto";
import { recordDistributedProfileObservability } from "../observability/distributedProfileStore";
import { resolveEnabledDistributedProfileKinds } from "../observability/distributedProfileAggregate";

const MASTER = new Uint8Array(32);

async function seedRelayPair(db: Database): Promise<number> {
  const enc = await encryptVpnPassword(MASTER, "pw");
  db.query(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
     VALUES ('e', '192.0.2.1', 22, 'root', ?, ?, 'working'),
            ('x', '192.0.2.2', 22, 'root', ?, ?, 'working')`,
  ).run(enc.ciphertext, enc.nonce, enc.ciphertext, enc.nonce);
  const config = relayPairConfigSchema.parse({
    name: "pair",
    entryAddresses: { ipv4: "192.0.2.1" },
    exitAddresses: { ipv4: "192.0.2.2", tlsName: "sub.example.test" },
  });
  const secrets = await generateRelayPairSecrets();
  const sealed = await encryptRelaySecrets(MASTER, secrets);
  const res = db
    .query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES ('p', 1, 2, ?, ?, ?)`,
    )
    .run(JSON.stringify(config), sealed.ciphertext, sealed.nonce);
  const relayPairId = Number(res.lastInsertRowid);
  const enabled = resolveEnabledDistributedProfileKinds(config, secrets);
  recordDistributedProfileObservability({
    db,
    relayPairId,
    nowMs: Date.now(),
    probedAt: new Date().toISOString(),
    traffic: new Map([["tuic", { upload: 10, download: 20 }]]),
    probes: [{ kind: "tuic", ok: true, latencyMs: 12, error: null }],
    enabledKinds: enabled,
  });
  return relayPairId;
}

describe("observability routes", () => {
  test("GET distributed-profiles returns metrics for relay pair", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const relayPairId = await seedRelayPair(db);
    const app = observabilityRoutes(db, { masterKey: MASTER });
    const res = await app.request(`/relay-pairs/${relayPairId}/distributed-profiles`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { profiles: Array<{ profileKind: string }> };
    expect(json.profiles.some((p) => p.profileKind === "tuic")).toBe(true);
  });

  test("GET chain segment tunnels for multi-hop chain", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const chainRes = db.query("INSERT INTO chains (name) VALUES ('mh')").run();
    const chainId = Number(chainRes.lastInsertRowid);
    const enc = await encryptVpnPassword(MASTER, "pw");
    for (let i = 0; i < 3; i++) {
      const pr = db
        .query(
          `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
           VALUES (?, ?, 22, 'root', ?, ?, 'working')`,
        )
        .run(`h${i}`, `192.0.2.${20 + i}`, enc.ciphertext, enc.nonce);
      const pid = Number(pr.lastInsertRowid);
      db.query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, ?, ?)").run(
        chainId,
        i,
        pid,
      );
    }
    const app = observabilityRoutes(db, { masterKey: MASTER });
    const res = await app.request(`/chains/${chainId}/segment-tunnels`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { segments: unknown[]; hopCount: number };
    expect(json.segments.length).toBe(2);
    expect(json.hopCount).toBe(3);
  });
});