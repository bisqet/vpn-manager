import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { withDefaultRelayConfig } from "./defaults";
import { buildRelayRollbackScript } from "./relayRollback";
import { buildRollbackScript } from "./relayApplyPaths";
import { relayPairConfigSchema } from "./types";

const minimalSecrets = {} as import("./types").RelayPairSecrets;

describe("CDN nginx rollback", () => {
  test("buildRelayRollbackScript restores every path from apply backup list", () => {
    const config = relayPairConfigSchema.parse(
      withDefaultRelayConfig({
        name: "p",
        entryAddresses: { ipv4: "203.0.113.1" },
        exitAddresses: { ipv4: "203.0.113.2" },
        cdnFallback: { enabled: true, deliveryDomain: "edge.example.test" },
      }),
    );
    const cdnPath = "/etc/nginx/conf.d/vpn-manager-cdn-origin.conf";
    const script = buildRelayRollbackScript("test-stamp", "exit", config, minimalSecrets, {
      backupPaths: [cdnPath, "/etc/vpn-relay/xray-cdn.json"],
      changedPaths: new Set([cdnPath]),
    });
    expect(script).toContain(cdnPath);
    expect(script).toMatch(/reload nginx|systemctl reload nginx/);
    expect(script).not.toContain("reload_nginx=0");
  });

  test("relayOps-style rollback uses manifest-driven nginx reload", () => {
    const config = relayPairConfigSchema.parse(
      withDefaultRelayConfig({
        name: "p",
        entryAddresses: { ipv4: "203.0.113.1" },
        exitAddresses: { ipv4: "203.0.113.2" },
      }),
    );
    const script = buildRelayRollbackScript("manual-stamp", "exit", config, minimalSecrets, {
      backupPaths: ["/etc/vpn-relay/xray-cdn.json"],
    });
    expect(script).toContain("reload_nginx=0");
    expect(script).toContain('grep -E \'^(present|absent) /etc/nginx/.*\\.conf$\'');
  });

  test("buildRollbackScript restores managed CDN conf paths listed only in MANIFEST", () => {
    const script = buildRollbackScript("s1", ["/etc/vpn-relay/foo"], "", { nginxReload: true });
    expect(script).toContain("/etc/nginx/conf.d/vpn-manager-cdn*.conf");
    expect(script).toContain('done < "$manifest"');
    expect(script).toContain("*..*) continue");
  });

  test("executing manual rollback reloads nginx when manifest lists a conf", () => {
    const root = mkdtempSync(join(tmpdir(), "rollback-test-"));
    const nginxRoot = join(root, "sandbox-etc/nginx");
    const vpnRelayRoot = join(root, "sandbox-etc/vpn-relay");
    const logPath = join(root, "nginx-actions.log");
    const fakeBin = join(root, "bin");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, "nginx"), `#!/bin/sh\necho nginx-t >> "${logPath}"\nexit 0\n`);
    writeFileSync(
      join(fakeBin, "systemctl"),
      `#!/bin/sh\nif [ "$1" = reload ] && [ "$2" = nginx ]; then echo reload-nginx >> "${logPath}"; fi\nexit 0\n`,
    );
    chmodSync(join(fakeBin, "nginx"), 0o755);
    chmodSync(join(fakeBin, "systemctl"), 0o755);

    const stamp = "manual-stamp";
    const backupRoot = join(root, "var/backups/vpn-manager-relay");
    const base = join(backupRoot, stamp);
    const confPath = join(nginxRoot, "conf.d/vpn-manager-cdn-test.conf");
    const confBackupRel = "etc/nginx/conf.d/vpn-manager-cdn-test.conf";
    mkdirSync(join(base, "etc/nginx/conf.d"), { recursive: true });
    writeFileSync(join(base, "MANIFEST"), `present ${confPath}\n`);
    writeFileSync(join(base, confBackupRel), "server {};\n");
    mkdirSync(join(nginxRoot, "conf.d"), { recursive: true });

    const config = relayPairConfigSchema.parse(
      withDefaultRelayConfig({
        name: "p",
        entryAddresses: { ipv4: "203.0.113.1" },
        exitAddresses: { ipv4: "203.0.113.2" },
      }),
    );
    const sandboxPath = (p: string) => {
      if (p.startsWith("/etc/nginx/")) return join(nginxRoot, p.slice("/etc/nginx/".length));
      if (p.startsWith("/etc/vpn-relay/")) return join(vpnRelayRoot, p.slice("/etc/vpn-relay/".length));
      return p;
    };
    let script = buildRelayRollbackScript(stamp, "exit", config, minimalSecrets, {
      backupPaths: [sandboxPath("/etc/nginx/conf.d/vpn-manager-cdn-test.conf")],
    });
    script = script.replaceAll("/var/backups/vpn-manager-relay", backupRoot);
    script = script.replaceAll("/etc/nginx/", `${nginxRoot}/`);
    script = script.replaceAll("/etc/vpn-relay/", `${vpnRelayRoot}/`);

    const res = spawnSync("bash", ["-c", script], {
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
    });
    if (res.status !== 0) {
      throw new Error(res.stderr?.toString() || res.stdout?.toString() || `exit ${res.status}`);
    }
    const log = readFileSync(logPath, "utf8");
    expect(log).toContain("nginx-t");
    expect(log).toContain("reload-nginx");

    const emptyRoot = mkdtempSync(join(tmpdir(), "rollback-empty-"));
    const emptyRelay = join(emptyRoot, "sandbox-etc/vpn-relay");
    const emptyBin = join(emptyRoot, "bin");
    const emptyLog = join(emptyRoot, "nginx-actions.log");
    mkdirSync(emptyBin, { recursive: true });
    writeFileSync(join(emptyBin, "nginx"), `#!/bin/sh\necho nginx-t >> "${emptyLog}"\nexit 0\n`);
    writeFileSync(
      join(emptyBin, "systemctl"),
      `#!/bin/sh\nif [ "$1" = reload ] && [ "$2" = nginx ]; then echo reload-nginx >> "${emptyLog}"; fi\nexit 0\n`,
    );
    chmodSync(join(emptyBin, "nginx"), 0o755);
    chmodSync(join(emptyBin, "systemctl"), 0o755);
    const emptyBase = join(emptyRoot, "var/backups/vpn-manager-relay", "empty-stamp");
    const relayFoo = join(emptyRelay, "foo");
    mkdirSync(join(emptyBase, "etc/vpn-relay"), { recursive: true });
    writeFileSync(join(emptyBase, "MANIFEST"), `present ${relayFoo}\n`);
    writeFileSync(join(emptyBase, "etc/vpn-relay/foo"), "x\n");
    mkdirSync(emptyRelay, { recursive: true });

    let emptyScript = buildRelayRollbackScript("empty-stamp", "exit", config, minimalSecrets, {
      backupPaths: [relayFoo],
    });
    emptyScript = emptyScript.replaceAll(
      "/var/backups/vpn-manager-relay",
      join(emptyRoot, "var/backups/vpn-manager-relay"),
    );
    emptyScript = emptyScript.replaceAll("/etc/vpn-relay/", `${emptyRelay}/`);
    spawnSync("bash", ["-c", emptyScript], {
      env: { ...process.env, PATH: `${emptyBin}:${process.env.PATH ?? ""}` },
    });
    expect(existsSync(emptyLog)).toBe(false);

    rmSync(root, { recursive: true, force: true });
    rmSync(emptyRoot, { recursive: true, force: true });
  });
});