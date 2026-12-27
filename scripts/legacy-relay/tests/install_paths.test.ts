import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const PASSTHROUGH = join(ROOT, "install-cdn-origin-passthrough.sh");
const NGINX_INSTALL = join(ROOT, "install-nginx-subs-alt.sh");
const XRAY_INSTALL = join(ROOT, "install-cdn-xray-profile.sh");
const FIXTURE_BUILD = join(ROOT, "fixtures", "synthetic_build.py");
const FIXTURE_INDENTED = join(ROOT, "fixtures", "synthetic_build_indented.py");

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function mkRoot() {
  const root = mkdtempSync(join(tmpdir(), "legacy-relay-root-"));
  tempDirs.push(root);
  mkdirSync(join(root, "etc/systemd/system"), { recursive: true });
  mkdirSync(join(root, "etc/nginx/snippets"), { recursive: true });
  mkdirSync(join(root, "usr/local/bin"), { recursive: true });
  mkdirSync(join(root, "var/lib/vpn-subs-alt"), { recursive: true });
  mkdirSync(join(root, "bin"), { recursive: true });
  return root;
}

function writeStub(root: string, name: string, body: string) {
  const p = join(root, "bin", name);
  writeFileSync(p, body);
  chmodSync(p, 0o755);
  return p;
}

describe("install path: CDN origin passthrough", () => {
  test("fresh install succeeds when port is free (stub ss)", () => {
    const root = mkRoot();
    const log = join(root, "systemctl.log");
    const proxyd = writeStub(root, "systemd-socket-proxyd", "#!/bin/sh\nexit 0\n");
    writeStub(
      root,
      "ss",
      "#!/bin/sh\n# no listeners\nexit 0\n",
    );
    writeStub(
      root,
      "systemctl",
      `#!/bin/sh\necho "$@" >> "${log}"\nexit 0\n`,
    );

    const r = spawnSync(
      "bash",
      [PASSTHROUGH, "18443", "origin.example.test", "443", "vpn-cdn-origin-passthrough"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          LEGACY_RELAY_ROOT: root,
          SYSTEMD_SOCKET_PROXYD: proxyd,
          SS_CMD: join(root, "bin/ss"),
          SYSTEMCTL_CMD: join(root, "bin/systemctl"),
        },
      },
    );
    expect(r.status).toBe(0);
    const socketUnit = readFileSync(
      join(root, "etc/systemd/system/vpn-cdn-origin-passthrough.socket"),
      "utf8",
    );
    expect(socketUnit).toContain("ListenStream=0.0.0.0:18443");
    expect(socketUnit).not.toContain("IPV6Only");
    const serviceUnit = readFileSync(
      join(root, "etc/systemd/system/vpn-cdn-origin-passthrough.service"),
      "utf8",
    );
    expect(serviceUnit).toContain("--connections-max=4096 origin.example.test:443");
    expect(serviceUnit).not.toContain("User=nobody");
    const logText = readFileSync(log, "utf8");
    expect(logText).toMatch(/restart vpn-cdn-origin-passthrough\.socket/);
  });

  test("fresh install failure removes created units", () => {
    const root = mkRoot();
    const proxyd = writeStub(root, "systemd-socket-proxyd", "#!/bin/sh\nexit 0\n");
    writeStub(root, "ss", "#!/bin/sh\nexit 0\n");
    writeStub(root, "systemctl", '#!/bin/sh\nif echo "$@" | grep -q enable; then exit 1; fi\nexit 0\n');

    const r = spawnSync("bash", [PASSTHROUGH, "9443", "origin.example.test", "443"], {
      encoding: "utf8",
      env: {
        ...process.env,
        LEGACY_RELAY_ROOT: root,
        SYSTEMD_SOCKET_PROXYD: proxyd,
        SS_CMD: join(root, "bin/ss"),
        SYSTEMCTL_CMD: join(root, "bin/systemctl"),
      },
    });
    expect(r.status).not.toBe(0);
    expect(existsSync(join(root, "etc/systemd/system/vpn-cdn-origin-passthrough.socket"))).toBe(false);
    expect(existsSync(join(root, "etc/systemd/system/vpn-cdn-origin-passthrough.service"))).toBe(false);
    const rollbackDir = join(root, "var/backups/vpn-manager-legacy-relay");
    if (existsSync(rollbackDir)) {
      expect(readdirSync(rollbackDir).some((n) => n.includes(".bak"))).toBe(false);
    }
  });
});

