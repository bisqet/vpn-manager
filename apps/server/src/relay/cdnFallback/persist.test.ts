import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../../db/migrate";
import { withDefaultRelayConfig } from "../defaults";
import { generateRelayPairSecrets } from "../keys";
import { encryptRelaySecrets } from "../relaySecretsCrypto";
import { relayPairConfigSchema } from "../types";
import { CdnDomainConflictError } from "./domains";
import { mergeCdnFallbackPatch } from "./persist";
import { validateDeliveryDomainForWrite, validateCdnXhttpPathForWrite } from "./validation";

describe("cdn fallback persist", () => {
  test("mergeCdnFallbackPatch keeps stored fields and null disables only enabled", () => {
    const existing = mergeCdnFallbackPatch(
      { enabled: true, deliveryDomain: "cdn.example.com", xhttpPath: "/assets/v2/aa", provider: "vk-cdn" },
      { originLockdown: "enforced" },
    );
    expect(existing?.deliveryDomain).toBe("cdn.example.com");
    expect(existing?.originLockdown).toBe("enforced");
    const disabled = mergeCdnFallbackPatch(existing, null);
    expect(disabled?.enabled).toBe(false);
    expect(disabled?.deliveryDomain).toBe("cdn.example.com");
  });

  test("validation rejects bad domain and path", () => {
    expect(validateDeliveryDomainForWrite("https://bad.example.com").ok).toBe(false);
    expect(validateCdnXhttpPathForWrite("/").ok).toBe(false);
    expect(validateCdnXhttpPathForWrite("/assets/v2/ok").ok).toBe(true);
  });

  test("conflict when domain used on another exit", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const masterKey = new Uint8Array(32).fill(9);
    const ins = (label: string, host: string) =>
      Number(
        db
          .query(
            `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
             VALUES (?, ?, 22, 'root', ?, ?)`,
          )
          .run(label, host, new Uint8Array(1), new Uint8Array(1)).lastInsertRowid,
      );
    const e1 = ins("e1", "203.0.113.1");
    const x1 = ins("x1", "203.0.113.2");
    const e2 = ins("e2", "203.0.113.3");
    const x2 = ins("x2", "203.0.113.4");
    const cfg = relayPairConfigSchema.parse(
      withDefaultRelayConfig({
        name: "p1",
        entryAddresses: { ipv4: "203.0.113.1" },
        exitAddresses: { ipv4: "203.0.113.2" },
        cdnFallback: {
          enabled: true,
          deliveryDomain: "shared.example.com",
          xhttpPath: "/assets/v2/a",
        },
      }),
    );
    const secrets = await generateRelayPairSecrets();
    const enc = await encryptRelaySecrets(masterKey, secrets);
    db.query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES ('p1', ?, ?, ?, ?, ?)`,
    ).run(e1, x1, JSON.stringify(cfg), enc.ciphertext, enc.nonce);

    const { prepareCdnFallbackForWrite } = await import("./persist");
    const secrets2 = await generateRelayPairSecrets();
    try {
      prepareCdnFallbackForWrite({
        db,
        relayPairId: 99,
        entryProfileId: e2,
        exitProfileId: x2,
        config: withDefaultRelayConfig({
          name: "p2",
          entryAddresses: { ipv4: "203.0.113.3" },
          exitAddresses: { ipv4: "203.0.113.4" },
        }),
        secrets: secrets2,
        patch: {
          enabled: true,
          deliveryDomain: "shared.example.com",
          xhttpPath: "/assets/v2/b",
        },
      });
      expect(true).toBe(false);
    } catch (e) {
      expect(e).toBeInstanceOf(CdnDomainConflictError);
    }
  });
});