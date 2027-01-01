import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  parseVpnManagerEnvFile,
  subscriptionCacheWritesEnabledFromEnvMap,
} from "./subscriptionCacheVpnEnv";
import { renderStandbySubscriptionCacheResetShell } from "./subscriptionCache";

describe("renderStandbySubscriptionCacheResetShell", () => {
  let workDir: string;

  afterEach(() => {
    if (workDir) {
      rmSync(workDir, { recursive: true, force: true });
      workDir = "";
    }
  });

  test("clears cache when env file enables writes (yes/true/1)", () => {
    workDir = mkdtempSync(join(tmpdir(), "subcache-standby-shell-"));
    const envFile = join(workDir, "vpn-manager.env");
    const cacheRoot = join(workDir, "subcache-data");
    writeFileSync(
      envFile,
      `VPN_MANAGER_SUBSCRIPTION_CACHE=yes\nVPN_MANAGER_SUBSCRIPTION_CACHE_DIR=${cacheRoot}\n`,
    );
    const map = parseVpnManagerEnvFile(readFileSync(envFile, "utf8"));
    expect(subscriptionCacheWritesEnabledFromEnvMap(map)).toBe(true);

    mkdirSync(join(cacheRoot, "releases", "123"), { recursive: true });
    mkdirSync(join(cacheRoot, "state"), { recursive: true });
    writeFileSync(join(cacheRoot, "current"), "");

    const script = renderStandbySubscriptionCacheResetShell({ envFile });
    const proc = Bun.spawnSync(["bash", "-c", script], { stderr: "pipe" });
    expect(proc.exitCode).toBe(0);
    expect(existsSync(join(cacheRoot, "releases"))).toBe(false);
    expect(existsSync(join(cacheRoot, "state"))).toBe(false);
    expect(existsSync(join(cacheRoot, "current"))).toBe(false);
  });

  test("skips reset when env file does not enable cache", () => {
    workDir = mkdtempSync(join(tmpdir(), "subcache-standby-shell-off-"));
    const envFile = join(workDir, "vpn-manager.env");
    const cacheRoot = join(workDir, "subcache-data");
    writeFileSync(envFile, "# off\n");
    mkdirSync(join(cacheRoot, "releases"), { recursive: true });

    const script = renderStandbySubscriptionCacheResetShell({ envFile });
    const proc = Bun.spawnSync(["bash", "-c", script], { stderr: "pipe" });
    expect(proc.exitCode).toBe(0);
    expect(existsSync(join(cacheRoot, "releases"))).toBe(true);
  });
});