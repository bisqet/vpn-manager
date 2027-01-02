import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

/** Answers readRemoteSha256HexByPath / readRemoteAppliedStampByConfigPath style probes in tests. */
export function mockSidecarStampProbeResponse(
  remoteScript: string,
): { code: 0; stdout: string; stderr: "" } | null {
  if (remoteScript.includes(".applied-sha256") || remoteScript.includes("/unit-runtime/")) {
    const stamps = remoteScript.match(/(\.applied-sha256|unit-runtime\/[^']+\.applied-sha256)/g)?.length ?? 1;
    return { code: 0, stdout: `${"__MISSING__\n".repeat(stamps)}`, stderr: "" };
  }
  if (remoteScript.includes("sha256sum") && remoteScript.includes("for p in")) {
    const quoted = remoteScript.match(/'([^']+)'/g) ?? [];
    const paths = quoted.filter((q) => !q.includes("applied-sha256"));
    const n = Math.max(paths.length, 1);
    return { code: 0, stdout: `${"__MISSING__\n".repeat(n)}`, stderr: "" };
  }
  return null;
}

export function renderStubSystemctlForSidecarReload(): string {
  return `#!/bin/bash
set -euo pipefail
case "\${1:-}" in
  cat) exit 0 ;;
  restart|try-reload-or-restart) exit 0 ;;
  is-active) exit 0 ;;
  show) printf '' ;;
esac
exit 0
`;
}

const SIDEcarReloadFakePathPrefixes = [
  "/opt/vpn-manager",
  "/run/vpn-manager",
  "/etc/vpn-manager",
  "/etc/vpn-relay",
  "/var/lib/vpn-backbone",
  "/var/lib",
  "/root",
];

function remapSidecarReloadPathsToFakeRoot(content: string, fakeRoot: string): string {
  let out = content;
  for (const prefix of [...SIDEcarReloadFakePathPrefixes].sort((a, b) => b.length - a.length)) {
    out = out.split(prefix).join(join(fakeRoot, prefix.slice(1)));
  }
  return out;
}

function ensureSidecarReloadStampDirs(scriptBody: string): void {
  for (const m of scriptBody.matchAll(/mkdir -p \$\(dirname '([^']+)'\)/g)) {
    mkdirSync(dirname(m[1]!), { recursive: true });
  }
  for (const m of scriptBody.matchAll(/mkdir -p '([^']+)'/g)) {
    mkdirSync(m[1]!, { recursive: true });
  }
  for (const m of scriptBody.matchAll(/>\s*'([^']+)'/g)) {
    const p = m[1]!;
    if (p.endsWith(".applied-sha256") || p.includes("/unit-runtime/")) {
      mkdirSync(dirname(p), { recursive: true });
    }
  }
}

function listenPortsFromSidecarReloadScript(content: string): number[] {
  const ports = new Set<number>();
  for (const m of content.matchAll(/grep -qE ':(\d+)\(\[\[:space:\]\]\|\$\)'/g)) {
    ports.add(Number(m[1]));
  }
  return [...ports].sort((a, b) => a - b);
}

function renderSsStubForListenPorts(ports: number[]): string {
  const portLines = ports.map((p) => `printf 'LISTEN 0 128 *:${p} *:*\\n'`).join("\n  ");
  const body =
    ports.length > 0
      ? `  ${portLines}`
      : `  printf 'LISTEN 0 128 *:443 *:*\\n'`;
  return `#!/bin/bash
if [[ " $* " == *" -ltnH "* ]] || [[ " $* " == *" -lunH "* ]]; then
${body}
fi
exit 0
`;
}

