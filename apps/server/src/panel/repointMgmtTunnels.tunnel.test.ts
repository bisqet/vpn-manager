import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { migrateTestDatabase } from "../db/testDatabase";
import { upsertProfileMgmtTunnel } from "../vpn/mgmtTunnelDb";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import type { SshExecFn } from "../vpn/sshExec";
import { repointMgmtTunnels } from "./repointMgmtTunnels";
import type { PanelTransferDeps } from "./panelTransfer";
import { getPanelControlPlane } from "./controlPlaneDb";

const masterKey = new Uint8Array(32).fill(2);

type SshCall = { host: string; port: number; remoteScript: string };

describe("repointMgmtTunnels tunnel local port", () => {
  test("banner and ack use local_port on new primary, not managed node direct ssh", async () => {
    const calls: SshCall[] = [];
    const fakeSsh: SshExecFn = async (args) => {
      calls.push({ host: args.host, port: args.port, remoteScript: args.remoteScript });
      const script = args.remoteScript;
      if (args.host === "198.51.100.44" && script.includes("bridge.repoint-new")) {
        return { code: 0, stdout: "BRIDGE_REPOINT_SCHEDULED repoint_id=p1-test\n", stderr: "" };
      }
      if (args.host === "127.0.0.1" && args.port === 22_100) {
        if (script.includes(".ack")) {
          return { code: 0, stdout: "REPOINT_ACK_OK\n", stderr: "" };
        }
        if (script.includes(".status")) {
          return { code: 0, stdout: "BRIDGE_REPOINT_OK\n", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    const dbPath = join(mkdtempSync(join(tmpdir(), "repoint-tunnel-")), "vpn.sqlite");
    const db = new Database(dbPath);
    db.exec("PRAGMA foreign_keys = ON;");
    migrateTestDatabase(db, masterKey);
    getPanelControlPlane(db);
    const enc = await encryptVpnPassword(masterKey, "pw");
    db.query(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('node', '198.51.100.44', 22, 'root', ?, ?)`,
    ).run(enc.ciphertext, enc.nonce);
    upsertProfileMgmtTunnel(db, {
      profileId: 1,
      mode: "vless-reality",
      panelHost: "panel.example",
    });
    db.query(
      `UPDATE vpn_profile_mgmt_tunnels SET enabled = 1, local_port = 22100, reverse_domain = 'r.example' WHERE profile_id = 1`,
    ).run();
    db.query(`UPDATE app_settings SET vpn_ssh_enabled = 1 WHERE id = 1`).run();

    const cfgDir = mkdtempSync(join(tmpdir(), "repoint-cfg-"));
    writeFileSync(join(cfgDir, "env"), "PORT=3000\n");
    writeFileSync(join(cfgDir, "start.ts"), "//\n");
    writeFileSync(join(cfgDir, "vpn-manager.service"), "[Service]\n");

    const deps: PanelTransferDeps = {
      sshExec: fakeSsh,
      localExec: async ({ cmd }) => {
        const j = cmd.join(" ");
        if (j.includes("pipefail")) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      copyFileToRemote: async () => {},
      databasePath: dbPath,
      masterKey,
      repoRoot: process.cwd(),
      sourceConfigDir: cfgDir,
      panelIdentityPath: join(cfgDir, "panel-identity.json"),
    };

    await repointMgmtTunnels({
      db,
      deps,
      masterKey,
      newPanelHost: "panel.example",
      runPortalLocally: true,
      bannerProbe: async (port) => port === 22_100,
      postScheduleDelayMs: 0,
    });

    const tunnelCalls = calls.filter((c) => c.host === "127.0.0.1" && c.port === 22_100);
    expect(tunnelCalls.length).toBeGreaterThan(0);
    expect(calls.some((c) => c.port === 22 && c.host === "198.51.100.44")).toBe(true);
    expect(tunnelCalls.some((c) => c.remoteScript.includes("repoint-p1-test.ack"))).toBe(true);
  }, 45_000);
});