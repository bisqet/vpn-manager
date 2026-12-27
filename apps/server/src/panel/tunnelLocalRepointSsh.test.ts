import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  buildTunnelLocalSshStdinPayload,
  parseTunnelLocalSshRemoteStdout,
  renderExecTunnelLocalSshOnPrimaryHostScript,
} from "./tunnelLocalRepointSsh";

describe("tunnelLocalRepointSsh remote wrapper", () => {
  test("base64 shell command round-trips payloads with single quotes", () => {
    const remoteScript = `set -euo pipefail
printf '%s' 'it\\'s fine'
echo "BRIDGE_REPOINT_OK"`;
    const payload = buildTunnelLocalSshStdinPayload(
      22_100,
      { user: "root", password: "pw'd" },
      remoteScript,
      5_000,
    );
    const dir = mkdtempSync(join(tmpdir(), "tunnel-ssh-stub-"));
    const stdinCapture = join(dir, "stdin.json");
    const stubPath = join(dir, "bun");
    writeFileSync(
      stubPath,
      `#!/bin/sh
cat > '${stdinCapture.replace(/'/g, `'\\''`)}'
printf '%s' '{"code":0,"stdout":"stub-ok","stderr":""}'
exit 0
`,
      { mode: 0o755 },
    );
    chmodSync(stubPath, 0o755);
    const scriptPath = join(dir, "tunnel-local-ssh-stdin.ts");
    const runScript = renderExecTunnelLocalSshOnPrimaryHostScript(payload, scriptPath, {
      prependBunPath: false,
    });
    const res = spawnSync("/bin/bash", ["-c", runScript], {
      env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir },
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    const parsed = parseTunnelLocalSshRemoteStdout(res.stdout ?? "");
    expect(parsed?.code).toBe(0);
    const captured = readFileSync(stdinCapture, "utf8");
    const decoded = JSON.parse(captured) as { script: string; password: string };
    expect(decoded.script).toContain("BRIDGE_REPOINT_OK");
    expect(decoded.script).toMatch(/it.*s fine/);
    expect(decoded.password).toBe("pw'd");
  });
});