describe("install path: nginx subs-alt", () => {
  test("install writes self-contained ensure script and env for systemd", () => {
    const root = mkRoot();
    const shared = join(root, "etc/nginx/snippets/shared.conf");
    writeFileSync(shared, "server { listen 80; }\n");
    const reloadLog = join(root, "reload.log");
    writeStub(root, "systemctl", "#!/bin/sh\necho $@ >> " + reloadLog + "\nexit 0\n");
    const nginxOk = writeStub(root, "nginx-test", "#!/bin/sh\nexit 0\n");
    const nginxReload = writeStub(root, "nginx-reload", `#!/bin/sh\necho reload >> "${reloadLog}"\nexit 0\n`);

    const r = spawnSync("bash", [NGINX_INSTALL, shared, "subs.example.test", "127.0.0.1:8790"], {
      encoding: "utf8",
      env: {
        ...process.env,
        LEGACY_RELAY_ROOT: root,
        SYSTEMCTL_CMD: join(root, "bin/systemctl"),
        NGINX_TEST_CMD: join(root, "bin/nginx-test"),
        NGINX_RELOAD_CMD: join(root, "bin/nginx-reload"),
      },
    });
    expect(r.status).toBe(0);

    const installedEnsure = join(root, "usr/local/bin/ensure-vpn-subs-alt-include.sh");
    const ensureText = readFileSync(installedEnsure, "utf8");
    expect(ensureText).not.toContain("lib/idempotent.sh");
    expect(ensureText).toContain("legacy_relay_backup_file_outside");

    const envFile = join(root, "var/lib/vpn-subs-alt/ensure.env");
    expect(readFileSync(envFile, "utf8")).toContain(`SHARED_SNIPPET_PATH=${shared}`);

    const serviceUnit = readFileSync(join(root, "etc/systemd/system/vpn-subs-alt-ensure.service"), "utf8");
    expect(serviceUnit).toContain(`EnvironmentFile=-${envFile}`);

    const sharedAfter = readFileSync(shared, "utf8");
    expect(sharedAfter).toContain(`include ${root}/etc/nginx/snippets/vpn-subs-alt-location.conf`);
    expect(readdirSync(join(root, "etc/nginx/snippets")).every((n) => !n.includes(".bak"))).toBe(true);

    const alt = readFileSync(join(root, "etc/nginx/snippets/vpn-subs-alt-location.conf"), "utf8");
    expect(alt).toContain("proxy_hide_header Cache-Control");
  });

  test("uninstall removes include before deleting alt snippet", () => {
    const root = mkRoot();
    const shared = join(root, "etc/nginx/snippets/shared.conf");
    writeFileSync(shared, "server { listen 80; }\n");
    writeStub(root, "systemctl", "#!/bin/sh\nexit 0\n");
    const nginxOk = writeStub(root, "nginx-test", "#!/bin/sh\nexit 0\n");
    const nginxReload = writeStub(root, "nginx-reload", "#!/bin/sh\nexit 0\n");

    spawnSync("bash", [NGINX_INSTALL, shared, "subs.example.test"], {
      encoding: "utf8",
      env: {
        ...process.env,
        LEGACY_RELAY_ROOT: root,
        SYSTEMCTL_CMD: join(root, "bin/systemctl"),
        NGINX_TEST_CMD: join(root, "bin/nginx-test"),
        NGINX_RELOAD_CMD: join(root, "bin/nginx-reload"),
      },
    });

    const uninstall = spawnSync("bash", [NGINX_INSTALL, "--uninstall"], {
      encoding: "utf8",
      env: {
        ...process.env,
        LEGACY_RELAY_ROOT: root,
        SYSTEMCTL_CMD: join(root, "bin/systemctl"),
        NGINX_TEST_CMD: join(root, "bin/nginx-test"),
        NGINX_RELOAD_CMD: join(root, "bin/nginx-reload"),
      },
    });
    expect(uninstall.status).toBe(0);
    expect(readFileSync(shared, "utf8")).toBe("server { listen 80; }\n");
    expect(existsSync(join(root, "etc/nginx/snippets/vpn-subs-alt-location.conf"))).toBe(false);
  });

  test("reinstall with new hostname reloads when include already present", () => {
    const root = mkRoot();
    const shared = join(root, "etc/nginx/snippets/shared.conf");
    writeFileSync(shared, "server { listen 80; }\n");
    writeStub(root, "systemctl", "#!/bin/sh\nexit 0\n");
    const reloadLog = join(root, "reload.log");
    writeFileSync(reloadLog, "");
    const nginxOk = writeStub(root, "nginx-test", "#!/bin/sh\nexit 0\n");
    const nginxReload = writeStub(
      root,
      "nginx-reload",
      `#!/bin/sh\necho reload >> "${reloadLog}"\nexit 0\n`,
    );
    const env = {
      ...process.env,
      LEGACY_RELAY_ROOT: root,
      SYSTEMCTL_CMD: join(root, "bin/systemctl"),
      NGINX_TEST_CMD: join(root, "bin/nginx-test"),
      NGINX_RELOAD_CMD: join(root, "bin/nginx-reload"),
    };

    spawnSync("bash", [NGINX_INSTALL, shared, "old.example.test"], { encoding: "utf8", env });
    const before = readFileSync(join(root, "etc/nginx/snippets/vpn-subs-alt-location.conf"), "utf8");
    expect(before).toContain("old.example.test");
    writeFileSync(reloadLog, "");

    const again = spawnSync("bash", [NGINX_INSTALL, shared, "new.example.test", "127.0.0.1:8800"], {
      encoding: "utf8",
      env,
    });
    expect(again.status).toBe(0);
    const after = readFileSync(join(root, "etc/nginx/snippets/vpn-subs-alt-location.conf"), "utf8");
    expect(after).toContain("new.example.test");
    expect(after).toContain("127.0.0.1:8800");
    expect(readFileSync(reloadLog, "utf8").split("\n").filter(Boolean).length).toBeGreaterThan(0);
  });

  test("reinstall rolls back ensure script and state files when systemctl enable fails", () => {
    const root = mkRoot();
    const shared = join(root, "etc/nginx/snippets/shared.conf");
    writeFileSync(shared, "server { listen 80; }\n");
    writeStub(root, "nginx-test", "#!/bin/sh\nexit 0\n");
    writeStub(root, "nginx-reload", "#!/bin/sh\nexit 0\n");
    const envBase = {
      ...process.env,
      LEGACY_RELAY_ROOT: root,
      SYSTEMCTL_CMD: join(root, "bin/systemctl"),
      NGINX_TEST_CMD: join(root, "bin/nginx-test"),
      NGINX_RELOAD_CMD: join(root, "bin/nginx-reload"),
    };
    writeStub(root, "systemctl", "#!/bin/sh\nexit 0\n");

    expect(spawnSync("bash", [NGINX_INSTALL, shared, "subs.example.test"], { encoding: "utf8", env: envBase }).status).toBe(0);

    const installedEnsure = join(root, "usr/local/bin/ensure-vpn-subs-alt-include.sh");
    const envFile = join(root, "var/lib/vpn-subs-alt/ensure.env");
    const installConf = join(root, "var/lib/vpn-subs-alt/install.conf");
    writeFileSync(installedEnsure, "# prior-ensure-marker\n");
    writeFileSync(envFile, "PRIOR_ENV=1\n");
    writeFileSync(installConf, "PRIOR_INSTALL=1\n");

    writeStub(
      root,
      "systemctl",
      '#!/bin/sh\nif echo "$@" | grep -q enable && echo "$@" | grep -q vpn-subs-alt; then exit 1; fi\nexit 0\n',
    );

    const fail = spawnSync("bash", [NGINX_INSTALL, shared, "other.example.test"], { encoding: "utf8", env: envBase });
    expect(fail.status).not.toBe(0);
    expect(readFileSync(installedEnsure, "utf8")).toBe("# prior-ensure-marker\n");
    expect(readFileSync(envFile, "utf8")).toBe("PRIOR_ENV=1\n");
    expect(readFileSync(installConf, "utf8")).toBe("PRIOR_INSTALL=1\n");
  });

  test("fresh install rolls back when systemctl enable fails", () => {
    const root = mkRoot();
    const shared = join(root, "etc/nginx/snippets/shared.conf");
    writeFileSync(shared, "server { listen 80; }\n");
    writeStub(root, "nginx-test", "#!/bin/sh\nexit 0\n");
    writeStub(root, "nginx-reload", "#!/bin/sh\nexit 0\n");
    writeStub(
      root,
      "systemctl",
      '#!/bin/sh\nif echo "$@" | grep -q enable && echo "$@" | grep -q vpn-subs-alt; then exit 1; fi\nexit 0\n',
    );

    const r = spawnSync("bash", [NGINX_INSTALL, shared, "subs.example.test"], {
      encoding: "utf8",
      env: {
        ...process.env,
        LEGACY_RELAY_ROOT: root,
        SYSTEMCTL_CMD: join(root, "bin/systemctl"),
        NGINX_TEST_CMD: join(root, "bin/nginx-test"),
        NGINX_RELOAD_CMD: join(root, "bin/nginx-reload"),
      },
    });
    expect(r.status).not.toBe(0);
    expect(existsSync(join(root, "etc/nginx/snippets/vpn-subs-alt-location.conf"))).toBe(false);
    expect(readFileSync(shared, "utf8")).toBe("server { listen 80; }\n");
  });
});

