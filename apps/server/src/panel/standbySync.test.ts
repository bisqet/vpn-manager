import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { migrate } from "../db/migrate";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { getPanelControlPlane } from "./controlPlaneDb";
import { setPrimaryPublicPanelUrl } from "./panelPublicUrl";
import { defaultPanelTransferDeps, type PanelTransferDeps } from "./panelTransfer";
import {
  buildStandbyTargetSnapshotSql,
  configureStandbyMirror,
  standbySyncCooldownMs,
  switchPrimaryToStandby,
  syncStandbySnapshotOnce,
} from "./standbySync";
import type { SshExecFn } from "../vpn/sshExec";

const masterKey = new Uint8Array(32).fill(4);

const MOCK_PANEL_COMMIT_SHA = "deadbeef1234567890deadbeef1234567890abcd";
const REMOTE_STANDBY_COMMIT_SHA = "cafebabecafebabecafebabecafebabecafebabe";

function happySshExec(): SshExecFn {
  return async ({ remoteScript }) => {
    if (remoteScript.includes("uname -sr")) {
      return { code: 0, stdout: "Linux test\nroot\n", stderr: "" };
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
        stdout: "BUN=0\nBUN_LOCAL=0\nBUN_ROOT=0\nNGINX=0\nSQLITE3=0\nGIT=0\nSYSTEMD=1\n",
        stderr: "",
      };
    }
    if (remoteScript.includes("ss -H")) {
      return { code: 0, stdout: "", stderr: "" };
    }
    if (remoteScript.includes("HAS_UNIT=")) {
      return {
        code: 0,
        stdout: "HAS_UNIT=0\nHAS_SQLITE=0\nHAS_OPT=0\nSVC=\nREMOTE_INSTANCE=\nREMOTE_ROLE=\nREMOTE_EPOCH=\n",
        stderr: "",
      };
    }
    if (remoteScript.includes("BOOTSTRAP_DEPS_OK") || remoteScript.includes("apt-get")) {
      return { code: 0, stdout: "BOOTSTRAP_DEPS_OK\n", stderr: "" };
    }
    if (remoteScript.includes("openssl req")) {
      return {
        code: 0,
        stdout: "SSL_CERT=/etc/vpn-manager/tls/panel.example.test.crt\nSSL_KEY=/etc/vpn-manager/tls/panel.example.test.key\nSSL_SELF_SIGNED=1\n",
        stderr: "",
      };
    }
    if (remoteScript.includes("nginx -t")) {
      return { code: 0, stdout: "NGINX_OK\n", stderr: "" };
    }
    if (
      remoteScript.includes("PRAGMA integrity_check") ||
      remoteScript.includes("vpn-manager.sqlite.incoming")
    ) {
      return { code: 0, stdout: "SWAP_OK\n", stderr: "" };
    }
    if (
      remoteScript.includes(".vpn-manager-staged-commit") &&
      remoteScript.includes("tr -d")
    ) {
      return { code: 0, stdout: `${REMOTE_STANDBY_COMMIT_SHA}\n`, stderr: "" };
    }
    if (remoteScript.includes("tar -xzf") || remoteScript.includes("STAGE_CODE_OK")) {
      return { code: 0, stdout: "STAGE_CODE_OK\n", stderr: "" };
    }
    if (remoteScript.includes("SELECT role||")) {
      return { code: 0, stdout: "standby|1|remote\n", stderr: "" };
    }
    if (
      remoteScript.includes("echo REMOTE_SVC=") ||
      (remoteScript.includes("systemctl stop vpn-manager.service") &&
        remoteScript.includes("role='standby'"))
    ) {
      return { code: 0, stdout: "REMOTE_ROLE=standby\nREMOTE_SVC=active\n401", stderr: "" };
    }
    if (remoteScript.includes("PANEL_IDENTITY_OK")) {
      return { code: 0, stdout: "PANEL_IDENTITY_OK\n", stderr: "" };
    }
    if (remoteScript.includes("curl")) {
      return { code: 0, stdout: "200", stderr: "" };
    }
    if (remoteScript.includes("cat /etc/machine-id")) {
      return { code: 0, stdout: "remote-test-machine-id\n", stderr: "" };
    }
    if (remoteScript.includes("git clone") || remoteScript.includes("bun install")) {
      return { code: 0, stdout: "STAGE_CODE_OK\n", stderr: "" };
    }
    if (remoteScript.includes("systemctl")) {
      return { code: 0, stdout: "ok", stderr: "" };
    }
    if (remoteScript.includes("hostname -I")) {
      return { code: 0, stdout: "203.0.113.10", stderr: "" };
    }
    if (remoteScript.includes("mgmt") || remoteScript.includes("BRIDGE_REPOINT_OK")) {
      return { code: 0, stdout: "BRIDGE_REPOINT_OK\n", stderr: "" };
    }
    return { code: 0, stdout: "ok", stderr: "" };
  };
}

