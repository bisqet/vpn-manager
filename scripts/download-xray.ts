#!/usr/bin/env bun
/**
 * Downloads Xray-core for this OS/arch into tools/xray/
 * (same layout used by `bun run vless-test`).
 *
 * Default version matches relay pinned install (RELAY_XRAY_VERSION). Override with XRAY_VERSION.
 *
 * Not run on install — invoke explicitly: `bun run download-xray`
 */
import { createHash } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { RELAY_XRAY_SHA256_BY_ARCH } from "../apps/server/src/relay/relayXrayBinary";

export const DEFAULT_XRAY_DOWNLOAD_VERSION = "26.11.9";

const GITHUB_RELEASE_BASE = "https://github.com/XTLS/Xray-core/releases/download";

function userAgent() {
  return "vpn-manager-download-xray (https://github.com/XTLS/Xray-core)";
}

function zipAssetNameForHost(): string {
  const { platform, arch } = process;

  if (platform === "win32") {
    if (arch === "x64" || arch === "amd64") return "Xray-windows-64.zip";
    if (arch === "ia32" || arch === "x32") return "Xray-windows-32.zip";
    if (arch === "arm64") return "Xray-windows-arm64-v8a.zip";
  }

  if (platform === "linux") {
    if (arch === "x64" || arch === "amd64") return "Xray-linux-64.zip";
    if (arch === "arm64") return "Xray-linux-arm64-v8a.zip";
    if (arch === "arm") return "Xray-linux-arm32-v7a.zip";
  }

  if (platform === "darwin") {
    if (arch === "arm64") return "Xray-macos-arm64-v8a.zip";
    if (arch === "x64") return "Xray-macos-64.zip";
  }

  throw new Error(
    `No predefined Xray zip for platform=${platform} arch=${arch}. ` +
      `Pick an asset from ${GITHUB_RELEASE_BASE} and download it manually into tools/xray/.`,
  );
}

function binaryBasename(): "xray.exe" | "xray" {
  return process.platform === "win32" ? "xray.exe" : "xray";
}

function resolveXrayVersion(): string {
  const fromEnv = process.env.XRAY_VERSION?.trim();
  if (fromEnv) return fromEnv.replace(/^v/i, "");
  return DEFAULT_XRAY_DOWNLOAD_VERSION;
}

async function main() {
  const version = resolveXrayVersion();
  const zipName = zipAssetNameForHost();
  const wantBin = binaryBasename();
  const zipUrl = `${GITHUB_RELEASE_BASE}/v${version}/${zipName}`;

  const zipRes = await fetch(zipUrl, { headers: { "User-Agent": userAgent() } });
  if (!zipRes.ok) {
    throw new Error(`Download failed: HTTP ${zipRes.status} (${zipUrl})`);
  }

  const zipBytes = new Uint8Array(await zipRes.arrayBuffer());
  const archKey =
    process.platform === "linux" && (process.arch === "x64" || process.arch === "amd64")
      ? "64"
      : process.platform === "linux" && process.arch === "arm64"
        ? "arm64-v8a"
        : null;
  if (archKey) {
    const expected = RELAY_XRAY_SHA256_BY_ARCH[archKey];
    const sha = createHash("sha256").update(zipBytes).digest("hex");
    if (sha !== expected) {
      throw new Error(`Xray zip SHA-256 mismatch for ${archKey} (got ${sha}, expected ${expected})`);
    }
  }
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(zipBytes);
  } catch (e) {
    throw new Error(`Failed to unzip ${zipName}: ${e instanceof Error ? e.message : String(e)}`);
  }

  const repoRoot = join(import.meta.dir, "..");
  const outDir = join(repoRoot, "tools", "xray");
  await mkdir(outDir, { recursive: true });

  let payload: Uint8Array | null = null;
  const geodataNames = ["geoip.dat", "geosite.dat"] as const;
  const geodataFound = new Set<string>();
  for (const [path, data] of Object.entries(files)) {
    const base = path.split("/").pop() ?? path;
    if (base === wantBin) {
      payload = data;
      continue;
    }
    if ((geodataNames as readonly string[]).includes(base) && !geodataFound.has(base)) {
      await writeFile(join(outDir, base), data);
      geodataFound.add(base);
    }
  }

  if (!payload) {
    const keys = Object.keys(files).join(", ");
    throw new Error(`Archive did not contain ${wantBin}. Entries: ${keys}`);
  }

  const outPath = join(outDir, wantBin);
  await writeFile(outPath, payload);
  if (process.platform !== "win32") {
    await chmod(outPath, 0o755);
  }

  console.log(`Xray-core v${version}`);
  console.log(outPath);
}

if (import.meta.main) {
  try {
    await main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
