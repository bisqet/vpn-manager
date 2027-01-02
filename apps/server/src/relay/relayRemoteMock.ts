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

/** Simulates sequential sidecar reload script stdout (RESTARTED markers) in unit tests. */
export function mockSidecarReloadExecResponse(
  remoteScript: string,
): { code: 0; stdout: string; stderr: "" } | null {
  if (remoteScript.includes("___FILE___") || remoteScript.includes("if [ -f '")) {
    return null;
  }
  const runsSeq = /\/run\/vpn-manager\/(?:[^/\s]+-)?sidecar-reload-seq\.sh/.test(remoteScript);
  const runsLegacy =
    remoteScript.includes("vpn-relay-reload-sidecars.sh") &&
    (remoteScript.includes("[ -x ") || remoteScript.includes("/usr/local/sbin/vpn-relay-reload-sidecars.sh"));
  if (!runsSeq && !runsLegacy) {
    return null;
  }
  const units = new Set<string>();
  for (const m of remoteScript.matchAll(/systemctl (?:restart|try-reload-or-restart) '([^']+)'/g)) {
    units.add(m[1]!);
  }
  for (const m of remoteScript.matchAll(/test-(?:hy2-b|hy2|tuic|vless-vision|xray-exit|selfsteal-caddy)(?:-[^\s'"]+)?\.service/g)) {
    units.add(m[0]!);
  }
  const pairNs = remoteScript.match(/\/run\/vpn-manager\/([^-]+)-sidecar-reload-seq\.sh/)?.[1];
  if (pairNs && units.size === 0) {
    for (const base of ["hy2", "hy2-b", "tuic", "vless-vision", "xray-exit", "selfsteal-caddy"]) {
      const u =
        base === "hy2-b"
          ? `test-hy2-b-${pairNs}.service`
          : base === "selfsteal-caddy"
            ? `test-selfsteal-caddy-${pairNs}.service`
            : `test-${base}-${pairNs}.service`;
      units.add(u);
    }
  }
  if (units.size === 0 && remoteScript.includes("/run/vpn-manager/sidecar-reload-seq.sh")) {
    for (const u of ["test-hy2.service", "test-hy2-b.service", "test-tuic.service", "test-vless-vision.service"]) {
      units.add(u);
    }
  }
  if (units.size === 0 && remoteScript.includes("vpn-relay-reload-sidecars")) {
    for (const u of ["test-hy2.service", "test-tuic.service", "test-vless-vision.service"]) {
      units.add(u);
    }
  }
  if (units.size === 0) {
    return { code: 0, stdout: "", stderr: "" };
  }
  return {
    code: 0,
    stdout: `${[...units].map((u) => `RESTARTED ${u}`).join("\n")}\n`,
    stderr: "",
  };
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