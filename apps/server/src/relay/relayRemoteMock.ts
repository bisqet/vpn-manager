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