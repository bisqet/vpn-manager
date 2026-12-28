import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrateTestDatabase } from "../db/testDatabase";
import { insertVpnUserWithToken } from "../db/vpnUserTokens";
import { insertRelaySubscriber } from "../db/relaySubscriberSecrets";
import { setPanelRole } from "../panel/controlPlaneDb";
import { renderUnifiedUserSubscription } from "./unifiedSubscription";
import {
  grantUserChainAccess,
  updateUserEnabledOnChains,
  type ChainSyncResult,
} from "./userProvisioning";
import * as userProvisioning from "./userProvisioning";
import {
  getLimitDeployBackoffForTests,
  reconcileUserLimits,
  resetUserLimitEnforcementStateForTests,
  setLimitDeployBackoffForTests,
  userLimitBlockReason,
} from "./userLimitEnforcement";
import { relayPairConfigSchema } from "../relay/types";
import { generateRelayPairSecrets } from "../relay/keys";
import { encryptRelaySecrets } from "../relay/relaySecretsCrypto";

const masterKey = new Uint8Array(32).fill(9);
const TEST_RELAY_PAIR_CONFIG = relayPairConfigSchema.parse({
  name: "pair-1",
  entryAddresses: { ipv4: "192.0.2.10" },
  exitAddresses: { ipv4: "192.0.2.20", tlsName: "sub.example.test" },
});

async function seedLinkedUserPair(db: Database) {
  db.query(
    `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
     VALUES (1, 'entry', '192.0.2.10', 22, 'root', x'01', x'02'),
            (2, 'exit', '192.0.2.20', 22, 'root', x'01', x'02')`,
  ).run();
  db.query("INSERT INTO chains (id, name) VALUES (1, 'Chain')").run();
  db.query(
    "INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (1, 0, 1), (1, 1, 2)",
  ).run();
  const secrets = await generateRelayPairSecrets();
  const enc = await encryptRelaySecrets(masterKey, secrets);
  db.query(
    `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, apply_status)
     VALUES (1, 'pair', 1, 2, ?, ?, ?, 'applied')`,
  ).run(JSON.stringify(TEST_RELAY_PAIR_CONFIG), enc.ciphertext, enc.nonce);

  const token = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const subId = insertRelaySubscriber(db, {
    relayPairId: 1,
    displayName: "User",
    token,
    linksB64Lines: "",
    xrayJson: "{}",
    singboxJson: "{}",
    clashJson: null,
    disabled: 0,
  });
  const userId = "user-1";
  insertVpnUserWithToken(db, {
    id: userId,
    name: "User",
    subscriptionToken: token,
    enabled: true,
  });
  db.query(
    `INSERT INTO vpn_user_chains (user_id, chain_id, relay_subscriber_id) VALUES (?, 1, ?)`,
  ).run(userId, subId);
  return { userId, subId, token };
}

function subRow(db: Database, subId: number) {
  return db
    .query<{ disabled: number; limit_sync_pending: number }, [number]>(
      "SELECT disabled, limit_sync_pending FROM relay_subscribers WHERE id = ?",
    )
    .get(subId)!;
}

function userLimitRow(db: Database, userId: string) {
  return db
    .query<{ limit_blocked: number; enabled: number }, [string]>(
      "SELECT limit_blocked, enabled FROM vpn_users WHERE id = ?",
    )
    .get(userId)!;
}

describe("userLimitBlockReason", () => {
  test("detects expiry and over-limit", () => {
    const now = 1_700_000_000;
    expect(
      userLimitBlockReason({ expire_at: now - 1, traffic_limit_bytes: 0, upload_bytes: 0, download_bytes: 0 }, now),
    ).toBe("expired");
    expect(
      userLimitBlockReason(
        { expire_at: 0, traffic_limit_bytes: 100, upload_bytes: 60, download_bytes: 40 },
        now,
      ),
    ).toBe("over_limit");
    expect(
      userLimitBlockReason(
        { expire_at: 0, traffic_limit_bytes: 100, upload_bytes: 10, download_bytes: 10 },
        now,
      ),
    ).toBeNull();
  });
});

