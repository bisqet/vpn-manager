import { describe, expect, it, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../index";
import { openDatabase } from "../db/client";
import { createSession } from "../auth/session";
import { SESSION_COOKIE } from "../auth/cookie";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import {
  renderCdnNginxLocationSnippet,
  buildMgmtTunnelSetupGuide,
  renderMgmtBootstrapInlineCommand,
  renderMgmtBridgeBootstrapScript,
  renderMgmtBridgeXrayConfig,
  renderMgmtPortalXrayConfig,
  mgmtReverseTunnelTcpSockopt,
  MGMT_BOOTSTRAP_INLINE_HEREDOC_DELIMITER,
} from "./mgmtTunnelConfig";
import {
  consumeMgmtTunnelBootstrapToken,
  createMgmtTunnelBootstrapToken,
  ensureMgmtTunnelPanelSettings,
  listEnabledMgmtTunnelsWithSshPort,
  upsertProfileMgmtTunnel,
} from "./mgmtTunnelDb";
import {
  isNetworkUnreachableSshError,
  resolveProfileSshEndpoint,
} from "./mgmtTunnelTransport";
import { checkProfileServerStatus } from "./serverReachabilityProbe";

const TEST_MASTER_KEY = new Uint8Array(32).fill(7);

const XRAY_CANDIDATES = ["/usr/local/bin/xray", "/usr/bin/xray"] as const;
const XRAY_BIN = XRAY_CANDIDATES.find((p) => existsSync(p));
const HAS_XRAY_BIN = Boolean(XRAY_BIN);

async function seedProfile(
  db: ReturnType<typeof openDatabase>,
  opts: { label: string; host: string; sshPort?: number; password?: string },
): Promise<number> {
  const enc = await encryptVpnPassword(TEST_MASTER_KEY, opts.password ?? "test-secret-pw");
  const res = db
    .query(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, panel_hostname)
       VALUES (?, ?, ?, 'root', ?, ?, ?)`,
    )
    .run(opts.label, opts.host, opts.sshPort ?? 22, enc.ciphertext, enc.nonce, opts.host);
  return Number(res.lastInsertRowid);
}

function seedAuthedCookie(db: ReturnType<typeof openDatabase>): string {
  const u = db
    .query("INSERT INTO users (username, password_hash) VALUES ('admin', 'hash')")
    .run();
  const { token } = createSession(db, Number(u.lastInsertRowid));
  return `${SESSION_COOKIE}=${token}`;
}

describe("mgmtTunnelConfig & DB", () => {
  it("renders valid Xray reverse portal and bridge configs for VLESS-Reality and CDN-WS", async () => {
    const db = openDatabase(":memory:", TEST_MASTER_KEY);
    const p1 = await seedProfile(db, { label: "DE Exit", host: "198.51.100.10", sshPort: 22 });
    const p2 = await seedProfile(db, { label: "NL Exit", host: "198.51.100.20", sshPort: 2222 });

    const panel = await ensureMgmtTunnelPanelSettings(db, TEST_MASTER_KEY);
    const t1 = upsertProfileMgmtTunnel(db, {
      profileId: p1,
      mode: "vless-reality",
      panelHost: "203.0.113.10",
      realityPort: 24443,
      realitySni: "www.microsoft.com",
    });
    const t2 = upsertProfileMgmtTunnel(db, {
      profileId: p2,
      mode: "cdn-ws",
      cdnDomain: "cdn.example.test",
      cdnPath: "/mgmt-tunnel",
      cdnOriginPort: 24444,
    });

    const enabled = listEnabledMgmtTunnelsWithSshPort(db);
    expect(enabled).toHaveLength(2);
    expect(t1.local_port).not.toBe(t2.local_port);

    const portal = renderMgmtPortalXrayConfig(enabled, panel);
    expect(portal.reverse).toBeUndefined();
    expect(portal.routing.rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          inboundTag: [`ssh-in-${p1}`],
          outboundTag: `portal-${p1}`,
        }),
        expect.objectContaining({
          inboundTag: [`ssh-in-${p2}`],
          outboundTag: `portal-${p2}`,
        }),
      ]),
    );

    const sshIn1 = portal.inbounds.find((i) => i.tag === `ssh-in-${p1}`);
    expect(sshIn1?.listen).toBe("127.0.0.1");
    expect(sshIn1?.port).toBe(t1.local_port);
    expect(sshIn1?.protocol).toBe("dokodemo-door");

    const realityIn = portal.inbounds.find((i) => i.tag === "mgmt-reality-in");
    expect(realityIn?.listen).toBe("0.0.0.0");
    expect(realityIn?.port).toBe(24443);
    expect((realityIn?.settings as { clients: Array<{ id: string; reverse: { tag: string } }> }).clients).toEqual([
      { id: t1.clientUuid, reverse: { tag: `portal-${p1}` } },
    ]);

    const cdnIn = portal.inbounds.find((i) => i.tag === "mgmt-cdn-in-24444");
    expect(cdnIn?.listen).toBe("127.0.0.1");
    expect(cdnIn?.port).toBe(24444);
    expect((cdnIn?.streamSettings as { network: string; wsSettings: { path: string } }).network).toBe("ws");
    expect((cdnIn?.streamSettings as { wsSettings: { path: string } }).wsSettings.path).toBe("/mgmt-tunnel");

    // Bridge configs
    const cdnClients = (cdnIn?.settings as { clients: Array<{ id: string; reverse: { tag: string } }> }).clients;
    expect(cdnClients).toEqual([{ id: t2.clientUuid, reverse: { tag: `portal-${p2}` } }]);

    const b1 = renderMgmtBridgeXrayConfig({ tunnel: t1, sshPort: 22, panel });
    expect(b1.reverse).toBeUndefined();
    expect(
      (b1.outbounds[0]?.settings as { reverse: { tag: string }; address: string }).reverse.tag,
    ).toBe(`bridge-${p1}`);
    expect((b1.outbounds[0]?.settings as { address: string }).address).toBe("203.0.113.10");
    expect((b1.outbounds[0]?.streamSettings as { security: string }).security).toBe("reality");
    expect((b1.outbounds[0]?.streamSettings as { sockopt: Record<string, unknown> }).sockopt).toEqual(
      mgmtReverseTunnelTcpSockopt(),
    );
    expect((realityIn?.streamSettings as { sockopt: Record<string, unknown> }).sockopt).toEqual(
      mgmtReverseTunnelTcpSockopt(),
    );
    const localSsh1 = b1.outbounds[1]?.settings as {
      redirect: string;
      finalRules: Array<{ action: string }>;
    };
    expect(localSsh1.redirect).toBe("127.0.0.1:22");
    expect(localSsh1.finalRules).toEqual([{ action: "allow" }]);

    const b2 = renderMgmtBridgeXrayConfig({ tunnel: t2, sshPort: 2222, panel });
    expect((b2.outbounds[0]?.streamSettings as { network: string; security: string }).network).toBe("ws");
    expect((b2.outbounds[0]?.streamSettings as { security: string }).security).toBe("tls");
    const localSsh2 = b2.outbounds[1]?.settings as {
      redirect: string;
      finalRules: Array<{ action: string }>;
    };
    expect(localSsh2.redirect).toBe("127.0.0.1:2222");
    expect(localSsh2.finalRules).toEqual([{ action: "allow" }]);

    // Bootstrap script never contains SSH password
    const script = renderMgmtBridgeBootstrapScript({ tunnel: t1, sshPort: 22, panel });
    expect(script).toContain("vpn-manager-mgmt-bridge.service");
    expect(script).toContain(t1.clientUuid);
    expect(script).not.toContain("test-secret-pw");

    const inline = renderMgmtBootstrapInlineCommand(script);
    expect(inline.startsWith(`sudo bash <<'${MGMT_BOOTSTRAP_INLINE_HEREDOC_DELIMITER}'\n`)).toBe(true);
    expect(inline.endsWith(`\n${MGMT_BOOTSTRAP_INLINE_HEREDOC_DELIMITER}`)).toBe(true);
    expect(inline).toContain(script.trim());

    const collisionScript = `echo ${MGMT_BOOTSTRAP_INLINE_HEREDOC_DELIMITER}\n`;
    const inlineCollision = renderMgmtBootstrapInlineCommand(collisionScript);
    expect(inlineCollision.startsWith(`sudo bash <<'${MGMT_BOOTSTRAP_INLINE_HEREDOC_DELIMITER}_2'\n`)).toBe(
      true,
    );

    const guide = buildMgmtTunnelSetupGuide({
      profile: { label: "DE Exit", host: "198.51.100.10", ssh_port: 22 },
      panel,
      tunnel: t1,
      panelPublicHost: "203.0.113.10",
      cdnPath: "/mgmt-tunnel",
      cdnOriginPort: 24444,
    });
    expect(guide.targetServerLabel).toBe("DE Exit");
    expect(guide.vlessReality.portalTcpPort).toBe(24443);
    expect(guide.cdn.originHost).toBe("203.0.113.10");

    // Nginx snippet
    const nginx = renderCdnNginxLocationSnippet({ cdnPath: "/mgmt-tunnel", originPort: 24444 });
    expect(nginx).toContain("location /mgmt-tunnel");
    expect(nginx).toContain("proxy_pass http://127.0.0.1:24444;");
    expect(nginx).toContain("proxy_set_header Upgrade $http_upgrade;");
  });

  test.skipIf(!HAS_XRAY_BIN)("generated portal and bridge configs pass xray run -test (no legacy reverse)", async () => {
    const db = openDatabase(":memory:", TEST_MASTER_KEY);
    const p1 = await seedProfile(db, { label: "DE Exit", host: "198.51.100.10", sshPort: 22 });
    const p2 = await seedProfile(db, { label: "NL Exit", host: "198.51.100.20", sshPort: 2222 });
    const panel = await ensureMgmtTunnelPanelSettings(db, TEST_MASTER_KEY);
    const t1 = upsertProfileMgmtTunnel(db, {
      profileId: p1,
      mode: "vless-reality",
      panelHost: "203.0.113.10",
      realityPort: 24443,
      realitySni: "www.microsoft.com",
    });
    const t2 = upsertProfileMgmtTunnel(db, {
      profileId: p2,
      mode: "cdn-ws",
      cdnDomain: "cdn.example.test",
      cdnPath: "/mgmt-tunnel",
      cdnOriginPort: 24444,
    });
    const enabled = listEnabledMgmtTunnelsWithSshPort(db);
    const portal = renderMgmtPortalXrayConfig(enabled, panel);
    const bridgeReality = renderMgmtBridgeXrayConfig({ tunnel: t1, sshPort: 22, panel });
    const bridgeCdn = renderMgmtBridgeXrayConfig({ tunnel: t2, sshPort: 2222, panel });

    for (const doc of [portal, bridgeReality, bridgeCdn]) {
      expect(doc.reverse).toBeUndefined();
    }

    const dir = mkdtempSync(join(tmpdir(), "vpn-mgmt-xray-"));
    const portalPath = join(dir, "portal.json");
    writeFileSync(portalPath, JSON.stringify(portal, null, 2));
    const portalRun = spawnSync(XRAY_BIN!, ["run", "-test", "-c", portalPath], { encoding: "utf8" });
    expect(portalRun.status).toBe(0);
    expect(`${portalRun.stderr}${portalRun.stdout}`).not.toContain("legacy reverse");

    for (const [name, doc] of [
      ["bridge-reality.json", bridgeReality],
      ["bridge-cdn.json", bridgeCdn],
    ] as const) {
      const p = join(dir, name);
      writeFileSync(p, JSON.stringify(doc, null, 2));
      const r = spawnSync(XRAY_BIN!, ["run", "-test", "-c", p], { encoding: "utf8" });
      expect(r.status).toBe(0);
      expect(`${r.stderr}${r.stdout}`).not.toContain("legacy reverse");
    }
  });

  it("enforces single-use and TTL on bootstrap tokens", async () => {
    const db = openDatabase(":memory:", TEST_MASTER_KEY);
    const p1 = await seedProfile(db, { label: "S1", host: "198.51.100.10" });

    const now = 1_700_000_000_000;
    const tok = createMgmtTunnelBootstrapToken(db, p1, { nowMs: now, ttlMs: 60_000 });

    // Raw token is not stored in DB
    const stored = db
      .query<{ token_hash: string }, []>("SELECT token_hash FROM mgmt_tunnel_bootstrap_tokens")
      .get();
    expect(stored?.token_hash).not.toBe(tok.rawToken);
    expect(stored?.token_hash.length).toBe(64);

    // Expired token rejected
    expect(consumeMgmtTunnelBootstrapToken(db, tok.rawToken, { nowMs: now + 60_001 })).toBeNull();

    // Valid token consumed once
    expect(consumeMgmtTunnelBootstrapToken(db, tok.rawToken, { nowMs: now + 1000 })).toEqual({
      profileId: p1,
    });

    // Replay rejected
    expect(consumeMgmtTunnelBootstrapToken(db, tok.rawToken, { nowMs: now + 2000 })).toBeNull();
  });
});

describe("mgmtTunnelTransport & serverReachabilityProbe", () => {
  it("resolves to localhost tunnel when enabled and listening, otherwise direct", async () => {
    const db = openDatabase(":memory:", TEST_MASTER_KEY);
    const p1 = await seedProfile(db, { label: "DE", host: "198.51.100.10", sshPort: 22 });

    const directRes = await resolveProfileSshEndpoint(db, p1, { host: "198.51.100.10", port: 22 });
    expect(directRes).toEqual({
      host: "198.51.100.10",
      port: 22,
      transport: "direct",
      viaTunnel: false,
    });

    const t = upsertProfileMgmtTunnel(db, {
      profileId: p1,
      mode: "vless-reality",
      panelHost: "203.0.113.10",
    });

    const tunRes = await resolveProfileSshEndpoint(
      db,
      p1,
      { host: "198.51.100.10", port: 22 },
      { probeLocalPort: async () => true },
    );
    expect(tunRes).toEqual({
      host: "127.0.0.1",
      port: t.local_port,
      transport: "vless-reality",
      viaTunnel: true,
    });

    const fallbackRes = await resolveProfileSshEndpoint(
      db,
      p1,
      { host: "198.51.100.10", port: 22 },
      { probeLocalPort: async () => false },
    );
    expect(fallbackRes.viaTunnel).toBe(false);
    expect(fallbackRes.host).toBe("198.51.100.10");
  });

  it("classifies network errors vs auth errors and sets suggestReverseTunnel", async () => {
    expect(isNetworkUnreachableSshError("SSH connection timed out after 6000ms")).toBe(true);
    expect(isNetworkUnreachableSshError("ECONNREFUSED")).toBe(true);
    expect(isNetworkUnreachableSshError("All configured authentication methods failed")).toBe(false);
    expect(isNetworkUnreachableSshError("Permission denied")).toBe(false);

    const db = openDatabase(":memory:", TEST_MASTER_KEY);
    const p1 = await seedProfile(db, { label: "DE", host: "198.51.100.10" });

    // Network timeout -> suggestReverseTunnel: true
    const netFail = await checkProfileServerStatus({
      db,
      masterKey: TEST_MASTER_KEY,
      profileId: p1,
      checker: async () => ({ reachable: false, error: "SSH connection timed out after 6000ms" }),
    });
    expect(netFail?.reachable).toBe(false);
    expect(netFail?.suggestReverseTunnel).toBe(true);

    // Auth failure -> suggestReverseTunnel not set
    const authFail = await checkProfileServerStatus({
      db,
      masterKey: TEST_MASTER_KEY,
      profileId: p1,
      checker: async () => ({
        reachable: false,
        error: "All configured authentication methods failed",
      }),
    });
    expect(authFail?.reachable).toBe(false);
    expect(authFail?.suggestReverseTunnel).toBeUndefined();

    // Tunnel active -> connects via 127.0.0.1:<localPort> and reports transport
    const t = upsertProfileMgmtTunnel(db, {
      profileId: p1,
      mode: "cdn-ws",
      cdnDomain: "cdn.example.test",
    });
    const seenHosts: string[] = [];
    const tunOk = await checkProfileServerStatus({
      db,
      masterKey: TEST_MASTER_KEY,
      profileId: p1,
      probeLocalPort: async () => true,
      checker: async (args) => {
        seenHosts.push(`${args.host}:${args.port}`);
        return { reachable: true, latencyMs: 120 };
      },
    });
    expect(seenHosts).toEqual([`127.0.0.1:${t.local_port}`]);
    expect(tunOk?.reachable).toBe(true);
    expect(tunOk?.transport).toBe("cdn");
  });
});

describe("mgmtTunnel HTTP routes", () => {
  it("supports configure, token regen, single-use bootstrap fetch, and disable", async () => {
    const db = openDatabase(":memory:", TEST_MASTER_KEY);
    const cookie = seedAuthedCookie(db);
    const p1 = await seedProfile(db, { label: "DE Exit", host: "198.51.100.10", sshPort: 22 });

    const execCalls: string[] = [];
    const sampleHttpsVhost = `server {
  listen 443 ssl;
  server_name panel.example.test;
}
`;
    const app = createApp(
      db,
      { masterKey: TEST_MASTER_KEY, staticDir: "" },
      {
        profiles: {
          mgmtTunnelLocalExec: async (script) => {
            execCalls.push(script);
            if (script.includes("_seen_realpaths") || script.includes("should_skip_nginx_name")) {
              return { code: 0, stdout: "/etc/nginx/sites-enabled/panel\n", stderr: "" };
            }
            if (script.includes("vpnmgr_rollback")) {
              return { code: 0, stdout: "VPN_MANAGER_NGINX_OK=1\n", stderr: "" };
            }
            if (/^cat\s/.test(script.trim()) && script.includes("/etc/nginx/")) {
              if (script.includes("vpn-manager-mgmt-tunnel.conf")) {
                return { code: 0, stdout: "", stderr: "" };
              }
              return { code: 0, stdout: sampleHttpsVhost, stderr: "" };
            }
            return { code: 0, stdout: "ok", stderr: "" };
          },
        },
      },
    );

    // 1. GET initial
    const getRes = await app.request(`/api/profiles/${p1}/mgmt-tunnel`, {
      headers: { Cookie: cookie },
    });
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      tunnel: unknown;
      panelDefaults: { realityPublicKey: string };
      setupGuide: { panelPublicHost: string; vlessReality: { portalTcpPort: number } };
    };
    expect(getBody.tunnel).toBeNull();
    expect(getBody.panelDefaults.realityPublicKey.length).toBeGreaterThan(20);
    expect(getBody.setupGuide.vlessReality.portalTcpPort).toBe(24443);
    const getWithDefaults = getBody as {
      panelDefaults: { cdnPath: string };
    };
    expect(getWithDefaults.panelDefaults.cdnPath).toMatch(/^\/[0-9a-f]{32}$/);

    // 2. POST enable VLESS-Reality
    const postRes = await app.request(`/api/profiles/${p1}/mgmt-tunnel`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json", Host: "panel.example.test" },
      body: JSON.stringify({
        mode: "vless-reality",
        panelHost: "panel.example.test",
        realityPort: 24443,
        realitySni: "www.microsoft.com",
      }),
    });
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as {
      tunnel: { enabled: boolean; mode: string; localPort: number };
      bootstrapToken: string;
      bootstrapUrl: string;
      bootstrapCommand: string;
      inlineScript: string;
      inlineCommand: string;
      portalApply: { applied: boolean };
    };
    expect(postBody.tunnel.enabled).toBe(true);
    expect(postBody.tunnel.mode).toBe("vless-reality");
    expect(postBody.portalApply.applied).toBe(true);
    expect(postBody.bootstrapCommand).toContain("curl -fsSL");
    expect(postBody.inlineScript).toContain("#!/usr/bin/env bash");
    expect(postBody.inlineScript).toContain("vpn-manager-mgmt-bridge.service");
    expect(postBody.inlineCommand).toContain("sudo bash <<'");
    expect(postBody.inlineCommand).toContain(postBody.inlineScript.trim());
    expect(execCalls.length).toBe(1);

    // 3. Public bootstrap endpoint (no cookie needed) works once, then 404
    const boot1 = await app.request(`/api/mgmt-tunnel/bootstrap/${postBody.bootstrapToken}`);
    expect(boot1.status).toBe(200);
    expect(boot1.headers.get("content-type")).toContain("text/x-shellscript");
    const scriptText = await boot1.text();
    expect(scriptText).toContain("vpn-manager-mgmt-bridge.service");
    expect(scriptText).toContain("panel.example.test");
    expect(scriptText.trim()).toBe(postBody.inlineScript.trim());

    const boot2 = await app.request(`/api/mgmt-tunnel/bootstrap/${postBody.bootstrapToken}`);
    expect(boot2.status).toBe(404);

    // 4. Regenerate token
    const regenRes = await app.request(`/api/profiles/${p1}/mgmt-tunnel/token`, {
      method: "POST",
      headers: { Cookie: cookie, Host: "panel.example.test" },
    });
    expect(regenRes.status).toBe(200);
    const regenBody = (await regenRes.json()) as {
      bootstrapToken: string;
      inlineScript: string;
      inlineCommand: string;
    };
    expect(regenBody.bootstrapToken).not.toBe(postBody.bootstrapToken);
    expect(regenBody.inlineScript).toContain("vpn-manager-mgmt-bridge.service");
    expect(regenBody.inlineCommand).toContain("sudo bash <<'");

    // 5. Switch to CDN mode
    const cdnRes = await app.request(`/api/profiles/${p1}/mgmt-tunnel`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json", Host: "panel.example.test" },
      body: JSON.stringify({
        mode: "cdn-ws",
        cdnDomain: "cdn.example.test",
        cdnPath: "/mgmt-tunnel",
        cdnOriginPort: 24444,
      }),
    });
    expect(cdnRes.status).toBe(200);
    const cdnBody = (await cdnRes.json()) as {
      tunnel: { mode: string; cdnDomain: string };
      nginxSnippet: string;
      nginxConfigured: boolean;
      nginxError?: string;
    };
    expect(cdnBody.tunnel.mode).toBe("cdn-ws");
    expect(cdnBody.tunnel.cdnDomain).toBe("cdn.example.test");
    expect(cdnBody.nginxSnippet).toContain("location /mgmt-tunnel");
    expect(
      cdnBody.nginxConfigured,
      cdnBody.nginxError ?? `execCalls=${execCalls.length}`,
    ).toBe(true);
    expect(execCalls.some((s) => s.includes("vpn-manager-mgmt-tunnel.conf"))).toBe(true);

    // 6. DELETE disables tunnel
    const delRes = await app.request(`/api/profiles/${p1}/mgmt-tunnel`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    expect(delRes.status).toBe(200);
    expect(execCalls.length).toBeGreaterThanOrEqual(3);
  });

  it("returns 409 when a second cdn-ws tunnel requests a different shared path", async () => {
    const db = openDatabase(":memory:", TEST_MASTER_KEY);
    const cookie = seedAuthedCookie(db);
    const p1 = await seedProfile(db, { label: "DE Exit", host: "198.51.100.10" });
    const p2 = await seedProfile(db, { label: "NL Exit", host: "198.51.100.20" });
    const app = createApp(db, { masterKey: TEST_MASTER_KEY, staticDir: "" }, { profiles: {} });

    const first = await app.request(`/api/profiles/${p1}/mgmt-tunnel`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "cdn-ws",
        cdnDomain: "cdn-a.example.test",
        cdnPath: "/shared-panel-path",
      }),
    });
    expect(first.status).toBe(200);

    const conflict = await app.request(`/api/profiles/${p2}/mgmt-tunnel`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "cdn-ws",
        cdnDomain: "cdn-b.example.test",
        cdnPath: "/other-path",
      }),
    });
    expect(conflict.status).toBe(409);
    const conflictBody = (await conflict.json()) as { error: string; code: string };
    expect(conflictBody.code).toBe("shared_path_conflict");
    expect(conflictBody.error).toContain("Disable the other enabled CDN tunnel");
  });
});
