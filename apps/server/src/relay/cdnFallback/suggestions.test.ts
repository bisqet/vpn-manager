import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../../db/migrate";
import { withDefaultRelayConfig } from "../defaults";
import { relayPairConfigSchema } from "../types";
import { buildCdnDomainsResponse } from "./suggestions";

describe("cdn domain suggestions", () => {
  test("excludes domain when only the requesting pair uses it (including skipNginxOrigin)", () => {
    const db = new Database(":memory:");
    migrate(db);
    const exitId = Number(
      db
        .query(
          `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
           VALUES ('exit', '203.0.113.2', 22, 'root', ?, ?)`,
        )
        .run(new Uint8Array(1), new Uint8Array(1)).lastInsertRowid,
    );
    const entryId = Number(
      db
        .query(
          `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
           VALUES ('entry', '203.0.113.1', 22, 'root', ?, ?)`,
        )
        .run(new Uint8Array(1), new Uint8Array(1)).lastInsertRowid,
    );
    const config = relayPairConfigSchema.parse(
      withDefaultRelayConfig({
        name: "solo",
        entryAddresses: { ipv4: "203.0.113.1" },
        exitAddresses: { ipv4: "203.0.113.2" },
        cdnFallback: {
          enabled: true,
          deliveryDomain: "solo.example.test",
          xhttpPath: "/assets/v2/solo",
          skipNginxOrigin: true,
        },
      }),
    );
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES (42, 'solo', ?, ?, ?, ?, ?)`,
    ).run(entryId, exitId, JSON.stringify(config), new Uint8Array(1), new Uint8Array(2));

    const res = buildCdnDomainsResponse(db, exitId, entryId);
    expect(res.domainsOnExit.some((d) => d.domain === "solo.example.test")).toBe(false);
  });
});