describe("reconcileUserLimits", () => {
  let db: Database;
  let userId: string;
  let subId: number;
  let syncSpy: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    resetUserLimitEnforcementStateForTests();
    db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrateTestDatabase(db, masterKey);
    ({ userId, subId } = await seedLinkedUserPair(db));
    syncSpy = spyOn(userProvisioning, "syncRelayPairMutation").mockImplementation(async () => ({
      chainId: 1,
      chainName: "Chain",
      relayPairId: 1,
      status: "synced",
    }));
  });

  afterEach(() => {
    syncSpy.mockRestore();
  });

  test("expiry transition disables subscribers and deploys once; second reconcile is noop", async () => {
    const now = Math.floor(Date.now() / 1000);
    db.query("UPDATE vpn_users SET expire_at = ? WHERE id = ?").run(now - 60, userId);

    await reconcileUserLimits({ db, masterKey, sshExec: async () => ({ code: 0, stdout: "", stderr: "" }) });

    expect(userLimitRow(db, userId).limit_blocked).toBe(1);
    expect(subRow(db, subId)).toEqual({ disabled: 1, limit_sync_pending: 0 });
    expect(syncSpy.mock.calls.length).toBe(1);

    syncSpy.mockClear();
    await reconcileUserLimits({ db, masterKey, sshExec: async () => ({ code: 0, stdout: "", stderr: "" }) });
    expect(syncSpy.mock.calls.length).toBe(0);
  });

  test("over-limit transition blocks and deploys", async () => {
    db.query(
      "UPDATE vpn_users SET traffic_limit_bytes = 100, upload_bytes = 80, download_bytes = 30 WHERE id = ?",
    ).run(userId);

    await reconcileUserLimits({ db, masterKey, sshExec: async () => ({ code: 0, stdout: "", stderr: "" }) });

    expect(userLimitRow(db, userId).limit_blocked).toBe(1);
    expect(subRow(db, subId).disabled).toBe(1);
    expect(syncSpy.mock.calls.length).toBe(1);
  });

  test("raising traffic limit re-enables subscribers", async () => {
    db.query(
      "UPDATE vpn_users SET traffic_limit_bytes = 100, upload_bytes = 100, download_bytes = 0, limit_blocked = 1 WHERE id = ?",
    ).run(userId);
    db.query("UPDATE relay_subscribers SET disabled = 1, limit_sync_pending = 0 WHERE id = ?").run(subId);

    db.query("UPDATE vpn_users SET traffic_limit_bytes = 500 WHERE id = ?").run(userId);

    await reconcileUserLimits({ db, masterKey, sshExec: async () => ({ code: 0, stdout: "", stderr: "" }) });

    expect(userLimitRow(db, userId).limit_blocked).toBe(0);
    expect(subRow(db, subId).disabled).toBe(0);
    expect(syncSpy.mock.calls.length).toBe(1);
  });

  test("resetting usage via traffic counters re-enables after over-limit", async () => {
    db.query(
      "UPDATE vpn_users SET traffic_limit_bytes = 100, upload_bytes = 100, download_bytes = 0, limit_blocked = 1 WHERE id = ?",
    ).run(userId);
    db.query("UPDATE relay_subscribers SET disabled = 1 WHERE id = ?").run(subId);

    db.query("UPDATE vpn_users SET upload_bytes = 0, download_bytes = 0 WHERE id = ?").run(userId);

    await reconcileUserLimits({ db, masterKey, sshExec: async () => ({ code: 0, stdout: "", stderr: "" }) });

    expect(userLimitRow(db, userId).limit_blocked).toBe(0);
    expect(subRow(db, subId).disabled).toBe(0);
  });

  test("operator-disabled user stays disabled after limits clear", async () => {
    db.query(
      "UPDATE vpn_users SET enabled = 0, expire_at = 1, limit_blocked = 1 WHERE id = ?",
    ).run(userId);
    db.query("UPDATE relay_subscribers SET disabled = 1 WHERE id = ?").run(subId);

    db.query("UPDATE vpn_users SET expire_at = 0 WHERE id = ?").run(userId);

    await reconcileUserLimits({ db, masterKey, sshExec: async () => ({ code: 0, stdout: "", stderr: "" }) });

    expect(userLimitRow(db, userId).limit_blocked).toBe(0);
    expect(subRow(db, subId).disabled).toBe(1);
    expect(syncSpy.mock.calls.length).toBe(0);
  });

  test("failed deploy stays pending and sets backoff; succeeds after backoff expires", async () => {
    const now = Math.floor(Date.now() / 1000);
    db.query("UPDATE vpn_users SET expire_at = ? WHERE id = ?").run(now - 10, userId);

    syncSpy.mockImplementation(async () => ({
      chainId: 1,
      chainName: "Chain",
      relayPairId: 1,
      status: "error",
      detail: "boom",
    }));

    await reconcileUserLimits({ db, masterKey, sshExec: async () => ({ code: 0, stdout: "", stderr: "" }) });
    expect(subRow(db, subId).limit_sync_pending).toBe(1);
    expect(getLimitDeployBackoffForTests(subId)).toBeGreaterThan(Date.now());

    syncSpy.mockClear();
    setLimitDeployBackoffForTests(subId, Date.now() - 1);
    syncSpy.mockImplementation(async () => ({
      chainId: 1,
      chainName: "Chain",
      relayPairId: 1,
      status: "synced",
    }));

    await reconcileUserLimits({ db, masterKey, sshExec: async () => ({ code: 0, stdout: "", stderr: "" }) });
    expect(subRow(db, subId).limit_sync_pending).toBe(0);
    expect(syncSpy.mock.calls.length).toBe(1);
  });

  test("standby panel is a no-op", async () => {
    setPanelRole(db, { role: "standby", standbySourceUrl: "https://panel.example.test/" });
    db.query("UPDATE vpn_users SET expire_at = 1 WHERE id = ?").run(userId);

    await reconcileUserLimits({ db, masterKey, sshExec: async () => ({ code: 0, stdout: "", stderr: "" }) });

    expect(userLimitRow(db, userId).limit_blocked).toBe(0);
    expect(syncSpy.mock.calls.length).toBe(0);
  });

  test("user without limits causes no relay deploy", async () => {
    await reconcileUserLimits({ db, masterKey, sshExec: async () => ({ code: 0, stdout: "", stderr: "" }) });
    expect(syncSpy.mock.calls.length).toBe(0);
  });
});

