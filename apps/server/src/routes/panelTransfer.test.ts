import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SESSION_COOKIE } from "../auth/cookie";
import { migrate } from "../db/migrate";
import { createApp } from "../index";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import {
  getPanelControlPlane,
  recordLastPromote,
  setPanelRole,
} from "../panel/controlPlaneDb";
import type { SshExecFn } from "../vpn/sshExec";
import { seedTestSession } from "../testHelpers/session";

const masterKey = new Uint8Array(32).fill(2);

function seedAuth(db: Database) {
  db.query("INSERT INTO users (username, password_hash) VALUES (?, ?)").run("admin", "hash");
  seedTestSession(db, { token: "session-token", userId: 1, expiresAt: Date.now() + 60_000 });
}

describe("panelTransfer routes", () => {
  let db: Database;
  let sshExec: SshExecFn;
  const headers = {
    Cookie: `${SESSION_COOKIE}=session-token`,
    "Content-Type": "application/json",
  };

  beforeEach(async () => {
    db = new Database(":memory:");
    migrate(db);
    seedAuth(db);
    const enc = await encryptVpnPassword(masterKey, "pw");
    db.query(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('srv', '198.51.100.5', 22, 'root', ?, ?)`,
    ).run(enc.ciphertext, enc.nonce);
    db.query(`UPDATE app_settings SET vpn_ssh_enabled = 1 WHERE id = 1`).run();

    sshExec = async ({ remoteScript }) => {
      if (remoteScript.includes("uname -sr")) {
        return { code: 0, stdout: "Linux\nroot\n", stderr: "" };
      }
      if (remoteScript.includes("df -Pm")) {
        return {
          code: 0,
          stdout: "fs 10000 1000 8000 12 /\n/dev/sda1 10000 1000 8000 12% /\n",
          stderr: "",
        };
      }
      if (remoteScript.includes("command -v bun")) {
        return {
          code: 0,
          stdout: "BUN=1\nNGINX=1\nSQLITE3=1\nGIT=1\nSYSTEMD=1\n",
          stderr: "",
        };
      }
      if (remoteScript.includes("HAS_UNIT=")) {
        return {
          code: 0,
          stdout: "HAS_UNIT=0\nHAS_SQLITE=0\nHAS_OPT=0\nSVC=\nREMOTE_INSTANCE=\nREMOTE_ROLE=\nREMOTE_EPOCH=\n",
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
  });

  test("GET status returns control plane fields", async () => {
    const app = createApp(db, { masterKey, databasePath: ":memory:" }, { panelTransfer: { sshExec } });
    const res = await app.request("/api/panel-transfer/status", {
      headers: { Cookie: headers.Cookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { role: string; epoch: number; instanceId: string };
    expect(body.role).toBe("primary");
    expect(body.epoch).toBe(1);
    expect(body.instanceId.length).toBeGreaterThan(5);
    expect((body as unknown as { standbyMirror: unknown }).standbyMirror).toBeNull();
    const extended = body as unknown as {
      standbyMirrors: unknown[];
      autoStandbyOnNewServer: boolean;
      autoStandby: { pendingProfileIds: unknown[] };
    };
    expect(extended.standbyMirrors).toEqual([]);
    expect(extended.autoStandbyOnNewServer).toBe(false);
    expect(extended.autoStandby.pendingProfileIds).toEqual([]);
  });

  test("POST preflight validates targetProfileId", async () => {
    const app = createApp(db, { masterKey, databasePath: ":memory:" }, { panelTransfer: { sshExec } });
    const bad = await app.request("/api/panel-transfer/preflight", {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(bad.status).toBe(400);

    const ok = await app.request("/api/panel-transfer/preflight", {
      method: "POST",
      headers,
      body: JSON.stringify({ targetProfileId: 1 }),
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });

  test("POST execute returns 409 when existing panel without strategy", async () => {
    sshExec = async ({ remoteScript }) => {
      if (remoteScript.includes("HAS_UNIT=")) {
        return {
          code: 0,
          stdout: "HAS_UNIT=1\nHAS_SQLITE=1\nHAS_OPT=0\nSVC=active\nREMOTE_INSTANCE=x\nREMOTE_ROLE=primary\nREMOTE_EPOCH=9\n",
          stderr: "",
        };
      }
      return { code: 0, stdout: "Linux\nroot\n", stderr: "" };
    };
    const app = createApp(db, { masterKey, databasePath: ":memory:" }, { panelTransfer: { sshExec } });
    const res = await app.request("/api/panel-transfer/execute", {
      method: "POST",
      headers,
      body: JSON.stringify({ targetProfileId: 1 }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("EXISTING_PANEL_DETECTED");
  });

  test("GET status omits lastPromote success on standby", async () => {
    const row = getPanelControlPlane(db);
    recordLastPromote(db, {
      at: new Date().toISOString(),
      jobId: "job-hidden",
      durationMs: 1,
      steps: [],
      panelInstanceId: row.instance_id,
      panelEpoch: row.epoch,
      status: "ok",
      result: {},
    });
    setPanelRole(db, { role: "standby", standbySourceUrl: "https://p/" });
    const app = createApp(db, { masterKey, databasePath: ":memory:" }, { panelTransfer: { sshExec } });
    const res = await app.request("/api/panel-transfer/status", {
      headers: { Cookie: headers.Cookie },
    });
    const body = (await res.json()) as { lastPromote: unknown };
    expect(body.lastPromote).toBeNull();
  });

  test("POST last-promote dismiss clears stored promote", async () => {
    const row = getPanelControlPlane(db);
    setPanelRole(db, { role: "standby", standbySourceUrl: "https://p/" });
    recordLastPromote(db, {
      at: new Date().toISOString(),
      jobId: "job-dismiss",
      durationMs: 1,
      steps: [],
      panelInstanceId: row.instance_id,
      panelEpoch: getPanelControlPlane(db).epoch,
      status: "fail",
      result: { error: "nope" },
    });
    const app = createApp(db, { masterKey, databasePath: ":memory:" }, { panelTransfer: { sshExec } });
    const dismiss = await app.request("/api/panel-transfer/last-promote/dismiss", {
      method: "POST",
      headers,
      body: JSON.stringify({ jobId: "job-dismiss" }),
    });
    expect(dismiss.status).toBe(200);
    const status = await app.request("/api/panel-transfer/status", {
      headers: { Cookie: headers.Cookie },
    });
    const body = (await status.json()) as { lastPromote: unknown };
    expect(body.lastPromote).toBeNull();
  });

  test("GET status exposes activeJob while promote is running", async () => {
    setPanelRole(db, { role: "standby", standbySourceUrl: "https://198.51.100.5:2053/p/" });
    const app = createApp(db, { masterKey, databasePath: ":memory:" }, { panelTransfer: { sshExec } });
    const promote = await app.request("/api/panel-transfer/promote", {
      method: "POST",
      headers,
      body: "{}",
    });
    expect(promote.status).toBe(202);
    const status = await app.request("/api/panel-transfer/status", {
      headers: { Cookie: headers.Cookie },
    });
    const body = (await status.json()) as { activeJob: { id: string; kind: string } | null };
    expect(body.activeJob?.kind).toBe("promote");
    expect(body.activeJob?.id).toMatch(/^ptj_/);
  });
});