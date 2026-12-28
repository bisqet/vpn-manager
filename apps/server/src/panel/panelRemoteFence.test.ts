import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { getAppSettings } from "../db/appSettings";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { getPanelControlPlane } from "./controlPlaneDb";
import { OWNER_JSON_PATH, PanelFencedError } from "./ownerFence";
import {
  assertCanMutateProfile,
  assertCanMutateRemoteNode,
} from "./panelRemoteFence";
import { resolveMgmtTunnelSshExec } from "../routes/profiles";
import type { SshExecFn } from "../vpn/sshExec";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";

const masterKey = new Uint8Array(32).fill(4);

describe("panelRemoteFence", () => {
  let db: Database;
  let profileId: number;
  const sshTarget: ProfileSshTarget = {
    host: "198.51.100.44",
    port: 22,
    user: "root",
    credential: { kind: "password", password: "pw" },
    viaTunnel: false,
    direct: { host: "198.51.100.44", port: 22 },
  };

  beforeEach(async () => {
    db = new Database(":memory:");
    migrate(db);
    void getAppSettings(db);
    db.query(`UPDATE app_settings SET vpn_ssh_enabled = 1 WHERE id = 1`).run();
    const enc = await encryptVpnPassword(masterKey, "pw");
    const r = db
      .query(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('node', '198.51.100.44', 22, 'root', ?, ?)`,
      )
      .run(enc.ciphertext, enc.nonce);
    profileId = Number(r.lastInsertRowid);
  });

  test("assertCanMutateRemoteNode returns on unreachable owner read (no generic throw)", async () => {
    const sshExec: SshExecFn = async () => ({
      code: 255,
      stdout: "",
      stderr: "connection refused",
    });
    await expect(
      assertCanMutateRemoteNode({ db, sshExec, ssh: sshTarget }),
    ).resolves.toBeUndefined();
  });

  test("assertCanMutateRemoteNode still throws PanelFencedError on owner conflict", async () => {
    const local = getPanelControlPlane(db);
    const sshExec: SshExecFn = async ({ remoteScript }) => {
      if (remoteScript.includes(OWNER_JSON_PATH) || remoteScript.includes("owner.json")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            instanceId: "remote",
            epoch: local.epoch + 5,
            updatedAt: new Date(0).toISOString(),
          }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    };
    await expect(
      assertCanMutateRemoteNode({ db, sshExec, ssh: sshTarget }),
    ).rejects.toBeInstanceOf(PanelFencedError);
  });

  test("assertCanMutateProfile swallows profile resolution errors", async () => {
    const sshExec: SshExecFn = async () => ({ code: 255, stdout: "", stderr: "down" });
    await expect(
      assertCanMutateProfile(db, masterKey, sshExec, profileId),
    ).resolves.toBeUndefined();
  });

  test("resolveMgmtTunnelSshExec uses spawn ssh when vpn SSH enabled and no override", () => {
    expect(resolveMgmtTunnelSshExec(db, {})).toBeDefined();
    db.query(`UPDATE app_settings SET vpn_ssh_enabled = 0 WHERE id = 1`).run();
    expect(resolveMgmtTunnelSshExec(db, {})).toBeUndefined();
    db.query(`UPDATE app_settings SET vpn_ssh_enabled = 1 WHERE id = 1`).run();
    const custom: SshExecFn = async () => ({ code: 0, stdout: "", stderr: "" });
    expect(resolveMgmtTunnelSshExec(db, { sshExec: custom })).toBe(custom);
  });
});