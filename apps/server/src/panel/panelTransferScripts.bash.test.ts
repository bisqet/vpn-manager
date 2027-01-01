import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  renderRelayRuntimeDirsPreserveBeforeWipeShell,
  renderRelayRuntimeDirsRestoreAfterStageShell,
} from "./panelTransferScripts";

function renderStageUnpackPreserveScript(archivePath: string): string {
  const escapedArchive = archivePath.replace(/'/g, "'\\''");
  return `set -euo pipefail
VM_ROOT="\${VPN_MANAGER_OPT_ROOT:-/opt/vpn-manager}"
mkdir -p "$VM_ROOT"
${renderRelayRuntimeDirsPreserveBeforeWipeShell()}
find "$VM_ROOT" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
tar -xzf '${escapedArchive}' -C "$VM_ROOT"
${renderRelayRuntimeDirsRestoreAfterStageShell()}
`;
}

function runBash(script: string, env: Record<string, string>): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

describe("panelTransferScripts bash staging preserve", () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  function makeOptRoot(): string {
    const base = mkdtempSync(join(tmpdir(), "stage-preserve-"));
    tempRoots.push(base);
    const vmRoot = join(base, "opt", "vpn-manager");
    mkdirSync(vmRoot, { recursive: true });
    return vmRoot;
  }

  test("preserves sidecars, geo, test-hy2, and relative symlinks across unpack", () => {
    const vmRoot = makeOptRoot();
    const parent = join(vmRoot, "..");
    mkdirSync(join(vmRoot, "sidecars"), { recursive: true });
    writeFileSync(join(vmRoot, "sidecars", "hy2.yaml"), "keep-sidecar\n");
    mkdirSync(join(vmRoot, "geo"), { recursive: true });
    writeFileSync(join(vmRoot, "geo", "ip.dat"), "geo-db\n");
    mkdirSync(join(vmRoot, "test-hy2"), { recursive: true });
    writeFileSync(join(vmRoot, "test-hy2", "config.yaml"), "listen: 443\n");
    symlinkSync("../sidecars/hy2.yaml", join(vmRoot, "test-hy2", "link.yaml"));

    const archiveDir = mkdtempSync(join(tmpdir(), "stage-archive-"));
    tempRoots.push(archiveDir);
    writeFileSync(join(archiveDir, "README.md"), "new code\n");
    const archivePath = join(archiveDir, "code.tar.gz");
    const tar = spawnSync("tar", ["-czf", archivePath, "-C", archiveDir, "README.md"], {
      encoding: "utf8",
    });
    expect(tar.status).toBe(0);

    const script = renderStageUnpackPreserveScript(archivePath);
    const result = runBash(script, { VPN_MANAGER_OPT_ROOT: vmRoot });
    expect(result.status).toBe(0);

    expect(readFileSync(join(vmRoot, "sidecars", "hy2.yaml"), "utf8")).toBe("keep-sidecar\n");
    expect(readFileSync(join(vmRoot, "geo", "ip.dat"), "utf8")).toBe("geo-db\n");
    expect(readFileSync(join(vmRoot, "test-hy2", "config.yaml"), "utf8")).toBe("listen: 443\n");
    expect(readFileSync(join(vmRoot, "test-hy2", "link.yaml"), "utf8")).toBe("keep-sidecar\n");
    expect(readFileSync(join(vmRoot, "README.md"), "utf8")).toBe("new code\n");
    expect(readdirSync(parent).some((n) => n.startsWith(".vpn-manager-preserve."))).toBe(false);
  });

  test("EXIT trap restores preserved dirs when tar fails", () => {
    const vmRoot = makeOptRoot();
    mkdirSync(join(vmRoot, "test-hy2"), { recursive: true });
    writeFileSync(join(vmRoot, "test-hy2", "config.yaml"), "before-fail\n");

    const badArchive = join(vmRoot, "..", "not-a-valid-archive.tar.gz");
    writeFileSync(badArchive, "not gzip");

    const script = `set -euo pipefail
VM_ROOT="\${VPN_MANAGER_OPT_ROOT:-/opt/vpn-manager}"
mkdir -p "$VM_ROOT"
${renderRelayRuntimeDirsPreserveBeforeWipeShell()}
find "$VM_ROOT" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
tar -xzf '${badArchive.replace(/'/g, "'\\''")}' -C "$VM_ROOT"
`;
    const result = runBash(script, { VPN_MANAGER_OPT_ROOT: vmRoot });
    expect(result.status).not.toBe(0);
    expect(readFileSync(join(vmRoot, "test-hy2", "config.yaml"), "utf8")).toBe("before-fail\n");
  });

  test("moves archive-recreated preserved dir aside instead of deleting operator data", () => {
    const vmRoot = makeOptRoot();
    mkdirSync(join(vmRoot, "sidecars"), { recursive: true });
    writeFileSync(join(vmRoot, "sidecars", "live.yaml"), "operator\n");

    const archiveDir = mkdtempSync(join(tmpdir(), "stage-archive-dup-"));
    tempRoots.push(archiveDir);
    const payloadRoot = join(archiveDir, "payload");
    mkdirSync(join(payloadRoot, "sidecars"), { recursive: true });
    writeFileSync(join(payloadRoot, "sidecars", "live.yaml"), "from-archive\n");
    writeFileSync(join(payloadRoot, "app.txt"), "staged\n");
    const archivePath = join(archiveDir, "code.tar.gz");
    const tar = spawnSync("tar", ["-czf", archivePath, "-C", payloadRoot, "."], { encoding: "utf8" });
    expect(tar.status).toBe(0);

    const result = runBash(renderStageUnpackPreserveScript(archivePath), { VPN_MANAGER_OPT_ROOT: vmRoot });
    expect(result.status).toBe(0);
    expect(readFileSync(join(vmRoot, "sidecars", "live.yaml"), "utf8")).toBe("operator\n");
    const fromArchive = readdirSync(vmRoot).find((n) => n.startsWith("sidecars.from-archive."));
    expect(fromArchive).toBeDefined();
    expect(readFileSync(join(vmRoot, fromArchive!, "live.yaml"), "utf8")).toBe("from-archive\n");
  });
});