function writeSidecarReloadHelperStubs(binDir: string, scriptContent?: string): void {
  const listenPorts = scriptContent ? listenPortsFromSidecarReloadScript(scriptContent) : [];
  const stubs: Record<string, string> = {
    systemctl: renderStubSystemctlForSidecarReload(),
    ss: renderSsStubForListenPorts(listenPorts),
    journalctl: "#!/bin/bash\nexit 0\n",
    seq: "#!/bin/bash\nexec /usr/bin/seq \"$@\"\n",
    sleep: "#!/bin/bash\nexit 0\n",
    grep: "#!/bin/bash\nexec /usr/bin/grep \"$@\"\n",
  };
  for (const [name, body] of Object.entries(stubs)) {
    const p = join(binDir, name);
    writeFileSync(p, body);
    chmodSync(p, 0o755);
  }
}

/** Run uploaded sequential sidecar reload script (production uses bash on noexec /run). */
export function runSidecarReloadScriptContent(content: string): {
  code: number;
  stdout: string;
  stderr: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "sidecar-reload-exec-"));
  const fakeRoot = join(dir, "fake-root");
  mkdirSync(fakeRoot, { recursive: true });
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const patched = remapSidecarReloadPathsToFakeRoot(content, fakeRoot);
  writeSidecarReloadHelperStubs(binDir, patched);
  ensureSidecarReloadStampDirs(patched);
  const scriptPath = join(dir, "reload-seq.sh");
  writeFileSync(scriptPath, patched);
  chmodSync(scriptPath, 0o755);
  const r = spawnSync("bash", [scriptPath], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
  });
  rmSync(dir, { recursive: true, force: true });
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function parseBashSidecarReloadPath(remoteScript: string): string | null {
  const m = remoteScript.match(/bash\s+('([^']+)'|"([^"]+)"|([^\s;&]+))/);
  if (!m) return null;
  const path = (m[2] ?? m[3] ?? m[4])?.trim();
  if (!path || !path.includes("sidecar-reload-seq.sh")) return null;
  return path;
}

/**
 * When apply SSH runs bash on the seq reload script, execute the uploaded script body with a stub systemctl.
 */
export function executeSidecarReloadRemoteScript(
  remoteScript: string,
  uploadedFiles: Record<string, string>,
): { code: number; stdout: string; stderr: string } | null {
  if (remoteScript.includes("___FILE___") || remoteScript.includes("if [ -f '")) {
    return null;
  }
  if (remoteScript.includes("/docker/e2e-relay-activate.sh")) {
    return { code: 0, stdout: "", stderr: "" };
  }
  const seqPath = parseBashSidecarReloadPath(remoteScript);
  if (seqPath) {
    const body = uploadedFiles[seqPath];
    if (!body) {
      return { code: 1, stdout: "", stderr: `missing sidecar reload script ${seqPath}\n` };
    }
    return runSidecarReloadScriptContent(body);
  }
  if (
    remoteScript.includes("vpn-relay-reload-sidecars.sh") &&
    !remoteScript.includes("sidecar-reload-seq.sh")
  ) {
    const legacyPath = "/usr/local/sbin/vpn-relay-reload-sidecars.sh";
    const body = uploadedFiles[legacyPath];
    if (body) {
      return runSidecarReloadScriptContent(body);
    }
    return { code: 0, stdout: "", stderr: "" };
  }
  return null;
}

export function mockSidecarReloadExecResponse(
  remoteScript: string,
  uploadedFiles: Record<string, string> = {},
): { code: number; stdout: string; stderr: string } | null {
  return executeSidecarReloadRemoteScript(remoteScript, uploadedFiles);
}

/** SSH remote-file fetch mock for unit tests (matches relayRemote.ts marker protocol). */
export function mockRemoteFetchStdout(script: string, files: Record<string, string>): string {
  const out: string[] = [];
  for (const line of script.split("\n")) {
    const m = line.match(/if \[ -f '([^']+)' \]/);
    if (!m) continue;
    const p = m[1]!;
    const body = files[p];
    if (body === undefined) {
      out.push(`___MISSING___${p}___`);
      continue;
    }
    const bytes = Buffer.byteLength(body, "utf8");
    out.push(`___FILE___${p}___\n___BYTES___${bytes}___\n${body}___END___`);
  }
  out.push("___FETCH_DONE___");
  return out.join("\n");
}