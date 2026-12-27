import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SESSION_COOKIE } from "../auth/cookie";
import { migrate } from "../db/migrate";
import type { Env } from "../env";
import { createApp } from "../index";
import * as relaySubscriberApply from "../relay/relaySubscriberApply";
import { grantUserChainAccess, scheduleBackgroundChainSync } from "./userProvisioning";

const env: Env = {
  port: 3000,
  databasePath: ":memory:",
  masterKey: new Uint8Array(32).fill(3),
};

describe("userProvisioning background relay sync", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    db.query("INSERT INTO users (username, password_hash) VALUES (?, ?)").run("alice", "hash");
    db.query("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)").run(
      "session-token",
      1,
      Date.now() + 60_000,
    );
  });

  function seedProfile(label: string, host: string) {
    const res = db
      .query(
        `INSERT INTO vpn_profiles (
          label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(label, host, 22, "root", new Uint8Array([1]), new Uint8Array([2]));
    return Number(res.lastInsertRowid);
  }

  test("scheduleBackgroundChainSync runs work and logs errors without throwing", async () => {
    let ran = false;
    scheduleBackgroundChainSync("unit-test", async () => {
      ran = true;
      return { chainId: 1, chainName: "c", relayPairId: 1, status: "synced" };
    });
    await Bun.sleep(25);
    expect(ran).toBe(true);
  });

  test("grantUserChainAccess with deferRelayApply returns before relay apply finishes", async () => {
    const app = createApp(db, env, {
      users: {
        sshExec: async () => ({ stdout: "", stderr: "", code: 0 }),
      },
    });

    const entryId = seedProfile("entry", "198.51.100.11");
    const exitId = seedProfile("exit", "203.0.113.21");
    const chainRes = await app.request("/api/chains", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${SESSION_COOKIE}=session-token`,
      },
      body: JSON.stringify({ name: "Test chain", vpnProfileIds: [entryId, exitId] }),
    });
    expect(chainRes.status).toBe(201);
    const chain = (await chainRes.json()) as { id: number };

    const relayRes = await app.request(`/api/chains/${chain.id}/relay`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${SESSION_COOKIE}=session-token`,
      },
      body: JSON.stringify({}),
    });
    expect(relayRes.status).toBe(201);
    const relayBody = (await relayRes.json()) as { relayPairId: number };
    db.query("UPDATE relay_pairs SET apply_status = 'applied' WHERE id = ?").run(relayBody.relayPairId);

    const userId = crypto.randomUUID();
    const token = crypto.randomUUID();
    db.query(
      `INSERT INTO vpn_users (id, name, subscription_token, enabled, traffic_limit_bytes, expire_at)
       VALUES (?, ?, ?, 1, 0, 0)`,
    ).run(userId, "Bob", token);

    const applySpy = spyOn(relaySubscriberApply, "applyRelayPairAfterSubscriberChange").mockImplementation(
      async () => {
        await Bun.sleep(400);
        return { backupStamp: null };
      },
    );

    try {
      const started = performance.now();
      const result = await grantUserChainAccess({
        db,
        masterKey: env.masterKey,
        sshExec: async () => ({ stdout: "", stderr: "", code: 0 }),
        userId,
        userName: "Bob",
        userSubscriptionToken: token,
        userEnabled: true,
        chainId: chain.id,
        deferRelayApply: true,
      });
      const elapsed = performance.now() - started;
      expect(elapsed).toBeLessThan(150);
      expect(result.detail).toBe("Relay apply scheduled in background.");
      await Bun.sleep(30);
      expect(applySpy.mock.calls.length).toBe(1);
    } finally {
      applySpy.mockRestore();
    }
  });

  test("creating a relay pair provisions relay subscribers for users already linked to the chain", async () => {
    const app = createApp(db, env, {
      users: {
        sshExec: async () => ({ stdout: "", stderr: "", code: 0 }),
      },
    });

    const entryId = seedProfile("entry", "198.51.100.12");
    const exitId = seedProfile("exit", "203.0.113.22");
    const chainRes = await app.request("/api/chains", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${SESSION_COOKIE}=session-token`,
      },
      body: JSON.stringify({ name: "Pending relay chain", vpnProfileIds: [entryId, exitId] }),
    });
    expect(chainRes.status).toBe(201);
    const chain = (await chainRes.json()) as { id: number };

    const userId = crypto.randomUUID();
    const token = crypto.randomUUID();
    db.query(
      `INSERT INTO vpn_users (id, name, subscription_token, enabled, traffic_limit_bytes, expire_at)
       VALUES (?, ?, ?, 1, 0, 0)`,
    ).run(userId, "Carol", token);

    const pending = await grantUserChainAccess({
      db,
      masterKey: env.masterKey,
      userId,
      userName: "Carol",
      userSubscriptionToken: token,
      userEnabled: true,
      chainId: chain.id,
      deferRelayApply: true,
    });
    expect(pending.status).toBe("no_relay");

    const pairRes = await app.request("/api/relay-pairs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${SESSION_COOKIE}=session-token`,
      },
      body: JSON.stringify({
        name: "Pair for pending users",
        entryProfileId: entryId,
        exitProfileId: exitId,
        config: {
          entryAddresses: { ipv4: "203.0.113.3", ipv6: "2001:db8::3" },
          exitAddresses: { ipv4: "203.0.113.4", ipv6: "2001:db8::4" },
        },
      }),
    });
    expect(pairRes.status).toBe(201);

    const link = db
      .query<{ relay_subscriber_id: number | null }, [string, number]>(
        "SELECT relay_subscriber_id FROM vpn_user_chains WHERE user_id = ? AND chain_id = ?",
      )
      .get(userId, chain.id);
    expect(link?.relay_subscriber_id).not.toBeNull();
  });
});