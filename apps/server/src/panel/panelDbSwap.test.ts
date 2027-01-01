import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  PRE_SWAP_BACKUP_KEEP_COUNT,
  prunePreSwapDbBackups,
  renderPreSwapBackupPruneShell,
  renderWalSafeDbSwapScript,
} from "./panelDbSwap";

describe("panelDbSwap pre-swap backup hygiene", () => {
  let workDir: string;

  afterEach(() => {
    if (workDir) {
      rmSync(workDir, { recursive: true, force: true });
      workDir = "";
    }
  });

  function setupDbDir(): string {
    workDir = mkdtempSync(join(tmpdir(), "pre-swap-prune-"));
    const dbPath = join(workDir, "vpn-manager.sqlite");
    writeFileSync(dbPath, "live-db");
    return dbPath;
  }

  test("prunePreSwapDbBackups keeps three newest exact-pattern files and sidecars", () => {
    const dbPath = setupDbDir();
    const dir = workDir;
    for (const ts of [100, 200, 300, 400, 500]) {
      const base = join(dir, `vpn-manager.sqlite.pre-swap-${ts}`);
      writeFileSync(base, `backup-${ts}`);
      writeFileSync(`${base}-wal`, "wal");
    }
    writeFileSync(join(dir, "vpn-manager.sqlite.pre-swap-notdigits"), "skip");
    writeFileSync(join(dir, "vpn-manager.sqlite.pre-swap-99extra"), "skip");

    prunePreSwapDbBackups(dbPath, PRE_SWAP_BACKUP_KEEP_COUNT);

    expect(readFileSync(join(dir, "vpn-manager.sqlite.pre-swap-500"))).toBeDefined();
    expect(readFileSync(join(dir, "vpn-manager.sqlite.pre-swap-400"))).toBeDefined();
    expect(readFileSync(join(dir, "vpn-manager.sqlite.pre-swap-300"))).toBeDefined();
    for (const ts of [100, 200]) {
      expect(() => readFileSync(join(dir, `vpn-manager.sqlite.pre-swap-${ts}`))).toThrow();
      expect(() => readFileSync(join(dir, `vpn-manager.sqlite.pre-swap-${ts}-wal`))).toThrow();
    }
    expect(readFileSync(join(dir, "vpn-manager.sqlite.pre-swap-notdigits"))).toBeDefined();
    const mode = statSync(join(dir, "vpn-manager.sqlite.pre-swap-500")).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  test("prunePreSwapDbBackups chmods retained backups and ignores errors", () => {
    const dbPath = setupDbDir();
    const base = join(workDir, "vpn-manager.sqlite.pre-swap-1");
    writeFileSync(base, "x");
    chmodSync(base, 0o644);
    prunePreSwapDbBackups(dbPath);
    expect(statSync(base).mode & 0o777).toBe(0o600);
  });

  test("renderWalSafeDbSwapScript prunes only after successful health check", () => {
    const script = renderWalSafeDbSwapScript({ appPort: 3000, webBasePathSlug: "panel" });
    expect(script).toContain("VPN_MANAGER_SUBSCRIPTION_CACHE");
    expect(script).toContain("/etc/vpn-manager/env");
    const resetBlock = script.slice(
      script.indexOf("_VPN_ENV_FILE="),
      script.indexOf("systemctl daemon-reload"),
    );
    expect(resetBlock).not.toContain("|| true");
    const stopIdx = script.indexOf("systemctl stop vpn-manager.service");
    const incomingIdx = script.indexOf('mv -f "$INCOMING" "$DB"');
    const resetIdx = script.indexOf("VPN_MANAGER_SUBSCRIPTION_CACHE");
    expect(stopIdx).toBeGreaterThan(-1);
    expect(incomingIdx).toBeGreaterThan(stopIdx);
    expect(resetIdx).toBeGreaterThan(incomingIdx);
    expect(script).toContain("prune_pre_swap_backups");
    expect(script.indexOf("prune_pre_swap_backups")).toBeGreaterThan(script.indexOf('if [ "$ok" != "1" ]'));
    expect(script.trimEnd()).toMatch(/prune_pre_swap_backups \|\| true[\s\S]*echo SWAP_OK$/);
    expect(script.indexOf("prune_pre_swap_backups")).toBeGreaterThan(
      script.lastIndexOf("echo SWAP_FAIL=health"),
    );
  });

  test("renderPreSwapBackupPruneShell matches exact backup basename pattern", () => {
    const shell = renderPreSwapBackupPruneShell();
    expect(shell).toContain("^vpn-manager\\.sqlite\\.pre-swap-[0-9]+$");
    expect(shell).toContain("chmod 600");
  });
});