describe("provisioning respects limit enforcement", () => {
  beforeEach(() => {
    resetUserLimitEnforcementStateForTests();
  });

  test("enabling an expired user does not enable subscribers", async () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrateTestDatabase(db, masterKey);
    const { userId, subId } = await seedLinkedUserPair(db);
    const now = Math.floor(Date.now() / 1000);
    db.query("UPDATE vpn_users SET enabled = 0, expire_at = ? WHERE id = ?").run(now - 5, userId);
    db.query("UPDATE relay_subscribers SET disabled = 1 WHERE id = ?").run(subId);

    const syncSpy = spyOn(userProvisioning, "syncRelayPairMutation").mockResolvedValue({
      chainId: 1,
      chainName: "Chain",
      relayPairId: 1,
      status: "synced",
    });

    try {
      await updateUserEnabledOnChains({
        db,
        masterKey,
        sshExec: async () => ({ code: 0, stdout: "", stderr: "" }),
        userId,
        enabled: true,
      });
      expect(userLimitRow(db, userId).limit_blocked).toBe(1);
      expect(subRow(db, subId).disabled).toBe(1);
    } finally {
      syncSpy.mockRestore();
    }
  });

  test("granting a chain to an expired user creates a disabled subscriber with traffic caps copied", async () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrateTestDatabase(db, masterKey);
    db.query(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (1, 'entry', '192.0.2.10', 22, 'root', x'01', x'02'),
              (2, 'exit', '192.0.2.20', 22, 'root', x'01', x'02')`,
    ).run();
    db.query("INSERT INTO chains (id, name) VALUES (2, 'Other')").run();
    db.query(
      "INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (2, 0, 1), (2, 1, 2)",
    ).run();
    const secrets = await generateRelayPairSecrets();
    const enc = await encryptRelaySecrets(masterKey, secrets);
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, apply_status)
       VALUES (2, 'pair2', 1, 2, ?, ?, ?, 'applied')`,
    ).run(JSON.stringify(TEST_RELAY_PAIR_CONFIG), enc.ciphertext, enc.nonce);

    const userId = crypto.randomUUID();
    const subToken = crypto.randomUUID();
    const now = Math.floor(Date.now() / 1000);
    insertVpnUserWithToken(db, {
      id: userId,
      name: "Expired",
      subscriptionToken: subToken,
      enabled: true,
      trafficLimitBytes: 50_000,
      expireAt: now - 100,
    });

    const syncSpy = spyOn(userProvisioning, "syncRelayPairMutation").mockResolvedValue({
      chainId: 2,
      chainName: "Other",
      relayPairId: 2,
      status: "synced",
    } as ChainSyncResult);

    try {
      await grantUserChainAccess({
        db,
        masterKey,
        sshExec: async () => ({ code: 0, stdout: "", stderr: "" }),
        userId,
        userName: "Expired",
        userSubscriptionToken: subToken,
        userEnabled: true,
        chainId: 2,
        deferRelayApply: true,
      });

      expect(userLimitRow(db, userId).limit_blocked).toBe(1);
      const link = db
        .query<{ relay_subscriber_id: number }, [string]>(
          "SELECT relay_subscriber_id FROM vpn_user_chains WHERE user_id = ? AND chain_id = 2",
        )
        .get(userId)!;
      const meta = db
        .query<
          { disabled: number; traffic_total: number; traffic_expire: number },
          [number]
        >(
          "SELECT disabled, traffic_total, traffic_expire FROM relay_subscribers WHERE id = ?",
        )
        .get(link.relay_subscriber_id)!;
      expect(meta.disabled).toBe(1);
      expect(meta.traffic_total).toBe(50_000);
      expect(meta.traffic_expire).toBe(now - 100);
    } finally {
      syncSpy.mockRestore();
    }
  });
});

describe("unified subscription and limits", () => {
  test("returns null for expired and over-limit users", async () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrateTestDatabase(db, masterKey);
    const token = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    const now = Math.floor(Date.now() / 1000);
    insertVpnUserWithToken(db, {
      id: "u-exp",
      name: "Expired",
      subscriptionToken: token,
      enabled: true,
      expireAt: now - 1,
    });

    let result = await renderUnifiedUserSubscription({ db, masterKey, token });
    expect(result).toBeNull();

    db.query(
      "UPDATE vpn_users SET expire_at = 0, traffic_limit_bytes = 10, upload_bytes = 10, download_bytes = 0 WHERE id = 'u-exp'",
    ).run();
    result = await renderUnifiedUserSubscription({ db, masterKey, token });
    expect(result).toBeNull();
  });
});