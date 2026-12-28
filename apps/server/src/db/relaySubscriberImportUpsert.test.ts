import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrateTestDatabase, testMasterKey } from "./testDatabase";
import {
  findRelaySubscriberIdByPairAndToken,
  getRelaySubscriberRowById,
  insertRelaySubscriber,
  upsertRelaySubscriberImportRow,
} from "./relaySubscriberSecrets";

describe("upsertRelaySubscriberImportRow", () => {
  const mkDb = () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrateTestDatabase(db, testMasterKey());
    db.exec(`
      INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
      VALUES (1, 'e1', '198.51.100.1', 22, 'root', x'00', x'00'),
             (2, 'x1', '198.51.100.2', 22, 'root', x'00', x'00'),
             (3, 'e2', '198.51.100.3', 22, 'root', x'00', x'00'),
             (4, 'x2', '198.51.100.4', 22, 'root', x'00', x'00');
      INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json)
      VALUES (1, 'pair-a', 1, 2, '{}'), (2, 'pair-b', 3, 4, '{}');
    `);
    return db;
  };

  test("re-import on same pair updates traffic only (not artifact columns)", () => {
    const db = mkDb();
    const token = "11111111-2222-3333-4444-555555555555";
    upsertRelaySubscriberImportRow(db, {
      relayPairId: 1,
      displayName: "u1",
      token,
      linksB64Lines: "bGlua3M=",
      xrayJson: '{"a":1}',
      singboxJson: '{"b":2}',
      clashJson: null,
      trafficUpload: 1,
      trafficDownload: 2,
      trafficTotal: 3,
      trafficExpire: 4,
    });
    const id = findRelaySubscriberIdByPairAndToken(db, 1, token)!;
    upsertRelaySubscriberImportRow(db, {
      relayPairId: 1,
      displayName: "u1",
      token,
      linksB64Lines: "bmV3bGluaw==",
      xrayJson: '{"x":9}',
      singboxJson: '{"y":8}',
      clashJson: null,
      trafficUpload: 10,
      trafficDownload: 20,
      trafficTotal: 30,
      trafficExpire: 40,
    });
    const row = db
      .query<
        {
          traffic_upload: number;
          traffic_download: number;
          traffic_total: number;
          traffic_expire: number;
        },
        [number]
      >("SELECT traffic_upload, traffic_download, traffic_total, traffic_expire FROM relay_subscribers WHERE id = ?")
      .get(id)!;
    expect(row.traffic_upload).toBe(10);
    expect(row.traffic_download).toBe(20);
    expect(row.traffic_total).toBe(30);
    expect(row.traffic_expire).toBe(40);
    const arts = getRelaySubscriberRowById(db, id)!;
    expect(arts.links_b64_lines).toBe("bGlua3M=");
    expect(arts.xray_json).toBe('{"a":1}');
  });

  test("token collision across pairs is a no-op on import", () => {
    const db = mkDb();
    const token = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    insertRelaySubscriber(db, {
      relayPairId: 1,
      displayName: "on-a",
      token,
      linksB64Lines: "a",
      xrayJson: "{}",
      singboxJson: "{}",
      clashJson: null,
      disabled: 0,
    });
    upsertRelaySubscriberImportRow(db, {
      relayPairId: 2,
      displayName: "on-b",
      token,
      linksB64Lines: "b",
      xrayJson: "{}",
      singboxJson: "{}",
      clashJson: null,
      trafficUpload: 0,
      trafficDownload: 0,
      trafficTotal: 0,
      trafficExpire: 0,
    });
    expect(findRelaySubscriberIdByPairAndToken(db, 2, token)).toBeNull();
    expect(findRelaySubscriberIdByPairAndToken(db, 1, token)).not.toBeNull();
  });
});