import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { openTestDatabase, testMasterKey } from "../../db/testDatabase";
import { encryptVpnPassword } from "../../crypto/vpnSecret";
import { withDefaultRelayConfig } from "../defaults";
import { DEFAULT_XHTTP_REALITY_SNI } from "../relaySidecarAuth";
import { enrichRelaySubscriberArtifacts } from "../relaySubscriberRealityEnrich";
import { generateRelayPairSecrets } from "../keys";
import { buildRelaySubscriberArtifacts } from "../relayExitSubscriptionBuild";
import { ensureSni443Allocations } from "./sniAllocator";
import { listHostSniAllocations } from "./hostSni443Db";
import {
  renderSni443LogrotateConf,
  SNI443_LOGROTATE_CONF,
  SNI443_POOL_PROTOCOL_ORDER,
} from "./constants";
import {
  buildStreamFrontRoutesFromHost,
  renderStreamFrontConf,
  validateStreamFrontMapKeys,
  websiteSnisExcludingRoutes,
} from "./renderStreamFront";
import { buildRelayRenderContext } from "../relayRenderContext";
import {
  replaceLoopbackListensWithPublic443,
  rewriteNginxHttpsListensToBackend,
  restoreNginxHttpsListensFromManifest,
  stripNginxProxyProtocolRealIp,
} from "./httpsListenMove";
import { renderSubscriptionNginxVhost } from "../../panel/panelNginx";
import { DEBIAN_STOCK_NGINX_DEFAULT_SITE } from "./debianStockDefaultSite";
import { cloneVlessLinkToPort443 } from "./subscriptionLinks";
import { relayPairConfigSchema } from "../types";
import { allocatePortsForPair } from "../portAllocator";
import { renderSni443HostApplyScript } from "./sni443Apply";
import { computeSni443FrontApplyFingerprint } from "./sni443RuntimeStamp";