describe("install path: CDN xray profile patch", () => {
  test("--dry-run does not modify build.py bytes", () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-relay-xray-patch-"));
    tempDirs.push(dir);
    cpSync(FIXTURE_BUILD, join(dir, "build.py"));
    const before = readFileSync(join(dir, "build.py"));
    const r = spawnSync("bash", [XRAY_INSTALL, "--dry-run", dir], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(readFileSync(join(dir, "build.py")).equals(before)).toBe(true);
  });

  test("patches indented build.py and uninstall unpatches in place", () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-relay-xray-indent-"));
    tempDirs.push(dir);
    cpSync(FIXTURE_INDENTED, join(dir, "build.py"));
    writeFileSync(join(dir, "build.py"), `# keep-me\n${readFileSync(join(dir, "build.py"), "utf8")}`);

    const install = spawnSync("bash", [XRAY_INSTALL, dir], { encoding: "utf8" });
    expect(install.status).toBe(0);
    const patched = readFileSync(join(dir, "build.py"), "utf8");
    expect(patched).toContain("_cdn_xray_profiles(px, u)");
    expect(patched).toMatch(/^\s{12}add\(f"\{t\}\/xray\.json"/m);

    const uninstall = spawnSync("bash", [XRAY_INSTALL, "--uninstall", dir], { encoding: "utf8" });
    expect(uninstall.status).toBe(0);
    const finalText = readFileSync(join(dir, "build.py"), "utf8");
    expect(finalText.startsWith("# keep-me\n")).toBe(true);
    expect(finalText).toContain('json.dumps([px],ensure_ascii=False)');
    expect(existsSync(join(dir, "cdn_xray_profile.py"))).toBe(false);
  });

  test("reinstall succeeds without leaving staged module backup files", () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-relay-xray-reinstall-"));
    tempDirs.push(dir);
    const rollbackDir = join(dir, "rollback");
    mkdirSync(rollbackDir, { recursive: true });
    cpSync(FIXTURE_BUILD, join(dir, "build.py"));
    const env = { ...process.env, LEGACY_RELAY_ROLLBACK_DIR: rollbackDir };
    expect(spawnSync("bash", [XRAY_INSTALL, dir], { encoding: "utf8", env }).status).toBe(0);
    expect(spawnSync("bash", [XRAY_INSTALL, dir], { encoding: "utf8", env }).status).toBe(0);
    expect(existsSync(join(rollbackDir, "cdn_xray_profile.py.bak"))).toBe(false);
  });

  test("failed reinstall keeps pre-existing build.py backup bytes", () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-relay-xray-keep-bak-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "build.py"), "def cdn_link(u):\n  raise RuntimeError('broken')\n");
    const backup = join(dir, "build.py.vpnmgr-legacy-relay.bak");
    writeFileSync(backup, "operator-preserved-backup\n");
    const r = spawnSync("bash", [XRAY_INSTALL, dir], { encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(readFileSync(backup, "utf8")).toBe("operator-preserved-backup\n");
  });

  test("installed cdn_xray_profile.py matches build.py owner and mode", () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-relay-xray-owner-"));
    tempDirs.push(dir);
    cpSync(FIXTURE_BUILD, join(dir, "build.py"));
    chmodSync(join(dir, "build.py"), 0o600);
    const buildStat = statSync(join(dir, "build.py"));
    expect(spawnSync("bash", [XRAY_INSTALL, dir], { encoding: "utf8" }).status).toBe(0);
    const moduleStat = statSync(join(dir, "cdn_xray_profile.py"));
    expect(moduleStat.mode & 0o777).toBe(buildStat.mode & 0o777);
    expect(moduleStat.uid).toBe(buildStat.uid);
    expect(moduleStat.gid).toBe(buildStat.gid);
  });

  test("uninstall keeps module when unpatch fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-relay-xray-bad-uninstall-"));
    tempDirs.push(dir);
    cpSync(FIXTURE_BUILD, join(dir, "build.py"));
    expect(spawnSync("bash", [XRAY_INSTALL, dir], { encoding: "utf8" }).status).toBe(0);
    rmSync(join(dir, "build.py.vpnmgr-legacy-relay.bak"));
    const body = readFileSync(join(dir, "build.py"), "utf8");
    writeFileSync(join(dir, "build.py"), body.replace(MARKER_PLACEHOLDER(), "# corrupted marker"), "utf8");
    const bad = spawnSync("bash", [XRAY_INSTALL, "--uninstall", dir], { encoding: "utf8" });
    expect(bad.status).not.toBe(0);
    expect(existsSync(join(dir, "cdn_xray_profile.py"))).toBe(true);
  });
});

function MARKER_PLACEHOLDER() {
  return "# vpn-manager legacy-relay cdn xray patch";
}