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