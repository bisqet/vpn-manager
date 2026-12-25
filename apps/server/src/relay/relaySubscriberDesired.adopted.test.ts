import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { buildAdoptedSubscriberApplyPatches, hy2UserNameForRow } from "./relaySubscriberDesired";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

const FAST_SNAP = `{
  "inbounds": [
    {
      "type": "hysteria2",
      "tag": "hy2-fast",
      "users": [
        { "name": "imported-hy2-user", "password": "keep-other" },
        { "name": "target-user", "password": "00000000-0000-4000-8000-000000000099" }
      ]
    }
  ],
  "route": { "rules": [] }
}
`;

describe("buildAdoptedSubscriberApplyPatches legacy fast.json", () => {
  test("does not emit fast.json patches when legacy snapshots are present", () => {
    const db = new Database(":memory:");
    migrate(db);
    db.query(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
       VALUES ('entry', 'e', 22, 'root', x'00', x'00', 'working')`,
    ).run();
    db.query(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
       VALUES ('exit', 'x', 22, 'root', x'00', x'00', 'working')`,
    ).run();
    db.query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, apply_status) VALUES ('p', 1, 2, '{}', 'applied')`,
    ).run();
    db.query(
      `INSERT INTO relay_subscribers (relay_pair_id, display_name, token, disabled) VALUES (1, 'Friendly Name', ?, 0)`,
    ).run("00000000-0000-4000-8000-000000000099");

    const secrets: RelayPairSecrets = {
      hy2EntryUserPasswords: {
        "imported-hy2-user": "keep-other",
        "target-user": "00000000-0000-4000-8000-000000000099",
      },
      entryHy2FastInbound: JSON.parse(FAST_SNAP).inbounds[0] as Record<string, unknown>,
      entryFastJsonSnapshot: FAST_SNAP,
    };
    const config = {
      adoption: { skipExitSubsPipeline: true, sidecarAdoptions: [] },
    } as RelayPairConfig;

    const row = db
      .query<{ id: number; display_name: string; token: string; disabled: number; traffic_upload: number; traffic_download: number; traffic_total: number; traffic_expire: number }, [number]>(
        `SELECT id, display_name, token, disabled, traffic_upload, traffic_download, traffic_total, traffic_expire FROM relay_subscribers WHERE id = 1`,
      )
      .get()!;

    expect(hy2UserNameForRow(row, secrets)).toBe("target-user");

    const rotated = buildAdoptedSubscriberApplyPatches({
      db,
      relayPairId: 1,
      config,
      secrets,
      onHostFiles: { "/etc/vpn-relay/fast.json": FAST_SNAP },
      mutation: { kind: "rotate", subId: 1, previousToken: row.token },
    });
    expect(rotated.entry["/etc/vpn-relay/fast.json"]).toBeUndefined();
    expect(secrets.entryFastJsonSnapshot).toBe(FAST_SNAP);
  });
});