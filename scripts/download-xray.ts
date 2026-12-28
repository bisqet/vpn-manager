#!/usr/bin/env bun
/**
 * Downloads the latest Xray-core release for this OS/arch into tools/xray/
 * (same layout used by `bun run vless-test`).
 *
 * Not run on install — invoke explicitly: `bun run download-xray`
 */
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { unzipSync } from "fflate";

type ReleaseJson = {
  tag_name: string;
  assets: { name: string; browser_download_url: string }[];
};

const GITHUB_API = "https://api.github.com/repos/XTLS/Xray-core/releases/latest";
const LATEST_ZIP_BASE = "https://github.com/XTLS/Xray-core/releases/latest/download";

function userAgent() {
  return "vpn-manager-download-xray (https://github.com/XTLS/Xray-core)";
}

function githubFetchHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": userAgent(),
  };
  const token = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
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
      `Pick an asset from ${GITHUB_API} and download it manually into tools/xray/.`,
  );
}

function binaryBasename(): "xray.exe" | "xray" {
  return process.platform === "win32" ? "xray.exe" : "xray";
}

async function resolveZipDownload(zipName: string): Promise<{ url: string; tagLabel: string }> {
  const apiRes = await fetch(GITHUB_API, { headers: githubFetchHeaders() });
  if (apiRes.ok) {
    const release = (await apiRes.json()) as ReleaseJson;
    const asset = release.assets.find((a) => a.name === zipName);
    if (asset) {
      return { url: asset.browser_download_url, tagLabel: release.tag_name };
    }
    console.warn(`Latest release (${release.tag_name}) missing "${zipName}" — trying /releases/latest/download`);
  } else {
    console.warn(`GitHub API HTTP ${apiRes.status} — using /releases/latest/download (no API rate limit)`);
  }
  return { url: `${LATEST_ZIP_BASE}/${zipName}`, tagLabel: "latest" };
}

async function main() {
  const zipName = zipAssetNameForHost();
  const wantBin = binaryBasename();

  const { url: zipUrl, tagLabel } = await resolveZipDownload(zipName);
  const zipRes = await fetch(zipUrl, { headers: { "User-Agent": userAgent() } });
  if (!zipRes.ok) {
    throw new Error(`Download failed: HTTP ${zipRes.status} (${zipUrl})`);
  }

  const zipBytes = new Uint8Array(await zipRes.arrayBuffer());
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

  console.log(`Xray-core ${tagLabel}`);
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