describe("buildStandbyTargetSnapshotSql", () => {
  test("clears last_promote_json on standby targets", () => {
    const sql = buildStandbyTargetSnapshotSql("https://panel.example.test/", 2);
    expect(sql).toContain("last_promote_json = NULL");
  });
});

describe("standbySync", () => {
  let db: Database;
  let dbPath: string;
  let deps: PanelTransferDeps;

  beforeEach(async () => {
    const configDir = join("/tmp", `standby-cfg-${Date.now()}`);
    await mkdir(configDir, { recursive: true });
    await Bun.write(join(configDir, "env"), "PORT=3000\n");
    await Bun.write(join(configDir, "start.ts"), "// start\n");
    await Bun.write(join(configDir, "vpn-manager.service"), "[Service]\n");
    const identityPath = join(configDir, "panel-identity.json");
    await Bun.write(
      identityPath,
      JSON.stringify({
        panelUrl: "https://panel.example.test/",
        profileId: 1,
      }),
    );
    dbPath = join("/tmp", `standby-sync-${Date.now()}-${Math.random()}.sqlite`);
    db = new Database(dbPath);
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    const enc = await encryptVpnPassword(masterKey, "pw");
    db.query(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (?, ?, 22, 'root', ?, ?)`,
    ).run("standby", "198.51.100.55", enc.ciphertext, enc.nonce);
    db.query(`UPDATE app_settings SET vpn_ssh_enabled = 1 WHERE id = 1`).run();
    getPanelControlPlane(db);
    setPrimaryPublicPanelUrl(db, "https://panel.example.test/");
    deps = defaultPanelTransferDeps({
      sshExec: happySshExec(),
      databasePath: dbPath,
      masterKey,
      copyFileToRemote: async () => {},
      localAppPort: 3000,
      repoRoot: process.cwd(),
      sourceConfigDir: configDir,
      panelIdentityPath: identityPath,
      localExec: async ({ cmd }) => {
        const joined = cmd.join(" ");
        if (joined.includes("git rev-parse")) {
          return { exitCode: 0, stdout: `${MOCK_PANEL_COMMIT_SHA}\n`, stderr: "" };
        }
        if (joined.includes("git archive")) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd[0] === "tar" && cmd.includes("-czf")) {
          const oIdx = cmd.indexOf("-czf");
          if (oIdx >= 0 && cmd[oIdx + 1]) {
            await Bun.write(cmd[oIdx + 1], new Uint8Array([1, 2, 3]));
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd[0] === "cat" && cmd[1] === "/etc/machine-id") {
          return { exitCode: 0, stdout: "local-test-machine-id\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
  });

  test("preflight warns on missing tools and configure runs bootstrap_deps", async () => {
    const result = await configureStandbyMirror(db, deps, { targetProfileId: 1 });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.steps.some((s) => s.step === "bootstrap_deps" && s.status === "ok")).toBe(true);
    }
    const row = getPanelControlPlane(db);
    expect(row.standby_panel_url).toContain("https://");
    expect(row.standby_target_profile_id).toBe(1);
  });

  test("syncStandbySnapshotOnce updates last sync status", async () => {
    await configureStandbyMirror(db, deps, { targetProfileId: 1 });
    let codeArchiveUploads = 0;
    deps = {
      ...deps,
      copyFileToRemote: async ({ localPath }) => {
        if (localPath.includes("vpn-manager-code") || localPath.includes("tar.gz")) {
          codeArchiveUploads += 1;
        }
      },
    };
    const synced = await syncStandbySnapshotOnce(db, deps);
    expect(synced.ok).toBe(true);
    expect(codeArchiveUploads).toBeGreaterThan(0);
    const row = getPanelControlPlane(db);
    expect(row.last_standby_sync_status).toBe("ok");
    expect(row.last_standby_sync_at).not.toBeNull();
  });

  test("archive-installed primary syncs standby with tar staging", async () => {
    const archiveRoot = join("/tmp", `standby-archive-${Date.now()}`);
    await mkdir(join(archiveRoot, "apps/server"), { recursive: true });
    await Bun.write(join(archiveRoot, "package.json"), '{"name":"vpn-manager"}\n');
    await Bun.write(join(archiveRoot, ".vpn-manager-staged-commit"), `${MOCK_PANEL_COMMIT_SHA}\n`);

    let codeArchiveUploads = 0;
    deps = {
      ...deps,
      repoRoot: archiveRoot,
      copyFileToRemote: async ({ localPath }) => {
        if (localPath.endsWith(".tar.gz")) codeArchiveUploads += 1;
      },
      localExec: async ({ cmd }) => {
        if (cmd[0] === "tar" && cmd.includes("-czf")) {
          const oIdx = cmd.indexOf("-czf");
          if (oIdx >= 0 && cmd[oIdx + 1]) {
            await Bun.write(cmd[oIdx + 1], new Uint8Array([9, 8, 7]));
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd[0] === "cat" && cmd[1] === "/etc/machine-id") {
          return { exitCode: 0, stdout: "local-test-machine-id\n", stderr: "" };
        }
        if (cmd[0] === "rm") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    await configureStandbyMirror(db, deps, { targetProfileId: 1 });
    const synced = await syncStandbySnapshotOnce(db, deps);
    expect(synced.ok).toBe(true);
    expect(codeArchiveUploads).toBeGreaterThan(0);
  });

  test("standbySyncCooldownMs shortens wait after failed sync", () => {
    const row = getPanelControlPlane(db);
    row.standby_sync_interval_min = 15;
    row.last_standby_sync_status = "error";
    expect(standbySyncCooldownMs(row)).toBe(5 * 60_000);
    row.standby_sync_interval_min = 3;
    expect(standbySyncCooldownMs(row)).toBe(3 * 60_000);
    row.last_standby_sync_status = "ok";
    row.standby_sync_interval_min = 15;
    expect(standbySyncCooldownMs(row)).toBe(15 * 60_000);
  });

  test("syncStandbySnapshotOnce retries transient SSH failure on machine-id read", async () => {
    await configureStandbyMirror(db, deps, { targetProfileId: 1 });
    let machineIdCalls = 0;
    const happy = happySshExec();
    const flakySsh: SshExecFn = async (args) => {
      if (args.remoteScript.includes("cat /etc/machine-id")) {
        machineIdCalls += 1;
        if (machineIdCalls < 3) {
          throw new Error("connect ETIMEDOUT");
        }
        return { code: 0, stdout: "remote-test-machine-id\n", stderr: "" };
      }
      return happy(args);
    };
    deps = { ...deps, sshExec: flakySsh };
    const synced = await syncStandbySnapshotOnce(db, deps);
    expect(synced.ok).toBe(true);
    expect(machineIdCalls).toBe(3);
  });

  test("syncStandbySnapshotOnce does not retry SSH auth failure on machine-id read", async () => {
    await configureStandbyMirror(db, deps, { targetProfileId: 1 });
    let machineIdCalls = 0;
    const happy = happySshExec();
    const authFailSsh: SshExecFn = async (args) => {
      if (args.remoteScript.includes("cat /etc/machine-id")) {
        machineIdCalls += 1;
        throw new Error("All configured authentication methods failed");
      }
      return happy(args);
    };
    deps = { ...deps, sshExec: authFailSsh };
    const synced = await syncStandbySnapshotOnce(db, deps);
    expect(synced.ok).toBe(false);
    expect(machineIdCalls).toBe(1);
  });

  test("syncStandbySnapshotOnce fails when local revision cannot be resolved", async () => {
    await configureStandbyMirror(db, deps, { targetProfileId: 1 });
    const bareRoot = join("/tmp", `standby-norev-${Date.now()}`);
    await mkdir(bareRoot, { recursive: true });
    await Bun.write(join(bareRoot, "package.json"), "{}\n");
    deps = { ...deps, repoRoot: bareRoot };
    const synced = await syncStandbySnapshotOnce(db, deps);
    expect(synced.ok).toBe(false);
    const row = getPanelControlPlane(db);
    expect(row.last_standby_sync_status).toBe("error");
    if (!synced.ok) {
      expect(synced.error).toContain("standby code sync blocked");
    }
  });

  test("switchPrimaryToStandby rolls back local role when promote fails", async () => {
    await configureStandbyMirror(db, deps, { targetProfileId: 1 });
    const baseDeps = { ...deps };
    deps = {
      ...baseDeps,
      copyFileToRemote: async () => {
        throw new Error("push failed");
      },
    };
    const result = await switchPrimaryToStandby(db, deps);
    expect(result.ok).toBe(false);
    const row = getPanelControlPlane(db);
    expect(row.role).toBe("primary");
    expect(row.standby_source_url).toBeNull();
    expect(row.last_fenced_reason).toBeNull();
    if (!result.ok) {
      expect(result.steps.some((s) => s.step === "rollback_primary" && s.status === "ok")).toBe(true);
    }
  });
});