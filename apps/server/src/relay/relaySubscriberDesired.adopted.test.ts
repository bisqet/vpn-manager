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

describe("buildAdoptedSubscriberApplyPatches imported fast.json", () => {
  test("rotate/delete touch hy2-fast username from snapshot, not display name", () => {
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

    db.query(`UPDATE relay_subscribers SET token = ? WHERE id = 1`).run("new-rotated-token-value");
    const rowAfter = db
      .query<{ display_name: string; token: string }, [number]>(
        `SELECT display_name, token FROM relay_subscribers WHERE id = 1`,
      )
      .get()!;
    expect(rowAfter.token).toBe("new-rotated-token-value");
    expect(hy2UserNameForRow(rowAfter, secrets, { previousToken: row.token })).toBe("target-user");

    const rotated = buildAdoptedSubscriberApplyPatches({
      db,
      relayPairId: 1,
      config,
      secrets: {
        ...secrets,
        hy2EntryUserPasswords: {
          ...secrets.hy2EntryUserPasswords,
          "target-user": "new-rotated-token-value",
        },
      },
      onHostFiles: { "/etc/vpn-relay/fast.json": FAST_SNAP },
      mutation: { kind: "rotate", subId: 1, previousToken: row.token },
    });
    const nextFast = rotated.entry["/etc/vpn-relay/fast.json"];
    expect(nextFast).toBeDefined();
    expect(nextFast).toContain("imported-hy2-user");
    expect(nextFast).toContain("new-rotated-token-value");
    expect(nextFast).not.toContain("00000000-0000-4000-8000-000000000099");

    const fastAfterRotate = nextFast!;
    const removed = buildAdoptedSubscriberApplyPatches({
      db,
      relayPairId: 1,
      config,
      secrets: rotated.secrets,
      onHostFiles: { "/etc/vpn-relay/fast.json": fastAfterRotate },
      mutation: {
        kind: "remove",
        subId: 1,
        token: "new-rotated-token-value",
        displayName: row.display_name,
      },
    });
    const afterDel = removed.entry["/etc/vpn-relay/fast.json"]!;
    expect(afterDel).toContain("imported-hy2-user");
    expect(afterDel).not.toContain("target-user");
  });
});