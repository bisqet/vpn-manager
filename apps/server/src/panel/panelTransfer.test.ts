import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { migrate } from "../db/migrate";
import { prepareDatabaseForRuntime } from "../db/client";
import { patchAppSettings } from "../db/appSettings";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { renderPanelNginxRollbackScript } from "./panelNginx";
import { buildRecommendedPanelUrl } from "./panelPublicUrl";
import {
  buildMgmtTunnelPanelHostPatchSql,
  createStagedCommitArchive,
  defaultPanelTransferDeps,
  executePanelTransfer,
  runPanelTransferPreflight,
  subscriptionCacheFallbackActiveOnTarget,
  type PanelTransferDeps,
} from "./panelTransfer";
import { getPanelControlPlane, setPanelRole } from "./controlPlaneDb";
import type { SshExecFn } from "../vpn/sshExec";
import { passwordSshCredential } from "../vpn/sshCredential";
import { createApp } from "../index";
import { SESSION_COOKIE } from "../auth/cookie";
import { seedTestSession } from "../testHelpers/session";

const masterKey = new Uint8Array(32).fill(9);

/** Valid 40-hex commit id used across panel transfer / standby mocks. */
const MOCK_PANEL_COMMIT_SHA = "deadbeef1234567890deadbeef1234567890abcd";

async function seedProfile(db: Database) {
  const enc = await encryptVpnPassword(masterKey, "pw");
  db.query(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
     VALUES (?, ?, 22, 'root', ?, ?)`,
  ).run("target", "198.51.100.44", enc.ciphertext, enc.nonce);
  db.query(`UPDATE app_settings SET vpn_ssh_enabled = 1 WHERE id = 1`).run();
}

async function attachSourceConfigDir(deps: PanelTransferDeps): Promise<string> {
  const tmpDir = join("/tmp", `pt-src-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const configDir = join(tmpDir, "etc/vpn-manager");
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, "env"), "PORT=3000\n", "utf8");
  await writeFile(join(configDir, "start.ts"), "// start\n", "utf8");
  await writeFile(join(configDir, "vpn-manager.service"), "[Service]\nExecStart=/usr/local/bin/bun\n", "utf8");
  const identityPath = join(configDir, "panel-identity.json");
  await writeFile(
    identityPath,
    JSON.stringify({
      panelUrl: "https://198-51-100-44.sslip.io:2053/e2epanel/",
      profileId: 1,
    }),
    "utf8",
  );
  deps.sourceConfigDir = configDir;
  deps.panelIdentityPath = identityPath;
  return tmpDir;
}

