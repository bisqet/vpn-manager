import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

/** Repository root (`vpn-manager/`), not `apps/`. */
export function relayTestRepoRoot(): string {
  return join(import.meta.dir, "../../../..");
}

export function resolveSingboxTestBin(): string {
  const fromEnv = process.env.SINGBOX_BIN?.trim();
  if (fromEnv) return resolve(fromEnv);
  const name = process.platform === "win32" ? "sing-box.exe" : "sing-box";
  return resolve(join(relayTestRepoRoot(), "tools", "sing-box", name));
}

export function resolveXrayTestBin(): string {
  const fromEnv = process.env.XRAY_BIN?.trim();
  if (fromEnv) return resolve(fromEnv);
  const explicit =
    process.env.VPN_MANAGER_XRAY?.trim() || process.env.XRAY_PATH?.trim();
  if (explicit) return resolve(explicit);
  const name = process.platform === "win32" ? "xray.exe" : "xray";
  return resolve(join(relayTestRepoRoot(), "tools", "xray", name));
}

export function xrayLocationAssetsDir(): string {
  return resolve(join(relayTestRepoRoot(), "tools", "xray"));
}

export function envWithXrayAssets(): NodeJS.ProcessEnv {
  return { ...process.env, XRAY_LOCATION_ASSETS: xrayLocationAssetsDir() };
}

export function assertRelayTestBinaryPresent(kind: "sing-box" | "xray", binPath: string): void {
  if (existsSync(binPath)) return;
  const hint =
    kind === "sing-box" ? "bun run download-sing-box" : "bun run download-xray";
  if (process.env.CI === "true") {
    throw new Error(`CI requires ${kind} at ${binPath} (run ${hint})`);
  }
}