describe("sni443 allocator", () => {
  test("xreality is allocated before yahoo in pool order", () => {
    expect(SNI443_POOL_PROTOCOL_ORDER[0]).toBe("xreality");
    expect(SNI443_POOL_PROTOCOL_ORDER[1]).toBe("yahoo");
  });

  test("keeps default SNIs when free on host", async () => {
    const db = openTestDatabase();
    const masterKey = testMasterKey();
    const sshEnc = await encryptVpnPassword(masterKey, "pw");
    const entry = db
      .query<{ id: number }, [Uint8Array, Uint8Array]>(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('e', '203.0.113.1', 22, 'root', ?, ?) RETURNING id`,
      )
      .get(sshEnc.ciphertext, sshEnc.nonce)!.id;
    const exit = db
      .query<{ id: number }, [Uint8Array, Uint8Array]>(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('x', '203.0.113.2', 22, 'root', ?, ?) RETURNING id`,
      )
      .get(sshEnc.ciphertext, sshEnc.nonce)!.id;
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, apply_status, secrets_ciphertext, secrets_nonce)
       VALUES (1, 'p', ?, ?, '{}', 'draft', x'00', x'00')`,
    ).run(entry, exit);
    const allocated = allocatePortsForPair(db, {
      pairId: 1,
      entryProfileId: entry,
      exitProfileId: exit,
      shareBackbone: false,
    });
    let config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.20", tlsName: "203-0-113-20.sslip.io" },
      allocatedPorts: allocated,
    });
    config = relayPairConfigSchema.parse({
      ...config,
      relayE2eDockerMode: true,
      sni443: { enabled: true },
    });
    const result = await ensureSni443Allocations(db, {
      pairId: 1,
      entryProfileId: entry,
      config,
      reservedWebsiteNames: new Set<string>(),
    });
    expect(result.allocated.xreality).toBe(DEFAULT_XHTTP_REALITY_SNI);
    expect(result.allocated.yahoo).not.toBe(DEFAULT_XHTTP_REALITY_SNI);
    expect(result.allocated.selfsteal).toBe("203-0-113-20.sslip.io");
  });
});

describe("hostSni443Db front membership", () => {
  test("includes applying and force-active pairs in stream front", async () => {
    const db = openTestDatabase();
    const sshEnc = await encryptVpnPassword(testMasterKey(), "pw");
    const entry = db
      .query<{ id: number }, [Uint8Array, Uint8Array]>(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('e', '203.0.113.3', 22, 'root', ?, ?) RETURNING id`,
      )
      .get(sshEnc.ciphertext, sshEnc.nonce)!.id;
    const exitA = db
      .query<{ id: number }, [Uint8Array, Uint8Array]>(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('xa', '203.0.113.4', 22, 'root', ?, ?) RETURNING id`,
      )
      .get(sshEnc.ciphertext, sshEnc.nonce)!.id;
    const exitB = db
      .query<{ id: number }, [Uint8Array, Uint8Array]>(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('xb', '203.0.113.5', 22, 'root', ?, ?) RETURNING id`,
      )
      .get(sshEnc.ciphertext, sshEnc.nonce)!.id;
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, apply_status, stopped_at, secrets_ciphertext, secrets_nonce)
       VALUES (10, 'a', ?, ?, '{}', 'applying', NULL, x'00', x'00'),
              (11, 'b', ?, ?, '{}', 'applied', datetime('now'), x'00', x'00')`,
    ).run(entry, exitA, entry, exitB);
    db.query(
      `INSERT INTO host_sni_allocations (vpn_profile_id, relay_pair_id, purpose, sni)
       VALUES (?, 10, 'vision', 'www.samsung.com'), (?, 11, 'vision', 'www.example.test')`,
    ).run(entry, entry);
    const rows = listHostSniAllocations(db, entry, { forceActiveInFrontPairIds: new Set([11]) });
    expect(rows.find((r) => r.pairId === 10)?.includeInFront).toBe(true);
    expect(rows.find((r) => r.pairId === 11)?.includeInFront).toBe(true);
  });
});

describe("renderStreamFront", () => {
  test("route SNIs are excluded from website https_local map", () => {
    const tlsSite = "203-0-113-20.sslip.io";
    const routes = [
      {
        pairId: 1,
        purpose: "selfsteal" as const,
        sni: tlsSite,
        entryPort: 40001,
        upstreamName: "p1_selfsteal",
      },
    ];
    const websites = websiteSnisExcludingRoutes([tlsSite, "sub.example.test"], routes);
    expect(websites).toEqual(["sub.example.test"]);
    const conf = renderStreamFrontConf({ websiteSnis: [tlsSite, "sub.example.test"], routes });
    expect(conf.match(new RegExp(`^\\s+${tlsSite.replace(/\./g, "\\.")}\\s+https_proxy_hop`, "m"))).toBeNull();
    expect(conf).toContain(`${tlsSite}                 p1_selfsteal`);
  });

  test("validateStreamFrontMapKeys rejects duplicate SNIs", () => {
    expect(() =>
      validateStreamFrontMapKeys({
        websiteSnis: ["a.test", "a.test"],
        routes: [],
      }),
    ).toThrow(/duplicate/);
  });

  test("selfsteal route when exit tlsName equals allocated selfsteal SNI passes nginx -t", () => {
    const nginx = spawnSync("nginx", ["-v"], { encoding: "utf8" });
    if (nginx.error || nginx.status !== 0) return;
    const tlsSite = "exit-selfsteal.example.test";
    const conf = renderStreamFrontConf({
      websiteSnis: ["sub.example.test"],
      routes: [
        {
          pairId: 1,
          purpose: "selfsteal",
          sni: tlsSite,
          entryPort: 40002,
          upstreamName: "p1_selfsteal",
        },
      ],
    });
    expect(conf).toContain(`${tlsSite}                 p1_selfsteal`);
    const dir = mkdtempSync(join(tmpdir(), "sni443-selfsteal-"));
    try {
      writeFileSync(join(dir, "stream.conf"), conf);
      const streamModuleCandidates = [
        "/usr/lib/nginx/modules/ngx_stream_module.so",
        "/usr/lib64/nginx/modules/ngx_stream_module.so",
      ];
      const loadModule = streamModuleCandidates.find((p) => existsSync(p));
      const loadLine = loadModule ? `load_module ${loadModule};\n` : "";
      const main = `${loadLine}events {}\nhttp { server { listen 127.0.0.1:1; return 444; } }\ninclude ${join(dir, "stream.conf")};\n`;
      writeFileSync(join(dir, "nginx.conf"), main);
      const test = spawnSync("nginx", ["-t", "-c", join(dir, "nginx.conf")], { encoding: "utf8" });
      if (test.status !== 0 && !loadModule) return;
      expect(test.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rendered stream.conf passes nginx -t when nginx is available", () => {
    const nginx = spawnSync("nginx", ["-v"], { encoding: "utf8" });
    if (nginx.error || nginx.status !== 0) return;

    const conf = renderStreamFrontConf({
      websiteSnis: ["sub.example.test"],
      routes: [
        {
          pairId: 2,
          purpose: "vision",
          sni: "www.samsung.com",
          entryPort: 39592,
          upstreamName: "p2_vision",
        },
      ],
    });
    const dir = mkdtempSync(join(tmpdir(), "sni443-nginx-"));
    try {
      writeFileSync(join(dir, "stream.conf"), conf);
      const streamModuleCandidates = [
        "/usr/lib/nginx/modules/ngx_stream_module.so",
        "/usr/lib64/nginx/modules/ngx_stream_module.so",
      ];
      const loadModule = streamModuleCandidates.find((p) => existsSync(p));
      const loadLine = loadModule ? `load_module ${loadModule};\n` : "";
      const main = `${loadLine}events {}\nhttp { server { listen 127.0.0.1:1; return 444; } }\ninclude ${join(dir, "stream.conf")};\n`;
      writeFileSync(join(dir, "nginx.conf"), main);
      const test = spawnSync("nginx", ["-t", "-c", join(dir, "nginx.conf")], { encoding: "utf8" });
      if (test.status !== 0 && !loadModule) return;
      expect(test.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("buildStreamFrontRoutesFromHost uses current allocated entry ports", () => {
    const config = relayPairConfigSchema.parse({
      ...withDefaultRelayConfig({
        name: "p",
        entryAddresses: { ipv4: "203.0.113.1" },
        exitAddresses: { ipv4: "203.0.113.2", tlsName: "exit.test" },
      }),
      relayE2eDockerMode: true,
      sni443: { enabled: true },
      allocatedPorts: {
        backboneLinkKey: "k",
        shareBackbone: false,
        entry: {
          vision: { port: 48_888, protocol: "tcp", bindScope: "public", purpose: "vision" },
        },
        exit: {},
      },
    });
    const ctx = buildRelayRenderContext({
      pairId: 5,
      entryProfileId: 1,
      exitProfileId: 2,
      config,
    });
    const routes = buildStreamFrontRoutesFromHost([
      {
        pairId: 5,
        config,
        allocations: { vision: "www.samsung.com" },
        includeInFront: true,
        ctx,
      },
    ]);
    expect(routes).toHaveLength(1);
    expect(routes[0]?.entryPort).toBe(48_888);
  });

  test("default sni maps to https_local and vpn backends skip proxy_protocol", () => {
    const conf = renderStreamFrontConf({
      websiteSnis: ["sub.example.test"],
      routes: [
        {
          pairId: 2,
          purpose: "vision",
          sni: "www.samsung.com",
          entryPort: 39592,
          upstreamName: "p2_vision",
        },
      ],
    });
    expect(conf).toContain("default                         https_proxy_hop");
    expect(conf).toContain("upstream https_local");
    expect(conf).toContain("upstream https_proxy_hop");
    expect(conf).toContain("listen 127.0.0.1:19043");
    expect(conf).toContain("proxy_protocol on");
    expect(conf).toContain("proxy_timeout 1h");
    expect(conf).toContain("server 127.0.0.1:39592");
    expect(conf).toContain("proxy_protocol off");
    expect(conf).not.toContain("proxy_protocol $sni443_send_proxy");
  });
});

describe("sni443 front runtime fingerprint", () => {
  test("fingerprint changes when stream conf changes", () => {
    const base = computeSni443FrontApplyFingerprint({
      streamConf: "a",
      httpsBackendPort: 18443,
      disableFront: false,
    });
    const other = computeSni443FrontApplyFingerprint({
      streamConf: "b",
      httpsBackendPort: 18443,
      disableFront: false,
    });
    expect(base).not.toBe(other);
  });
});

describe("sni443Apply host script", () => {
  test("stream module probe follows symlinks (grep -R) and reloads when present", () => {
    const script = renderSni443HostApplyScript({
      streamConf: "stream {}",
      httpsBackendPort: 10_443,
      disableFront: false,
      websiteSnisForVerify: [],
      routesForVerify: [],
      stamp: "unit",
    });
    expect(script).toContain("grep -R -q ngx_stream_module");
    expect(script).not.toContain("grep -R -l ngx_stream_module");
    expect(script).not.toContain("grep -rq ngx_stream_module");
    expect(script).toContain("_sni443_nginx_reload");
    expect(script).toContain("SNI443_STREAM_MODULE_INSTALLED=1");
    expect(script).not.toMatch(/SNI443_HTTPS_MIGRATED/);
    expect(script).toMatch(
      /\[ "\$\{SNI443_STREAM_MODULE_INSTALLED:-0\}" = "1" \]; then[\s\S]*_sni443_nginx_restart/,
    );
    const dir = mkdtempSync(join(tmpdir(), "sni443-mod-"));
    try {
      const avail = join(dir, "modules-available");
      const enabled = join(dir, "modules-enabled");
      mkdirSync(avail, { recursive: true });
      mkdirSync(enabled, { recursive: true });
      const mod = join(avail, "50-mod-stream.conf");
      writeFileSync(mod, "load_module modules/ngx_stream_module.so;\n");
      symlinkSync(mod, join(enabled, "50-mod-stream.conf"));
      const probe = spawnSync("grep", ["-R", "-l", "ngx_stream_module", enabled], {
        encoding: "utf8",
      });
      expect(probe.status).toBe(0);
      expect(probe.stdout.trim()).toContain("50-mod-stream.conf");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("creates stream log after reload then reopens logs", () => {
    const script = renderSni443HostApplyScript({
      streamConf: "stream {}",
      httpsBackendPort: 10_443,
      disableFront: false,
      websiteSnisForVerify: [],
      routesForVerify: [],
      stamp: "unit",
    });
    const reloadIdx = script.indexOf("_sni443_nginx_reload");
    const installIdx = script.indexOf('install -o www-data -g adm -m 640 /dev/null "$STREAM_LOG"');
    expect(reloadIdx).toBeGreaterThan(0);
    expect(installIdx).toBeGreaterThan(reloadIdx);
    expect(script).toContain("_sni443_nginx_reopen_logs");
  });

  test("logrotate config is valid for logrotate -d", () => {
    expect(renderSni443LogrotateConf()).not.toContain("/var/log/nginx/");
    expect(SNI443_LOGROTATE_CONF).toBe("/etc/logrotate.d/vpn-manager-sni443");
    const logrotateBin = spawnSync("command", ["-v", "logrotate"], { encoding: "utf8", shell: true });
    if (logrotateBin.status !== 0) {
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), "sni443-lr-"));
    const nginxLogDir = join(dir, "nginx-logs");
    mkdirSync(nginxLogDir);
    writeFileSync(join(nginxLogDir, "access.log"), "");
    writeFileSync(join(nginxLogDir, "error.log"), "");
    writeFileSync(join(nginxLogDir, "vpn-manager-sni443.log"), "");
    const sniLog = join(dir, "vpn-manager-sni443.log");
    writeFileSync(sniLog, "");
    const nginxGlob = join(dir, "nginx");
    writeFileSync(nginxGlob, `${nginxLogDir}/*.log {\n  daily\n  missingok\n  rotate 14\n}\n`);
    const sniConf = renderSni443LogrotateConf().replaceAll("/var/log/vpn-manager-sni443.log", sniLog);
    writeFileSync(join(dir, "vpn-manager-sni443"), sniConf);
    const r = spawnSync("logrotate", ["-d", "-s", join(dir, "status"), join(dir, "vpn-manager-sni443")], {
      encoding: "utf8",
    });
    const combined = spawnSync(
      "logrotate",
      ["-d", "-s", join(dir, "status-combined"), nginxGlob, join(dir, "vpn-manager-sni443")],
      { encoding: "utf8" },
    );
    const legacy = join(dir, "legacy");
    writeFileSync(
      legacy,
      `${join(nginxLogDir, "vpn-manager-sni443.log")} {\n  daily\n  missingok\n  rotate 3\n}\n`,
    );
    const legacyCombined = spawnSync(
      "logrotate",
      ["-d", "-s", join(dir, "status-legacy"), nginxGlob, legacy],
      { encoding: "utf8" },
    );
    rmSync(dir, { recursive: true, force: true });
    expect(r.status).toBe(0);
    expect(r.stderr + r.stdout).not.toContain("duplicate log entry");
    expect(combined.status).toBe(0);
    expect(combined.stderr + combined.stdout).not.toContain("duplicate log entry");
    expect(legacyCombined.stderr + legacyCombined.stdout).toContain("duplicate log entry");
  });

  test("discard partial enable removes logrotate conf", () => {
    const script = renderSni443HostApplyScript({
      streamConf: "stream {}",
      httpsBackendPort: 10_443,
      disableFront: false,
      websiteSnisForVerify: [],
      routesForVerify: [],
      stamp: "unit",
    });
    expect(script).toContain("rm -f '/etc/logrotate.d/vpn-manager-sni443'");
    expect(script).toContain("rm -f '/var/log/nginx/vpn-manager-sni443.log'");
  });

  test("curl http_code defaults to 000 on failure without concatenation", () => {
    const script = renderSni443HostApplyScript({
      streamConf: "stream {}",
      httpsBackendPort: 10_443,
      disableFront: false,
      websiteSnisForVerify: ["site.example.test"],
      routesForVerify: [],
      stamp: "unit",
    });
    expect(script).toContain("code=${code:-000}");
    expect(script).not.toMatch(/echo "000"\)/);
  });

  test("HTTPS verify uses shell SNI vars not quoted literals", () => {
    const script = renderSni443HostApplyScript({
      streamConf: "stream {}",
      httpsBackendPort: 10_443,
      disableFront: false,
      websiteSnisForVerify: ["site.example.test"],
      routesForVerify: [{ sni: "www.samsung.com", upstreamName: "p2_vision" }],
      stamp: "unit",
    });
    expect(script).toContain('"https://${SNI443_VERIFY_0}/"');
    expect(script).not.toMatch(/https:\/\/'/);
    expect(script).toContain("SNI443_ROUTE_LOG_OFF_0");
    expect(script).toContain("SNI443_ROUTE_TLS_OK_0");
    expect(script).toContain("backend=p2_vision");
    expect(script).not.toMatch(/route.*curl -k.*--http1\.0.*www\.samsung\.com/s);
    expect(script).toContain('rm -rf "$STREAM_DIR"');
  });

  test("migrate check uses comment-aware public 443 helper not raw grep", () => {
    const script = renderSni443HostApplyScript({
      streamConf: "stream {}",
      httpsBackendPort: 10_443,
      disableFront: false,
      websiteSnisForVerify: ["site.example.test"],
      routesForVerify: [],
      stamp: "unit",
    });
    expect(script).toContain("_sni443_public_http_443_ssl_remaining");
    expect(script).not.toMatch(
      /grep -rE 'listen\[\[:space:\]\]\+\(\\\[::\\\]:\)\?443/,
    );
    expect(script).toContain("_sni443_ss_nginx_listens_443");
    expect(script).toContain("_sni443_tls_out=");
    expect(script).not.toMatch(/openssl s_client[^\n]*\| grep -q/);
  });

  test("successful apply keeps newest backup tarball only", () => {
    const script = renderSni443HostApplyScript({
      streamConf: "stream {}",
      httpsBackendPort: 10_443,
      disableFront: false,
      websiteSnisForVerify: [],
      routesForVerify: [],
      stamp: "unit",
    });
    expect(script).toMatch(/sni443-nginx-lifecycle:[\s\S]*_sni443_prune_old_backups/);
    expect(script).not.toMatch(/sni443-nginx-lifecycle:[\s\S]*rm -f "\$BACKUP_TAR"/);
  });

  test("rollback ensures nginx is running after failed restart", () => {
    const script = renderSni443HostApplyScript({
      streamConf: "stream {}",
      httpsBackendPort: 10_443,
      disableFront: false,
      websiteSnisForVerify: ["site.example.test"],
      routesForVerify: [],
      stamp: "unit",
    });
    expect(script).toContain("_sni443_ensure_nginx_running");
    expect(script).toMatch(/verify_fail\(\) {[\s\S]*_sni443_ensure_nginx_running/);
    expect(script).toMatch(/on_apply_err\(\) {[\s\S]*_sni443_ensure_nginx_running/);
    expect(script).toContain("_sni443_prune_old_backups");
  });

  test("start failure path documents rollback nginx recovery hooks", () => {
    const script = renderSni443HostApplyScript({
      streamConf: "stream {}",
      httpsBackendPort: 10_443,
      disableFront: false,
      websiteSnisForVerify: [],
      routesForVerify: [{ sni: "route.test", upstreamName: "p2_vision" }],
      stamp: "unit",
    });
    expect(script).toMatch(/restore_backup\(\) {[\s\S]*_sni443_ensure_nginx_running/);
    expect(script).toContain("nginx start failed");
  });
});

describe("httpsListenMove", () => {
  test("production legacy loopback ssl http2 survives modern re-render and disable", () => {
    const backend = 10_443;
    const legacyMigrated = `# vpn-manager subscription (production sni443)
server {
  set_real_ip_from 127.0.0.1;
  set_real_ip_from ::1;
  real_ip_header proxy_protocol;
  listen 127.0.0.1:${backend} ssl http2 proxy_protocol;
  listen [::1]:${backend} ssl http2 proxy_protocol;
  listen 8443 ssl http2;
  listen [::]:8443 ssl http2;
  server_name sub.example.test;
  ssl_certificate /etc/letsencrypt/live/sub.example.test/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/sub.example.test/privkey.pem;
  location ^~ /sub/ { proxy_pass http://127.0.0.1:3000/sub/; }
}
`;
    const modernRendered = renderSubscriptionNginxVhost({
      subHost: "sub.example.test",
      appPort: 3000,
      sslCertPath: "/etc/letsencrypt/live/sub.example.test/fullchain.pem",
      sslKeyPath: "/etc/letsencrypt/live/sub.example.test/privkey.pem",
      subscriptionBaseUrl: "https://sub.example.test",
      listenSslStyle: "modern_http2_directive",
      sni443Front: { enabled: true, backendPort: backend },
    });
    expect((modernRendered.match(/http2 on;/g) ?? []).length).toBe(1);
    expect(modernRendered).toContain(`listen 127.0.0.1:${backend} ssl proxy_protocol;`);
    expect(modernRendered).not.toMatch(new RegExp(`listen 127\\.0\\.0\\.1:${backend} ssl http2`));

    for (const body of [modernRendered, legacyMigrated]) {
      const disabled = replaceLoopbackListensWithPublic443(
        stripNginxProxyProtocolRealIp(body),
        backend,
        "modern_http2_directive",
      );
      expect(disabled).toContain("listen 443 ssl;");
      expect(disabled).toContain("listen [::]:443 ssl;");
      expect((disabled.match(/http2 on;/g) ?? []).length).toBe(1);
      expect(disabled).not.toContain(`127.0.0.1:${backend}`);
    }
  });

  test("modern vhost with sni443 front disables to single http2 on public listens", () => {
    const backend = 10_443;
    const deployed = renderSubscriptionNginxVhost({
      subHost: "sub.example.test",
      appPort: 3000,
      sslCertPath: "/etc/letsencrypt/live/sub.example.test/fullchain.pem",
      sslKeyPath: "/etc/letsencrypt/live/sub.example.test/privkey.pem",
      subscriptionBaseUrl: "https://sub.example.test",
      listenSslStyle: "modern_http2_directive",
      sni443Front: { enabled: true, backendPort: backend },
    });
    expect((deployed.match(/http2 on;/g) ?? []).length).toBe(1);
    expect(deployed).toContain(`listen 127.0.0.1:${backend} ssl proxy_protocol;`);
    expect(deployed).not.toMatch(/listen 443 ssl;/);
    let restored = stripNginxProxyProtocolRealIp(deployed);
    restored = restoreNginxHttpsListensFromManifest(
      restored,
      [],
      backend,
      "modern_http2_directive",
    );
    expect(restored).toContain("listen 443 ssl;");
    expect(restored).toContain("http2 on;");
    expect((restored.match(/http2 on;/g) ?? []).length).toBe(1);
    expect(restored).not.toContain(`127.0.0.1:${backend}`);
  });

  test("modern http2 subscription vhost migrates to loopback and restores http2 on", () => {
    const backend = 10_443;
    const src = renderSubscriptionNginxVhost({
      subHost: "sub.example.test",
      appPort: 3000,
      sslCertPath: "/etc/letsencrypt/live/sub.example.test/fullchain.pem",
      sslKeyPath: "/etc/letsencrypt/live/sub.example.test/privkey.pem",
      subscriptionBaseUrl: "https://sub.example.test",
      listenSslStyle: "modern_http2_directive",
    });
    expect((src.match(/http2 on;/g) ?? []).length).toBe(1);
    const moved = rewriteNginxHttpsListensToBackend(src, backend, {
      realIpDirectives: true,
      withProxyProtocol: true,
      listenSslStyle: "modern_http2_directive",
    });
    expect(moved.changed).toBe(true);
    expect(moved.content).toContain(`listen 127.0.0.1:${backend} ssl proxy_protocol;`);
    expect(moved.content).not.toContain("ssl http2 proxy_protocol");
    expect((moved.content.match(/http2 on;/g) ?? []).length).toBe(1);
    expect((moved.content.match(/http2 on;/g) ?? []).length).toBe(1);
    const manifest = moved.manifest.map((e) => ({
      ...e,
      file: "/etc/nginx/conf.d/vpn-manager-sub-domain.conf",
    }));
    let restored = restoreNginxHttpsListensFromManifest(
      moved.content,
      manifest,
      backend,
      "modern_http2_directive",
    );
    restored = stripNginxProxyProtocolRealIp(restored);
    expect(restored).toContain("listen 443 ssl;");
    expect(restored).toContain("http2 on;");
    expect((restored.match(/http2 on;/g) ?? []).length).toBe(1);
    expect(restored).not.toContain(`127.0.0.1:${backend}`);
  });

  test("disable restores public listens after vhost edited while front enabled", () => {
    const backend = 10_443;
    const src = `server {
  listen 443 ssl http2;
  listen [::]:443 ssl http2;
}`;
    const moved = rewriteNginxHttpsListensToBackend(src, backend, {
      realIpDirectives: true,
      withProxyProtocol: true,
    });
    expect(moved.changed).toBe(true);
    const postMigrate = moved.content;
    const edited = postMigrate.replace("server {", "server {\n  # operator edit\n");
    const manifestEntries = moved.manifest.map((e) => ({ ...e, file: "/etc/nginx/conf.d/vpn-manager-sub-domain.conf" }));
    let restored = restoreNginxHttpsListensFromManifest(edited, manifestEntries, backend);
    restored = stripNginxProxyProtocolRealIp(restored);
    expect(restored).toContain("listen 443 ssl http2");
    expect(restored).toContain("listen [::]:443 ssl http2");
    expect(restored).not.toContain(`127.0.0.1:${backend}`);
    expect(restored).not.toContain("real_ip_header proxy_protocol");
  });

  test("Debian stock default site: commented 443 ssl listens are not migrated", () => {
    const moved = rewriteNginxHttpsListensToBackend(DEBIAN_STOCK_NGINX_DEFAULT_SITE, 10_443);
    expect(moved.changed).toBe(false);
    expect(moved.content).toBe(DEBIAN_STOCK_NGINX_DEFAULT_SITE);
    expect(moved.manifest).toHaveLength(0);
  });

  test("does not treat listen 4430 ssl as public :443", () => {
    const src = `server {
  listen 4430 ssl;
}`;
    const moved = rewriteNginxHttpsListensToBackend(src, 10_443);
    expect(moved.changed).toBe(false);
    expect(moved.content).toContain("listen 4430 ssl");
  });

  test("disable restores Debian default byte-identically after enable migrate skipped", () => {
    const backend = 10_443;
    const moved = rewriteNginxHttpsListensToBackend(DEBIAN_STOCK_NGINX_DEFAULT_SITE, backend);
    const restored = restoreNginxHttpsListensFromManifest(moved.content, moved.manifest, backend);
    expect(restored).toBe(DEBIAN_STOCK_NGINX_DEFAULT_SITE);
  });

  test("rewrites 443 listens and restores from manifest", () => {
    const src = `server {
  listen 443 ssl http2;
  listen [::]:443 ssl http2;
}`;
    const moved = rewriteNginxHttpsListensToBackend(src, 10443);
    expect(moved.changed).toBe(true);
    expect(moved.content).toContain("127.0.0.1:10443");
    const restored = restoreNginxHttpsListensFromManifest(
      moved.content,
      moved.manifest,
      10443,
    );
    expect(restored).toContain("listen 443 ssl http2");
  });
});

describe("subscriptions byte-identical when sni443 off", () => {
  test("enrich output unchanged without sni443.enabled", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.20", tlsName: "exit.test" },
    });
    const secrets = await generateRelayPairSecrets();
    const built = buildRelaySubscriberArtifacts(config, secrets, {
      displayName: "user",
      token: "11111111-2222-4333-8444-555555555555",
    });
    const enriched = enrichRelaySubscriberArtifacts(
      config,
      secrets,
      { displayName: "user", token: "11111111-2222-4333-8444-555555555555" },
      built,
    );
    expect(enriched.linksB64Lines).toBe(
      enrichRelaySubscriberArtifacts(
        { ...config, sni443: { enabled: false } },
        secrets,
        { displayName: "user", token: "11111111-2222-4333-8444-555555555555" },
        built,
      ).linksB64Lines,
    );
    const linkBody = Buffer.from(enriched.linksB64Lines, "base64").toString("utf8");
    expect(linkBody).not.toContain(":443?");
    expect(cloneVlessLinkToPort443("vless://u@h:9443?q=1#Name")).toContain(":443?");
  });
});

describe("allocator dest probe", () => {
  test("refuses pool pick when every candidate fails probe", async () => {
    const db = openTestDatabase();
    const sshEnc = await encryptVpnPassword(testMasterKey(), "pw");
    const entry = db
      .query<{ id: number }, [Uint8Array, Uint8Array]>(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('e', '203.0.113.5', 22, 'root', ?, ?) RETURNING id`,
      )
      .get(sshEnc.ciphertext, sshEnc.nonce)!.id;
    const base = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.20", tlsName: "exit.probe.test" },
    });
    const config = relayPairConfigSchema.parse({
      ...base,
      relayE2eDockerMode: true,
      allocatedPorts: {
        backboneLinkKey: "k",
        shareBackbone: false,
        entry: { vision: { port: 1, protocol: "tcp", bindScope: "public", purpose: "vision" } },
        exit: {},
      },
      sni443: { enabled: true, protocols: ["vision"] },
    });
    await expect(
      ensureSni443Allocations(db, {
        pairId: 99,
        entryProfileId: entry,
        config,
        pool: ["probe-a.test", "probe-b.test"],
        reservedWebsiteNames: new Set(),
        probeDestReachable: async () => false,
      }),
    ).rejects.toThrow(/dest probe/);
  });
});

describe("render with sni443 front off", () => {
  test("pair-2 and legacy configs match renders without sni443 key", async () => {
    const { buildRelayRenderContext } = await import("../relayRenderContext");
    const { renderEntryRelayFiles, renderExitRelayFiles } = await import("../renderRelayBundle");
    const db = openTestDatabase();
    const sshEnc = await encryptVpnPassword(testMasterKey(), "pw");
    const entry = db
      .query<{ id: number }, [Uint8Array, Uint8Array]>(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('e', '198.51.100.100', 22, 'root', ?, ?) RETURNING id`,
      )
      .get(sshEnc.ciphertext, sshEnc.nonce)!.id;
    const exit = db
      .query<{ id: number }, [Uint8Array, Uint8Array]>(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('x', '198.51.100.102', 22, 'root', ?, ?) RETURNING id`,
      )
      .get(sshEnc.ciphertext, sshEnc.nonce)!.id;
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, apply_status, secrets_ciphertext, secrets_nonce)
       VALUES (2, 'pair-2', ?, ?, '{}', 'draft', x'00', x'00')`,
    ).run(entry, exit);
    const alloc2 = allocatePortsForPair(db, {
      pairId: 2,
      entryProfileId: entry,
      exitProfileId: exit,
      shareBackbone: true,
      yahooEnabled: true,
      yahooSlitokEnabled: true,
    });
    const pair2 = relayPairConfigSchema.parse({
      ...withDefaultRelayConfig({
        name: "pair-2",
        entryAddresses: { ipv4: "198.51.100.100" },
        exitAddresses: { ipv4: "198.51.100.102", tlsName: "198-51-100-102.sslip.io" },
        allocatedPorts: alloc2,
        shareBackbone: true,
      }),
      relayE2eDockerMode: true,
    });
    const legacy = withDefaultRelayConfig({
      name: "legacy-pair",
      entryAddresses: { ipv4: "198.51.100.50" },
      exitAddresses: { ipv4: "203.0.113.60" },
    });
    const secrets = await generateRelayPairSecrets();
    const renderPair = (config: typeof pair2, pairId: number, exitId: number) => {
      const ctx = config.allocatedPorts
        ? buildRelayRenderContext({
            pairId,
            entryProfileId: entry,
            exitProfileId: exitId,
            config,
          })
        : undefined;
      const meta = { pairId, entryProfileId: entry, exitProfileId: exitId };
      return {
        ...renderEntryRelayFiles(config, secrets, undefined, undefined, ctx, meta).files,
        ...renderExitRelayFiles(config, secrets, undefined, ctx, meta).files,
      };
    };
    const off = (config: typeof pair2) =>
      renderPair({ ...config, sni443: { enabled: false } }, 2, exit);
    const bare = (config: typeof pair2) => {
      const { sni443: _removed, ...rest } = config as typeof pair2 & { sni443?: unknown };
      return renderPair(rest as typeof pair2, 2, exit);
    };
    expect(off(pair2)).toEqual(bare(pair2));
    expect(off(legacy)).toEqual(bare(legacy));
  });
});

describe("schema", () => {
  test("rejects invalid sni443 hostname in overrides", async () => {
    const db = openTestDatabase();
    const sshEnc = await encryptVpnPassword(testMasterKey(), "pw");
    const entry = db
      .query<{ id: number }, [Uint8Array, Uint8Array]>(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('e', '1.2.3.4', 22, 'root', ?, ?) RETURNING id`,
      )
      .get(sshEnc.ciphertext, sshEnc.nonce)!.id;
    const base = withDefaultRelayConfig({
      name: "x",
      entryAddresses: { ipv4: "1.2.3.4" },
      exitAddresses: { ipv4: "5.6.7.8", tlsName: "ok.example" },
    });
    await expect(
      ensureSni443Allocations(db, {
        pairId: 1,
        entryProfileId: entry,
        config: relayPairConfigSchema.parse({
          ...base,
          allocatedPorts: { backboneLinkKey: "k", shareBackbone: false, entry: { vision: { port: 1, protocol: "tcp", bindScope: "public", purpose: "vision" } }, exit: {} },
          sni443: { enabled: true, overrides: { vision: "not a host!" } },
        }),
        reservedWebsiteNames: new Set(),
      }),
    ).rejects.toThrow();
  });
});