function defaultTestLocalExec() {
  return async ({ cmd }: { cmd: string[]; cwd?: string; timeoutMs?: number }) => {
    const joined = cmd.join(" ");
    if (joined.includes("git rev-parse")) {
      return { exitCode: 0, stdout: `${MOCK_PANEL_COMMIT_SHA}\n`, stderr: "" };
    }
    if (joined.includes("git archive")) {
      const oIdx = cmd.indexOf("-o");
      if (oIdx >= 0 && cmd[oIdx + 1]) {
        await writeFile(cmd[oIdx + 1], gzipSync(Buffer.from("x")));
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (cmd[0] === "tar" && cmd.includes("-czf")) {
      const oIdx = cmd.indexOf("-czf");
      if (oIdx >= 0 && cmd[oIdx + 1]) {
        await writeFile(cmd[oIdx + 1], gzipSync(Buffer.from("archive-tree")));
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (cmd[0] === "cat" && cmd[1] === "/etc/machine-id") {
      return { exitCode: 0, stdout: "local-test-machine-id\n", stderr: "" };
    }
    if (joined.includes("curl")) {
      return { exitCode: 0, stdout: "401", stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
}

function happySshExec(): SshExecFn {
  return async ({ remoteScript }) => {
    if (remoteScript.includes("tar -xzf") || remoteScript.includes("bun --cwd apps/web build")) {
      return { code: 0, stdout: "STAGE_CODE_OK\n", stderr: "" };
    }
    if (remoteScript.includes("uname -sr")) {
      return { code: 0, stdout: "Linux test\nroot\n", stderr: "" };
    }
    if (remoteScript.includes("df -Pm")) {
      return { code: 0, stdout: "Filesystem 1M-blocks Used Available Use% Mounted on\n/dev/sda1 10000 1000 8000 12% /\n", stderr: "" };
    }
    if (remoteScript.includes("command -v bun")) {
      return {
        code: 0,
        stdout: "BUN=1\nBUN_LOCAL=0\nBUN_ROOT=0\nNGINX=1\nSQLITE3=1\nGIT=1\nSYSTEMD=1\n",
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
    if (remoteScript.includes("nginx -t") && remoteScript.includes("NGINX_FAIL")) {
      return { code: 1, stdout: "", stderr: "nginx config test failed" };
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
    if (remoteScript.includes("SELECT role||")) {
      return { code: 0, stdout: "primary|2|cutover-test-instance\n", stderr: "" };
    }
    if (
      remoteScript.includes("echo REMOTE_SVC=") ||
      (remoteScript.includes("systemctl stop vpn-manager.service") &&
        remoteScript.includes("role='standby'"))
    ) {
      return { code: 0, stdout: "REMOTE_ROLE=standby\nREMOTE_SVC=active\n401", stderr: "" };
    }
    if (remoteScript.includes("curl")) {
      return { code: 0, stdout: "200", stderr: "" };
    }
    if (remoteScript.includes("cat /etc/machine-id")) {
      return { code: 0, stdout: "remote-test-machine-id\n", stderr: "" };
    }
    if (
      remoteScript.includes(".vpn-manager-staged-commit") &&
      remoteScript.includes("tr -d")
    ) {
      return { code: 0, stdout: `${MOCK_PANEL_COMMIT_SHA}\n`, stderr: "" };
    }
    if (remoteScript.includes("tar -xzf") || remoteScript.includes("STAGE_CODE_OK")) {
      return { code: 0, stdout: "STAGE_CODE_OK\n", stderr: "" };
    }
    if (remoteScript.includes("git clone")) {
      return { code: 0, stdout: "STAGE_CODE_OK\n", stderr: "" };
    }
    if (remoteScript.includes("PANEL_IDENTITY_OK")) {
      return { code: 0, stdout: "PANEL_IDENTITY_OK\n", stderr: "" };
    }
    if (remoteScript.includes("systemctl")) {
      return { code: 0, stdout: "ok", stderr: "" };
    }
    return { code: 0, stdout: "ok", stderr: "" };
  };
}

describe("panelTransfer", () => {
  let db: Database;
  let dbPath: string;
  let deps: PanelTransferDeps;

  beforeEach(async () => {
    dbPath = join("/tmp", `panel-transfer-${Date.now()}-${Math.random()}.sqlite`);
    db = new Database(dbPath);
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    prepareDatabaseForRuntime(db, masterKey);
    await seedProfile(db);
    deps = defaultPanelTransferDeps({
      sshExec: happySshExec(),
      databasePath: dbPath,
      masterKey,
      copyFileToRemote: async () => {},
      localAppPort: 3000,
      repoRoot: process.cwd(),
      localExec: defaultTestLocalExec(),
    });
    await attachSourceConfigDir(deps);
  });

  test("preflight warns when runtime tools are missing", async () => {
    deps.sshExec = async ({ remoteScript }) => {
      if (remoteScript.includes("command -v bun")) {
        return {
          code: 0,
          stdout: "BUN=0\nBUN_LOCAL=0\nBUN_ROOT=0\nNGINX=0\nSQLITE3=0\nGIT=0\nSYSTEMD=1\n",
          stderr: "",
        };
      }
      return happySshExec()({
        remoteScript,
        host: "",
        port: 0,
        user: "",
        credential: { kind: "password", password: "" },
        timeoutMs: 30_000,
      });
    };
    const result = await runPanelTransferPreflight(db, deps, { targetProfileId: 1 });
    expect(result.ok).toBe(true);
    expect(result.missingTools.sort()).toEqual(["bun", "git", "nginx", "sqlite3"]);
    expect(result.checks.find((c) => c.id === "bun")?.status).toBe("warn");
  });

  test("execute fails when bootstrapMissingDeps false and tools missing", async () => {
    deps.sshExec = async ({ remoteScript }) => {
      if (remoteScript.includes("command -v bun")) {
        return {
          code: 0,
          stdout: "BUN=0\nBUN_LOCAL=0\nBUN_ROOT=0\nNGINX=0\nSQLITE3=0\nGIT=0\nSYSTEMD=1\n",
          stderr: "",
        };
      }
      return happySshExec()({
        remoteScript,
        host: "",
        port: 0,
        user: "",
        credential: { kind: "password", password: "" },
        timeoutMs: 30_000,
      });
    };
    const result = await executePanelTransfer(db, deps, {
      targetProfileId: 1,
      bootstrapMissingDeps: false,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("PREFLIGHT_FAILED");
    }
  });

  test("preflight stops after SSH reachability failure", async () => {
    deps.sshExec = async ({ remoteScript }) => {
      if (remoteScript.includes("uname -sr")) {
        return { code: 7, stdout: "", stderr: "" };
      }
      return happySshExec()({
        remoteScript,
        host: "",
        port: 0,
        user: "",
        credential: { kind: "password", password: "" },
        timeoutMs: 30_000,
      });
    };
    const result = await runPanelTransferPreflight(db, deps, { targetProfileId: 1 });
    expect(result.ok).toBe(false);
    const ssh = result.checks.find((c) => c.id === "ssh");
    expect(ssh?.status).toBe("fail");
    expect(ssh?.detail).toBe("SSH command exited with code 7");
    expect(result.checks.some((c) => c.id === "disk")).toBe(false);
    expect(result.checks.some((c) => c.id === "bun")).toBe(false);
  });

  test("preflight returns checks and recommended panel URL", async () => {
    const result = await runPanelTransferPreflight(db, deps, { targetProfileId: 1 });
    expect(result.ok).toBe(true);
    expect(result.targetHost).toContain("sslip.io");
    expect(result.recommendedPanelUrl).toBe(
      buildRecommendedPanelUrl({
        panelHost: result.targetHost,
        panelPort: 2053,
        webBasePathSlug: "",
      }),
    );
    expect(result.checks.some((c) => c.id === "ssh" && c.status === "ok")).toBe(true);
  });

  test("execute returns conflict when existing panel detected without strategy", async () => {
    deps.sshExec = async ({ remoteScript }) => {
      if (remoteScript.includes("HAS_UNIT=")) {
        return {
          code: 0,
          stdout:
            "HAS_UNIT=1\nHAS_SQLITE=1\nHAS_OPT=1\nSVC=active\nREMOTE_INSTANCE=old\nREMOTE_ROLE=primary\nREMOTE_EPOCH=3\n",
          stderr: "",
        };
      }
      return happySshExec()({
        remoteScript,
        host: "",
        port: 0,
        user: "",
        credential: { kind: "password", password: "" },
        timeoutMs: 30_000,
      });
    };
    const result = await executePanelTransfer(db, deps, { targetProfileId: 1 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("EXISTING_PANEL_DETECTED");
    }
  });

  test(
    "execute runs staged steps with backup_and_replace and bumps epoch in cutover",
    async () => {
    const tmpDir = join("/tmp", `pt-${Date.now()}`);
    await mkdir(join(tmpDir, "etc/vpn-manager"), { recursive: true });
    await mkdir(join(tmpDir, "etc/vpn-manager"), { recursive: true });
    await writeFile(join(tmpDir, "etc/vpn-manager/env"), "PORT=3000\n", "utf8");
    await writeFile(join(tmpDir, "etc/vpn-manager/start.ts"), "// start\n", "utf8");
    await writeFile(join(tmpDir, "etc/vpn-manager/vpn-manager.service"), "[Service]\n", "utf8");
    deps = { ...deps, sourceConfigDir: join(tmpDir, "etc/vpn-manager") };

    deps.sshExec = async (args) => {
      if (args.remoteScript.includes("HAS_UNIT=")) {
        return {
          code: 0,
          stdout:
            "HAS_UNIT=1\nHAS_SQLITE=1\nHAS_OPT=0\nSVC=active\nREMOTE_INSTANCE=cutover-test-instance\nREMOTE_ROLE=primary\nREMOTE_EPOCH=1\n",
          stderr: "",
        };
      }
      return happySshExec()(args);
    };

    const result = await executePanelTransfer(db, deps, {
      targetProfileId: 1,
      conflictStrategy: "backup_and_replace",
      retireSource: false,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.steps.some((s) => s.step === "atomic_cutover" && s.status === "ok")).toBe(true);
      expect(result.newPanelUrl).toContain("https://");
    }
    const local = getPanelControlPlane(db);
    expect(local.role).toBe("standby");
  },
  120_000,
  );

  test("buildMgmtTunnelPanelHostPatchSql updates tunnel rows and panel settings", () => {
    const sql = buildMgmtTunnelPanelHostPatchSql("panel-new.example.test");
    expect(sql).toContain("vpn_profile_mgmt_tunnels");
    expect(sql).toContain("mgmt_tunnel_panel_settings");
    expect(sql).toContain("panel-new.example.test");
  });

  test("nginx rollback script is emitted on configure failure path", () => {
    const script = renderPanelNginxRollbackScript([
      "/etc/nginx/sites-available/vpn-manager-panel-x.conf",
      "/etc/nginx/conf.d/vpn-manager-sub-sub.example.test.conf",
    ]);
    expect(script).toContain("rm -f");
    expect(script).toContain("nginx -t");
    expect(script).toContain("vpn-manager-sub-sub.example.test");
  });

  test("atomic_cutover failure rolls local source back to primary", async () => {
    deps.localExec = async ({ cmd }) => {
      const joined = cmd.join(" ");
      if (joined.includes("curl")) {
        return { exitCode: 0, stdout: "503", stderr: "" };
      }
      return defaultTestLocalExec()({ cmd });
    };
    deps.sshExec = async (args) => {
      return happySshExec()(args);
    };

    const result = await executePanelTransfer(db, deps, {
      targetProfileId: 1,
      retireSource: false,
    });
    expect(result.ok).toBe(false);
    const local = getPanelControlPlane(db);
    expect(local.role).toBe("primary");
    expect(local.standby_source_url).toBeNull();
    if (!result.ok) {
      expect(result.steps.some((s) => s.step === "rollback_source" && s.status === "ok")).toBe(true);
    }
  }, 120_000);

  test("archive-installed repoRoot stages via tar and can execute transfer", async () => {
    const archiveRoot = join("/tmp", `pt-archive-src-${Date.now()}`);
    await mkdir(join(archiveRoot, "apps/server"), { recursive: true });
    await writeFile(join(archiveRoot, "package.json"), '{"name":"vpn-manager"}\n', "utf8");
    await writeFile(join(archiveRoot, ".vpn-manager-staged-commit"), `${MOCK_PANEL_COMMIT_SHA}\n`, "utf8");

    let codeArchiveUploads = 0;
    const baseCopy = deps.copyFileToRemote;
    deps.sshExec = async (args) => {
      if (args.remoteScript.includes("HAS_UNIT=")) {
        return {
          code: 0,
          stdout:
            "HAS_UNIT=1\nHAS_SQLITE=1\nHAS_OPT=0\nSVC=active\nREMOTE_INSTANCE=archive-cutover-instance\nREMOTE_ROLE=primary\nREMOTE_EPOCH=1\n",
          stderr: "",
        };
      }
      if (args.remoteScript.includes("SELECT role||")) {
        return { code: 0, stdout: "primary|2|archive-cutover-instance\n", stderr: "" };
      }
      return happySshExec()(args);
    };
    deps = {
      ...deps,
      repoRoot: archiveRoot,
      copyFileToRemote: async (args) => {
        if (args.localPath.endsWith(".tar.gz")) codeArchiveUploads += 1;
        await baseCopy(args);
      },
      localExec: defaultTestLocalExec(),
    };

    const result = await executePanelTransfer(db, deps, {
      targetProfileId: 1,
      conflictStrategy: "backup_and_replace",
      retireSource: false,
    });
    expect(result.ok).toBe(true);
    expect(codeArchiveUploads).toBeGreaterThan(0);
    if (result.ok) {
      expect(result.steps.some((s) => s.step === "stage_code" && s.status === "ok")).toBe(true);
    }
  }, 120_000);

  test("createStagedCommitArchive without .git reads marker and runs tar", async () => {
    const archiveRoot = join("/tmp", `pt-archive-tar-${Date.now()}`);
    await mkdir(archiveRoot, { recursive: true });
    await writeFile(join(archiveRoot, "README.md"), "staged panel\n", "utf8");
    await writeFile(join(archiveRoot, ".vpn-manager-staged-commit"), MOCK_PANEL_COMMIT_SHA, "utf8");

    const staged = await createStagedCommitArchive(deps, archiveRoot);
    expect(staged.commitSha).toBe(MOCK_PANEL_COMMIT_SHA);
    const bytes = await Bun.file(staged.localPath).arrayBuffer();
    expect(bytes.byteLength).toBeGreaterThan(0);
    await deps.localExec({ cmd: ["rm", "-f", staged.localPath] });
  });

  test("createStagedCommitArchive without .git excludes relay runtime dirs from tar", async () => {
    const archiveRoot = join("/tmp", `pt-archive-exclude-${Date.now()}`);
    await mkdir(join(archiveRoot, "sidecars"), { recursive: true });
    await mkdir(join(archiveRoot, "geo"), { recursive: true });
    await mkdir(join(archiveRoot, "test-hy2"), { recursive: true });
    await writeFile(join(archiveRoot, "sidecars", "secret.yaml"), "secret\n", "utf8");
    await writeFile(join(archiveRoot, "geo", "ip.dat"), "geo\n", "utf8");
    await writeFile(join(archiveRoot, "test-hy2", "config.yaml"), "hy2\n", "utf8");
    await writeFile(join(archiveRoot, "README.md"), "staged panel\n", "utf8");
    await writeFile(join(archiveRoot, ".vpn-manager-staged-commit"), MOCK_PANEL_COMMIT_SHA, "utf8");

    const baseLocalExec = defaultTestLocalExec();
    deps.localExec = async ({ cmd, cwd, timeoutMs }) => {
      if (cmd[0] === "tar") {
        const proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
        const exitCode = await proc.exited;
        return {
          exitCode,
          stdout: await new Response(proc.stdout).text(),
          stderr: await new Response(proc.stderr).text(),
        };
      }
      return baseLocalExec({ cmd, cwd, timeoutMs });
    };

    const staged = await createStagedCommitArchive(deps, archiveRoot);
    const list = await deps.localExec({
      cmd: ["tar", "-tzf", staged.localPath],
      timeoutMs: 30_000,
    });
    expect(list.exitCode).toBe(0);
    const entries = list.stdout.split(/\r?\n/);
    expect(entries.some((line) => line.includes("sidecars/"))).toBe(false);
    expect(entries.some((line) => line.includes("geo/"))).toBe(false);
    expect(entries.some((line) => line.includes("test-hy2/"))).toBe(false);
    expect(entries.some((line) => line.endsWith("README.md"))).toBe(true);
    await deps.localExec({ cmd: ["rm", "-f", staged.localPath] });
  });

  test("configure_nginx provisions subscription vhost and rolls back both on nginx -t failure", async () => {
    patchAppSettings(db, { subscriptionBaseUrl: "https://sub.example.test" });
    let nginxApplyScript = "";
    deps.sshExec = async (args) => {
      if (args.remoteScript.includes("restore_nginx_state") && args.remoteScript.includes("base64 -d")) {
        nginxApplyScript = args.remoteScript;
        return { code: 1, stdout: "", stderr: "nginx config test failed" };
      }
      if (args.remoteScript.includes("openssl req")) {
        return {
          code: 0,
          stdout: "SSL_CERT=/etc/vpn-manager/tls/host.crt\nSSL_KEY=/etc/vpn-manager/tls/host.key\nSSL_SELF_SIGNED=1\n",
          stderr: "",
        };
      }
      return happySshExec()(args);
    };

    const result = await executePanelTransfer(db, deps, { targetProfileId: 1, retireSource: false });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.steps.some((s) => s.step === "configure_nginx" && s.status === "fail")).toBe(true);
    }
    expect(nginxApplyScript).toContain("conf.d/vpn-manager-sub-domain.conf");
    expect(nginxApplyScript).toContain("restore_nginx_state");
    expect(nginxApplyScript).toContain("sites-available");
  });
});

describe("standby middleware", () => {
  test("blocks mutating routes but allows GET and promote", async () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    prepareDatabaseForRuntime(db, masterKey);
    db.query("INSERT INTO users (username, password_hash) VALUES (?, ?)").run("admin", "h");
    seedTestSession(db, { token: "sess", userId: 1, expiresAt: Date.now() + 60_000 });
    setPanelRole(db, { role: "standby", standbySourceUrl: "https://active.example.test/" });
    const fakeSsh: SshExecFn = async () => ({ code: 0, stdout: "{}", stderr: "" });
    const app = createApp(
      db,
      { masterKey, databasePath: ":memory:" },
      { panelTransfer: { sshExec: fakeSsh } },
    );
    const cookie = `${SESSION_COOKIE}=sess`;

    const postSettings = await app.request("/api/settings", {
      method: "PATCH",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ acmeEmail: "a@example.test" }),
    });
    expect(postSettings.status).toBe(409);
    const blocked = (await postSettings.json()) as { code: string };
    expect(blocked.code).toBe("PANEL_STANDBY");

    const status = await app.request("/api/panel-transfer/status", {
      headers: { Cookie: cookie },
    });
    expect(status.status).toBe(200);

    const promote = await app.request("/api/panel-transfer/promote", {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(promote.status).toBe(202);
  });
});

describe("subscriptionCacheFallbackActiveOnTarget", () => {
  test("uses remote subcache service state", async () => {
    const sshExec: SshExecFn = async () => ({
      code: 0,
      stdout: "yes\n",
      stderr: "",
    });
    const deps = defaultPanelTransferDeps({
      databasePath: ":memory:",
      masterKey,
      sshExec,
    });
    const active = await subscriptionCacheFallbackActiveOnTarget(deps, {
      host: "198.51.100.44",
      port: 22,
      user: "root",
      credential: passwordSshCredential("pw"),
      viaTunnel: false,
      direct: { host: "198.51.100.44", port: 22 },
    });
    expect(active).toBe(true);
  });
});