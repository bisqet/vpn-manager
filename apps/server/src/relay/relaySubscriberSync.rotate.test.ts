import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrateTestDatabase } from "../db/testDatabase";
import { getRelaySubscriberRowById, insertRelaySubscriber } from "../db/relaySubscriberSecrets";
import { encryptVpnPassword } from "../crypto/vpnSecret";

const masterKey = crypto.getRandomValues(new Uint8Array(32));
import { encodeSubTxtBody } from "./subscriptionBuild";
import { refreshRelaySubscriberArtifactsInDb } from "./relaySubscriberSync";
import { withDefaultRelayConfig } from "./defaults";

describe("refreshRelaySubscriberArtifactsInDb rotate", () => {
  test("applies rotateCredentialPairs to links_b64_lines and json columns", async () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrateTestDatabase(db, masterKey);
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
    const subId = insertRelaySubscriber(db, {
      relayPairId: 1,
      displayName: "Sub",
      token: next,
      linksB64Lines: linksB64,
      xrayJson: JSON.stringify({ id: prev }),
      singboxJson: JSON.stringify({ uuid: prev }),
      clashJson: null,
      disabled: 0,
    });

    refreshRelaySubscriberArtifactsInDb({
      db,
      relayPairId: 1,
      subId,
      config,
      secrets: {},
      previousToken: prev,
      rotateCredentialPairs: [{ from: prev, to: next }],
    });

    const row = getRelaySubscriberRowById(db, subId)!;
    const decoded = Buffer.from(row.links_b64_lines, "base64").toString("utf8");
    expect(decoded).toContain(next);
    expect(JSON.parse(row.xray_json).id).toBe(next);
    expect(JSON.parse(row.singbox_json).uuid).toBe(next);
  });
});