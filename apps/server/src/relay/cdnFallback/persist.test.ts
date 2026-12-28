import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../../db/migrate";
import { withDefaultRelayConfig } from "../defaults";
import { generateRelayPairSecrets } from "../keys";
import { encryptRelaySecrets } from "../relaySecretsCrypto";
import { relayPairConfigSchema } from "../types";
import { CdnDomainConflictError } from "./domains";
import {
  ensureCdnPortReservationsOnApply,
  mergeCdnFallbackPatch,
  prepareCdnFallbackForWrite,
} from "./persist";
import {
  CdnValidationError,
  validateDeliveryDomainForWrite,
  validateCdnXhttpPathForWrite,
} from "./validation";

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

  test("joining shared domain adopts owner provider and edge token", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const masterKey = new Uint8Array(32).fill(2);
    const ins = (label: string, host: string) =>
      Number(
        db
          .query(
            `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
             VALUES (?, ?, 22, 'root', ?, ?)`,
          )
          .run(label, host, new Uint8Array(1), new Uint8Array(1)).lastInsertRowid,
      );
    const exitId = ins("exit", "203.0.113.2");
    const e1 = ins("e1", "203.0.113.10");
    const e2 = ins("e2", "203.0.113.11");
    const ownerCfg = relayPairConfigSchema.parse(
      withDefaultRelayConfig({
        name: "owner",
        entryAddresses: { ipv4: "203.0.113.10" },
        exitAddresses: { ipv4: "203.0.113.2" },
        cdnFallback: {
          enabled: true,
          provider: "vk-cdn",
          deliveryDomain: "shared.example.com",
          xhttpPath: "/assets/v2/a",
          originLockdown: "enforced",
        },
      }),
    );
    const ownerSecrets = {
      ...(await generateRelayPairSecrets()),
      cdnEdgeTokenHex: "bb".repeat(32),
      cdnTier6VlessUuid: "11111111-1111-4111-8111-111111111111",
    };
    const encOwner = await encryptRelaySecrets(masterKey, ownerSecrets);
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES (10, 'owner', ?, ?, ?, ?, ?)`,
    ).run(e1, exitId, JSON.stringify(ownerCfg), encOwner.ciphertext, encOwner.nonce);

    const joinerSecrets = await generateRelayPairSecrets();
    const joinerEnc = await encryptRelaySecrets(masterKey, joinerSecrets);
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES (11, 'joiner', ?, ?, ?, ?, ?)`,
    ).run(
      e2,
      exitId,
      JSON.stringify(
        withDefaultRelayConfig({
          name: "joiner",
          entryAddresses: { ipv4: "203.0.113.11" },
          exitAddresses: { ipv4: "203.0.113.2" },
        }),
      ),
      joinerEnc.ciphertext,
      joinerEnc.nonce,
    );
    const prepared = prepareCdnFallbackForWrite({
      db,
      relayPairId: 11,
      entryProfileId: e2,
      exitProfileId: exitId,
      config: withDefaultRelayConfig({
        name: "joiner",
        entryAddresses: { ipv4: "203.0.113.11" },
        exitAddresses: { ipv4: "203.0.113.2" },
      }),
      secrets: joinerSecrets,
      patch: {
        enabled: true,
        deliveryDomain: "shared.example.com",
        xhttpPath: "/assets/v2/b",
        provider: "yandex-cdn",
      },
      ownerSecrets: { cdnEdgeTokenHex: ownerSecrets.cdnEdgeTokenHex },
    });
    expect(prepared.cdnFallback?.provider).toBe("vk-cdn");
    expect(prepared.cdnFallback?.originLockdown).toBe("enforced");
    expect(prepared.secrets.cdnEdgeTokenHex).toBe(ownerSecrets.cdnEdgeTokenHex);
    expect(prepared.secrets.cdnTier6VlessUuid).not.toBe(ownerSecrets.cdnTier6VlessUuid);
  });

  test("moving to fresh domain drops carried edge token and tier6 uuid", async () => {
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
    const existingCfg = relayPairConfigSchema.parse(
      withDefaultRelayConfig({
        name: "solo",
        entryAddresses: { ipv4: "203.0.113.1" },
        exitAddresses: { ipv4: "203.0.113.2" },
        cdnFallback: {
          enabled: true,
          deliveryDomain: "old.example.com",
          xhttpPath: "/assets/v2/old",
        },
      }),
    );
    const secrets = {
      ...(await generateRelayPairSecrets()),
      cdnEdgeTokenHex: "cc".repeat(32),
      cdnTier6VlessUuid: "22222222-2222-4222-8222-222222222222",
    };
    const prepared = prepareCdnFallbackForWrite({
      db,
      relayPairId: 1,
      entryProfileId: entryId,
      exitProfileId: exitId,
      config: existingCfg,
      secrets,
      patch: {
        deliveryDomain: "new.example.com",
        xhttpPath: "/assets/v2/new",
      },
    });
    expect(prepared.cdnFallback?.deliveryDomain).toBe("new.example.com");
    expect(prepared.secrets.cdnEdgeTokenHex).not.toBe("cc".repeat(32));
    expect(prepared.secrets.cdnTier6VlessUuid).not.toBe("22222222-2222-4222-8222-222222222222");
    expect(prepared.generated).toBe(true);
  });

  test("ensureCdnPortReservationsOnApply re-reserves missing rows for own configured ports", () => {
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
    const pairId = 7;
    const listenPort = 28_333;
    const cfg = relayPairConfigSchema.parse(
      withDefaultRelayConfig({
        name: "scoped",
        entryAddresses: { ipv4: "203.0.113.1" },
        exitAddresses: { ipv4: "203.0.113.2" },
        cdnFallback: {
          enabled: true,
          deliveryDomain: "edge.example.test",
          xhttpPath: "/assets/v2/x",
          scopedHostFiles: true,
          serviceName: "xray-cdn-p7",
          xrayCdnListenPort: listenPort,
        },
      }),
    );
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES (?, 'scoped', ?, ?, ?, ?, ?)`,
    ).run(pairId, entryId, exitId, JSON.stringify(cfg), new Uint8Array(1), new Uint8Array(2));

    const cf = cfg.cdnFallback!;
    expect(() => ensureCdnPortReservationsOnApply(db, exitId, pairId, cf)).not.toThrow();
    const rows = db
      .query<{ purpose: string; port: number }, [number]>(
        "SELECT purpose, port FROM host_port_allocations WHERE relay_pair_id = ? ORDER BY purpose",
      )
      .all(pairId);
    expect(rows.length).toBe(2);
    expect(rows.some((r) => r.port === listenPort)).toBe(true);
  });

  test("invalid domain throws CdnValidationError", async () => {
    const secrets = await generateRelayPairSecrets();
    expect(() =>
      prepareCdnFallbackForWrite({
        db: new Database(":memory:"),
        relayPairId: 1,
        entryProfileId: 1,
        exitProfileId: 2,
        config: withDefaultRelayConfig({ name: "x" }),
        secrets,
        patch: { enabled: true, deliveryDomain: "not a domain" },
      }),
    ).toThrow(CdnValidationError);
  });
});