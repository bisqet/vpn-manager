import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const INSTALLER = join(ROOT, "install-nginx-subs-alt.sh");
const ENSURE = join(ROOT, "ensure-vpn-subs-alt-include.sh");

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function mkEnv() {
  const dir = mkdtempSync(join(tmpdir(), "legacy-relay-nginx-"));
  tempDirs.push(dir);
  const snippets = join(dir, "snippets");
  const bin = join(dir, "bin");
  mkdirSync(snippets, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const log = join(dir, "nginx-test.log");
  return { dir, snippets, bin, log, shared: join(snippets, "shared.conf"), alt: join(snippets, "vpn-subs-alt-location.conf") };
}

describe("nginx subs-alt ensure", () => {
  test("--render-location documents GET/HEAD only and host guard", () => {
    const r = spawnSync("bash", [INSTALLER, "--render-location", "subs.example.test", "127.0.0.1:8790"], {
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("location ^~ /sub/");
    expect(r.stdout).toContain("$host != 'subs.example.test'");
    expect(r.stdout).toContain("limit_except GET HEAD");
    expect(r.stdout).toContain("access_log off");
    expect(r.stdout).toContain("gzip off");
    expect(r.stdout).toContain("proxy_set_header Host $host");
    expect(r.stdout).toContain("proxy_hide_header Cache-Control");
  });

  test("ensure prepends include, survives nginx -t failure rollback", () => {
    const env = mkEnv();
    writeFileSync(env.shared, "server { listen 80; }\n");
    writeFileSync(env.alt, "# alt\n");
    writeFileSync(join(env.bin, "nginx-test-fail"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(env.bin, "nginx-test-fail"), 0o755);

    const before = readFileSync(env.shared, "utf8");
    const r = spawnSync("bash", [ENSURE], {
      encoding: "utf8",
      env: {
        ...process.env,
        SHARED_SNIPPET_PATH: env.shared,
        ALT_SNIPPET_PATH: env.alt,
        INCLUDE_LINE: `include ${env.alt};`,
        NGINX_TEST_CMD: join(env.bin, "nginx-test-fail"),
        NGINX_RELOAD_CMD: "",
        VPN_SUBS_ALT_BACKUP_DIR: join(env.dir, "backups"),
      },
    });
    expect(r.status).not.toBe(0);
    expect(readFileSync(env.shared, "utf8")).toBe(before);
    expect(existsSync(join(env.dir, "backups"))).toBe(false);
  });

  test("ensure is no-op when include present; re-applies after snippet regeneration", () => {
    const env = mkEnv();
    const includeLine = `include ${env.alt};`;
    writeFileSync(env.alt, "# alt\n");
    writeFileSync(env.shared, `${includeLine}\nserver { }\n`);
    writeFileSync(join(env.bin, "nginx-test-ok"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(env.bin, "nginx-test-ok"), 0o755);

    const noop = spawnSync("bash", [ENSURE], {
      encoding: "utf8",
      env: {
        ...process.env,
        SHARED_SNIPPET_PATH: env.shared,
        ALT_SNIPPET_PATH: env.alt,
        INCLUDE_LINE: includeLine,
        NGINX_TEST_CMD: join(env.bin, "nginx-test-ok"),
        NGINX_RELOAD_CMD: "",
      },
    });
    expect(noop.status).toBe(0);
    expect(readFileSync(env.shared, "utf8")).toBe(`${includeLine}\nserver { }\n`);

    writeFileSync(env.shared, "server { listen 8080; }\n");
    const fix = spawnSync("bash", [ENSURE], {
      encoding: "utf8",
      env: {
        ...process.env,
        SHARED_SNIPPET_PATH: env.shared,
        ALT_SNIPPET_PATH: env.alt,
        INCLUDE_LINE: includeLine,
        NGINX_TEST_CMD: join(env.bin, "nginx-test-ok"),
        NGINX_RELOAD_CMD: "",
        VPN_SUBS_ALT_BACKUP_DIR: join(env.dir, "backups"),
      },
    });
    expect(fix.status).toBe(0);
    expect(readFileSync(env.shared, "utf8")).toBe(`${includeLine}\nserver { listen 8080; }\n`);
  });
});