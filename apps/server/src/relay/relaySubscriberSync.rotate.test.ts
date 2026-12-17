import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { encryptVpnPassword } from "../crypto/vpnSecret";

const masterKey = crypto.getRandomValues(new Uint8Array(32));
import { encodeSubTxtBody } from "./subscriptionBuild";
import { refreshRelaySubscriberArtifactsInDb } from "./relaySubscriberSync";
import { withDefaultRelayConfig } from "./defaults";

describe("refreshRelaySubscriberArtifactsInDb rotate", () => {
  test("applies rotateCredentialPairs to links_b64_lines and json columns", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const sshEnc = await encryptVpnPassword(masterKey, "pw");
    for (const label of ["entry", "exit"]) {
      db.query(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
         VALUES (?, ?, 22, 'root', ?, ?, 'working')`,
      ).run(label, `${label}.test`, sshEnc.ciphertext, sshEnc.nonce);
    }
    const config = withDefaultRelayConfig({
      name: "p",
      entryAddresses: { publicIp: "203.0.113.10", tlsName: "entry.example" },
      exitAddresses: { publicIp: "203.0.113.20", tlsName: "exit.example" },
    });
    db.query(`INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, apply_status)
              VALUES ('p', 1, 2, ?, 'draft')`).run(JSON.stringify(config));
    const prev = "aaaa1111-1111-4111-8111-111111111111";
    const next = "bbbb2222-2222-4222-8222-222222222222";
    const linksB64 = encodeSubTxtBody(`vless://${prev}@203.0.113.20:443`);
    db.query(
      `INSERT INTO relay_subscribers (relay_pair_id, display_name, token, links_b64_lines, xray_json, singbox_json)
       VALUES (1, 'Sub', ?, ?, ?, ?)`,
    ).run(next, linksB64, JSON.stringify({ id: prev }), JSON.stringify({ uuid: prev }));

    refreshRelaySubscriberArtifactsInDb({
      db,
      relayPairId: 1,
      subId: 1,
      config,
      secrets: {},
      previousToken: prev,
      rotateCredentialPairs: [{ from: prev, to: next }],
    });

    const row = db
      .query<
        { links_b64_lines: string; xray_json: string; singbox_json: string },
        [number]
      >(`SELECT links_b64_lines, xray_json, singbox_json FROM relay_subscribers WHERE id = ?`)
      .get(1)!;
    const decoded = Buffer.from(row.links_b64_lines, "base64").toString("utf8");
    expect(decoded).toContain(next);
    expect(JSON.parse(row.xray_json).id).toBe(next);
    expect(JSON.parse(row.singbox_json).uuid).toBe(next);
  });
});