import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { migrate } from "../db/migrate";
import {
  checkProfileServerStatus,
  defaultSshReachabilityCheck,
  type SshReachabilityCheckFn,
} from "./serverReachabilityProbe";

const masterKey = new Uint8Array(randomBytes(32));
const dbs: Database[] = [];

function createDb(): Database {
  const db = new Database(":memory:");
  migrate(db);
  dbs.push(db);
  return db;
}

afterEach(() => {
  while (dbs.length > 0) {
    dbs.pop()!.close();
  }
});

describe("serverReachabilityProbe", () => {
  test("marks server online and persists latency and checkedAt on successful SSH check", async () => {
    const db = createDb();
    const { ciphertext, nonce } = await encryptVpnPassword(masterKey, "s3cr3t");
    const inserted = db
      .query(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('DE-1', '198.51.100.10', 2222, 'root', ?, ?)`,
      )
      .run(ciphertext, nonce);
    const id = Number(inserted.lastInsertRowid);

    let capturedArgs: Parameters<SshReachabilityCheckFn>[0] | null = null;
    const checker: SshReachabilityCheckFn = async (args) => {
      capturedArgs = args;
      return { reachable: true, latencyMs: 37 };
    };

    const res = await checkProfileServerStatus({ db, masterKey, profileId: id, checker });
    expect(res).not.toBeNull();
    expect(res!.reachable).toBe(true);
    expect(res!.latencyMs).toBe(37);
    expect(res!.error).toBeUndefined();
    expect(Date.parse(res!.checkedAt)).not.toBeNaN();

    expect(capturedArgs).toMatchObject({
      host: "198.51.100.10",
      port: 2222,
      user: "root",
      credential: { kind: "password", password: "s3cr3t" },
    });

    const row = db
      .query<
        {
          server_status: string;
          server_latency_ms: number | null;
          server_status_error: string | null;
          server_status_checked_at: string | null;
        },
        [number]
      >(
        "SELECT server_status, server_latency_ms, server_status_error, server_status_checked_at FROM vpn_profiles WHERE id = ?",
      )
      .get(id)!;

    expect(row.server_status).toBe("online");
    expect(row.server_latency_ms).toBe(37);
    expect(row.server_status_error).toBeNull();
    expect(row.server_status_checked_at).toBe(res!.checkedAt);
  });

  test("marks server unreachable and persists error when SSH check fails", async () => {
    const db = createDb();
    const { ciphertext, nonce } = await encryptVpnPassword(masterKey, "badpass");
    const inserted = db
      .query(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('RU-1', '198.51.100.20', 22, 'root', ?, ?)`,
      )
      .run(ciphertext, nonce);
    const id = Number(inserted.lastInsertRowid);

    const checker: SshReachabilityCheckFn = async () => ({
      reachable: false,
      error: "All configured authentication methods failed",
    });

    const res = await checkProfileServerStatus({ db, masterKey, profileId: id, checker });
    expect(res).not.toBeNull();
    expect(res!.reachable).toBe(false);
    expect(res!.latencyMs).toBeUndefined();
    expect(res!.error).toBe("All configured authentication methods failed");

    const row = db
      .query<
        {
          server_status: string;
          server_latency_ms: number | null;
          server_status_error: string | null;
        },
        [number]
      >("SELECT server_status, server_latency_ms, server_status_error FROM vpn_profiles WHERE id = ?")
      .get(id)!;

    expect(row.server_status).toBe("unreachable");
    expect(row.server_latency_ms).toBeNull();
    expect(row.server_status_error).toBe("All configured authentication methods failed");
  });

  test("returns null for missing profileId", async () => {
    const db = createDb();
    const res = await checkProfileServerStatus({ db, masterKey, profileId: 999 });
    expect(res).toBeNull();
  });

  test("defaultSshReachabilityCheck returns unreachable on connection refused", async () => {
    const outcome = await defaultSshReachabilityCheck({
      host: "127.0.0.1",
      port: 1,
      user: "root",
      credential: { kind: "password", password: "pw" },
      timeoutMs: 1500,
    });
    expect(outcome.reachable).toBe(false);
    expect(typeof outcome.error).toBe("string");
    expect((outcome.error ?? "").length).toBeGreaterThan(0);
  });

  describe("retry policy", () => {
    async function insertProfile(db: Database): Promise<number> {
      const { ciphertext, nonce } = await encryptVpnPassword(masterKey, "pw");
      const res = db
        .query(
          `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
           VALUES ('R-1', '198.51.100.20', 22, 'root', ?, ?)`,
        )
        .run(ciphertext, nonce);
      return Number(res.lastInsertRowid);
    }
    const noSleep = async () => {};

    test("retries transient timeout and succeeds", async () => {
      const db = createDb();
      const id = await insertProfile(db);
      let calls = 0;
      const checker: SshReachabilityCheckFn = async () => {
        calls++;
        return calls < 3
          ? { reachable: false, error: "SSH connection timed out after 9000ms" }
          : { reachable: true, latencyMs: 50 };
      };
      const res = await checkProfileServerStatus({ db, masterKey, profileId: id, checker, sleep: noSleep });
      expect(calls).toBe(3);
      expect(res!.reachable).toBe(true);
      expect(res!.latencyMs).toBe(50);
    });

    test("reports last error after retries are exhausted", async () => {
      const db = createDb();
      const id = await insertProfile(db);
      let calls = 0;
      const delays: number[] = [];
      const checker: SshReachabilityCheckFn = async () => {
        calls++;
        return { reachable: false, error: "connect ETIMEDOUT" };
      };
      const res = await checkProfileServerStatus({
        db,
        masterKey,
        profileId: id,
        checker,
        sleep: async (ms) => {
          delays.push(ms);
        },
      });
      expect(calls).toBe(3);
      expect(delays).toEqual([450, 450]);
      expect(res!.reachable).toBe(false);
      expect(res!.error).toBe("connect ETIMEDOUT");
    });

    test("does not retry on authentication failure", async () => {
      const db = createDb();
      const id = await insertProfile(db);
      let calls = 0;
      const checker: SshReachabilityCheckFn = async () => {
        calls++;
        return { reachable: false, error: "All configured authentication methods failed" };
      };
      const res = await checkProfileServerStatus({ db, masterKey, profileId: id, checker, sleep: noSleep });
      expect(calls).toBe(1);
      expect(res!.reachable).toBe(false);
    });

    test("uses 9000ms per-attempt timeout by default", async () => {
      const db = createDb();
      const id = await insertProfile(db);
      let timeout = 0;
      const checker: SshReachabilityCheckFn = async (args) => {
        timeout = args.timeoutMs;
        return { reachable: true, latencyMs: 1 };
      };
      await checkProfileServerStatus({ db, masterKey, profileId: id, checker });
      expect(timeout).toBe(9000);
    });
  });
});
