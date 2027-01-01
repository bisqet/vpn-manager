import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as panelRemoteFence from "../panel/panelRemoteFence";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { hashPassword } from "../auth/password";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { createApp } from "../index";
import { migrate } from "../db/migrate";
import type { SshExecFn } from "../vpn/sshExec";

const masterKey = new Uint8Array(randomBytes(32));
const dbs: Database[] = [];

async function setupAuthedApp(sshExec: SshExecFn) {
  const db = new Database(":memory:");
  migrate(db);
  dbs.push(db);
  const hash = await hashPassword("admin-pass-123");
  db.query("INSERT INTO users (username, password_hash) VALUES ('admin', ?)").run(hash);
  const { ciphertext, nonce } = await encryptVpnPassword(masterKey, "test-ssh-password");
  db.query(
    `INSERT INTO vpn_profiles (
      label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce,
      ssh_auth_method, panel_hostname
    ) VALUES ('srv', '203.0.113.5', 22, 'root', ?, ?, 'password', '203.0.113.5')`,
  ).run(ciphertext, nonce);

  const app = createApp(db, { masterKey }, { profiles: { sshExec } });
  const loginRes = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "admin-pass-123" }),
  });
  const cookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0]!;
  return { app, cookie };
}

afterEach(() => {
  while (dbs.length > 0) dbs.pop()!.close();
});

describe("servers host-netheal routes", () => {
  test("POST apply runs installer over SSH and returns structured result", async () => {
    spyOn(panelRemoteFence, "assertCanMutateProfile").mockResolvedValue(undefined);
    const calls: string[] = [];
    const sshExec: SshExecFn = async ({ remoteScript }) => {
      calls.push(remoteScript);
      return {
        code: 0,
        stdout: `noise\n___NETHEAL___\nchangedInterfacesFile=1\ninterfaces=ens3\ntimerActive=1\n___NETHEAL_END___\n`,
        stderr: "",
      };
    };
    const { app, cookie } = await setupAuthedApp(sshExec);
    const res = await app.request("/api/servers/1/host-netheal/apply", {
      method: "POST",
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      changedInterfacesFile: boolean;
      interfaces: string[];
      timerActive: boolean;
    };
    expect(body.ok).toBe(true);
    expect(body.changedInterfacesFile).toBe(true);
    expect(body.interfaces).toEqual(["ens3"]);
    expect(body.timerActive).toBe(true);
    expect(calls.length).toBe(1);
    expect(calls[0]).toContain("vpn-manager-netheal.timer");
  });

  test("GET status returns timer state and journal lines", async () => {
    const sshExec: SshExecFn = async () => ({
      code: 0,
      stdout: `___NETHEAL_STATUS___\ntimerActive=1\n___NETHEAL_STATUS_END___\nDec 31 12:00:00 host vpn-manager-netheal[1]: repair ok\n`,
      stderr: "",
    });
    const { app, cookie } = await setupAuthedApp(sshExec);
    const res = await app.request("/api/servers/1/host-netheal/status", {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { timerActive: boolean; journalLines: string[] };
    expect(body.timerActive).toBe(true);
    expect(body.journalLines.some((l) => l.includes("repair ok"))).toBe(true);
  });
});