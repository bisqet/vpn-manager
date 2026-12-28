import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { migrate } from "../db/migrate";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { allocatePortsForPair } from "./portAllocator";
import { withDefaultRelayConfig } from "./defaults";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import { generateRelayPairSecrets } from "./keys";
import { ensureRelayPairPortsOnApply, renderExitPortProbeScript } from "./relayPairPortsPreApply";
import { resolveIsolatedPaths } from "./isolation";
import type { SshExecFn } from "../vpn/sshExec";

const masterKey = crypto.getRandomValues(new Uint8Array(32));

describe("renderExitPortProbeScript", () => {
  test("ownership block emits tier2 ports and caddy pid from stubs", async () => {
    const pairId = 42;
    const bbNs = "bb-1-2";
    const paths = resolveIsolatedPaths(pairId, "exit", bbNs);
    const work = await mkdtemp(join(tmpdir(), "exit-probe-"));
    const bin = join(work, "bin");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(bin, { recursive: true });
    const nginxConf = join(work, "tier2.conf");
    await writeFile(
      nginxConf,
      `server {
  listen 25800 ssl;
  listen [::]:25800 ssl;
}
`,
    );
    await writeFile(
      join(bin, "ss"),
      `#!/bin/sh
echo 'tcp LISTEN 0 128 0.0.0.0:25800 0.0.0.0:* users:(("nginx",pid=11,fd=3),("nginx",pid=12,fd=3))'
echo 'tcp LISTEN 0 128 127.0.0.1:39000 0.0.0.0:* users:(("caddy",pid=99,fd=4))'
`,
      { mode: 0o755 },
    );
    await writeFile(
      join(bin, "systemctl"),
      `#!/bin/sh
if [ "$1" = "show" ]; then
  echo "99"
fi
`,
      { mode: 0o755 },
    );
    const script = renderExitPortProbeScript(
      { ...paths, nginxBackboneTier2Conf: nginxConf },
      true,
    );
    const scriptPath = join(work, "probe.sh");
    await writeFile(scriptPath, script, { mode: 0o755 });
    const proc = Bun.spawn(["bash", scriptPath], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
      stdout: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    const code = await proc.exited;
    expect(code).toBe(0);
    expect(out).toContain("OWN_CADDY_PID=99");
    expect(out).toContain("OWN_TIER2_NGINX_PORT=25800");
    expect(out).toContain("tcp LISTEN");
  });

  test("missing tier2 conf and stopped caddy emit no ownership lines", async () => {
    const paths = resolveIsolatedPaths(7, "exit", "bb-9-9");
    const work = await mkdtemp(join(tmpdir(), "exit-probe-miss-"));
    const bin = join(work, "bin");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "ss"), "#!/bin/sh\necho 'tcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:*'\n", {
      mode: 0o755,
    });
    await writeFile(join(bin, "systemctl"), '#!/bin/sh\necho "0"\n', { mode: 0o755 });
    const missingConf = join(work, "no-tier2.conf");
    const scriptPath = join(work, "probe.sh");
    await writeFile(
      scriptPath,
      renderExitPortProbeScript(
        { ...paths, nginxBackboneTier2Conf: missingConf },
        true,
      ),
      { mode: 0o755 },
    );
    const proc = Bun.spawn(["bash", scriptPath], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
      stdout: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(out).not.toContain("OWN_CADDY_PID=");
    expect(out).not.toContain("OWN_TIER2_NGINX_PORT=");
  });
});

describe("ensureRelayPairPortsOnApply owned listeners", () => {
  test("re-apply accepts own caddy and tier2 nginx on allocated exit ports", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const sshEnc = await encryptVpnPassword(masterKey, "pw");
    const entry = db
      .query<{ id: number }, [Uint8Array, Uint8Array]>(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('e', 'entry.t', 22, 'root', ?, ?) RETURNING id`,
      )
      .get(sshEnc.ciphertext, sshEnc.nonce)!.id;
    const exit = db
      .query<{ id: number }, [Uint8Array, Uint8Array]>(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('x', 'exit.t', 22, 'root', ?, ?) RETURNING id`,
      )
      .get(sshEnc.ciphertext, sshEnc.nonce)!.id;
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES (1, 'p', ?, ?, '{}', x'00', x'00')`,
    ).run(entry, exit);
    const allocated = allocatePortsForPair(db, {
      pairId: 1,
      entryProfileId: entry,
      exitProfileId: exit,
      effectiveBackboneMode: "censored",
    });
    const config = withDefaultRelayConfig({
      name: "p",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "exit.example" },
      allocatedPorts: allocated,
    });
    const secrets = await generateRelayPairSecrets();
    const enc = await encryptRelaySecrets(masterKey, secrets);
    db.query(`UPDATE relay_pairs SET config_json = ?, secrets_ciphertext = ?, secrets_nonce = ? WHERE id = 1`).run(
      JSON.stringify(config),
      enc.ciphertext,
      enc.nonce,
    );
    const caddyPort = allocated.exit.selfsteal_caddy!.port;
    const tier2Port = allocated.exit.bb_tier2_xhttp_tls!.port;
    const caddyPid = 4242;
    const exitSs = [
      `tcp LISTEN 0 128 127.0.0.1:${caddyPort} 0.0.0.0:* users:(("caddy",pid=${caddyPid},fd=3))`,
      `tcp LISTEN 0 128 0.0.0.0:${tier2Port} 0.0.0.0:* users:(("nginx",pid=1,fd=2),("nginx",pid=2,fd=2))`,
      `tcp LISTEN 0 128 [::]:${tier2Port} [::]:* users:(("nginx",pid=1,fd=3),("nginx",pid=2,fd=3))`,
    ].join("\n");
    const sshExec: SshExecFn = async ({ remoteScript }) => {
      if (remoteScript.includes("ss -H") && remoteScript.includes("systemctl show")) {
        return {
          code: 0,
          stdout: `${exitSs}\nOWN_CADDY_PID=${caddyPid}\nOWN_TIER2_NGINX_PORT=${tier2Port}\n`,
          stderr: "",
        };
      }
      if (remoteScript.includes("ss -H")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const result = await ensureRelayPairPortsOnApply({
      db,
      masterKey,
      relayPairId: 1,
      entryProfileId: entry,
      exitProfileId: exit,
      config,
      sshExec,
    });
    expect(result.exitReassignments).toHaveLength(0);
    expect(result.config.allocatedPorts?.exit.selfsteal_caddy?.port).toBe(caddyPort);
    expect(result.config.allocatedPorts?.exit.bb_tier2_xhttp_tls?.port).toBe(tier2Port);
  });
});