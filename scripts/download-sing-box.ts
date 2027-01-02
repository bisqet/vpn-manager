#!/usr/bin/env bun
/**
 * Downloads pinned sing-box into tools/sing-box/ (checksum-verified on linux amd64).
 * Invoke explicitly: `bun run download-sing-box`
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  RELAY_SINGBOX_LINUX_AMD64_SHA256,
  RELAY_SINGBOX_LINUX_AMD64_URL,
  RELAY_SINGBOX_VERSION,
} from "../apps/server/src/relay/relaySingboxBinary";

const REPO_ROOT = join(import.meta.dir, "..");

async function downloadVerifiedLinuxAmd64(): Promise<Uint8Array> {
  const res = await fetch(RELAY_SINGBOX_LINUX_AMD64_URL, {
    headers: { "User-Agent": "vpn-manager-download-sing-box" },
  });
  if (!res.ok) {
    throw new Error(`Download failed: HTTP ${res.status} (${RELAY_SINGBOX_LINUX_AMD64_URL})`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (sha !== RELAY_SINGBOX_LINUX_AMD64_SHA256) {
    throw new Error(`sing-box tarball SHA-256 mismatch (got ${sha}, expected ${RELAY_SINGBOX_LINUX_AMD64_SHA256})`);
  }
  return bytes;
}

async function extractSingboxFromTarGz(bytes: Uint8Array, outPath: string): Promise<void> {
  const tmpDir = await mkdtemp(join(tmpdir(), "singbox-dl-"));
  try {
    const tgz = join(tmpDir, "sing-box.tgz");
    await writeFile(tgz, bytes);
    execFileSync("tar", ["-xzf", tgz, "-C", tmpDir], { stdio: "pipe" });
    const binInArchive = join(tmpDir, `sing-box-${RELAY_SINGBOX_VERSION}-linux-amd64`, "sing-box");
    const payload = await readFile(binInArchive);
    await writeFile(outPath, payload);
    await chmod(outPath, 0o755);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const { platform, arch } = process;
  const outDir = join(REPO_ROOT, "tools", "sing-box");
  await mkdir(outDir, { recursive: true });
  const binName = platform === "win32" ? "sing-box.exe" : "sing-box";
  const outPath = join(outDir, binName);

  if (platform === "linux" && (arch === "x64" || arch === "amd64")) {
    const bytes = await downloadVerifiedLinuxAmd64();
    await extractSingboxFromTarGz(bytes, outPath);
    console.log(`sing-box v${RELAY_SINGBOX_VERSION} (linux-amd64, verified)`);
    console.log(outPath);
    return;
  }

  throw new Error(
    `download-sing-box: only linux amd64 is automated (platform=${platform} arch=${arch}). ` +
      `Install sing-box ${RELAY_SINGBOX_VERSION} manually and set SINGBOX_BIN.`,
  );
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}