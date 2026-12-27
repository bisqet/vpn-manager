import { describe, expect, test } from "bun:test";
import { openDatabase } from "../db/client";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { migrateMgmtTunnelPanelCdnPathIfNeeded } from "../db/migrateMgmtTunnelPanelCdnPath";
import {
  buildMgmtTunnelCdnOriginWarning,
  buildMgmtTunnelCdnWarningPayload,
  listMgmtTunnelCdnEndpointHints,
  resolvePanelProfileIdForMgmtTunnel,
} from "./mgmtTunnelCdnOrigin";
import {
  DEFAULT_MGMT_CDN_PATH,
  ensureMgmtTunnelPanelSettings,
  upsertProfileMgmtTunnel,
} from "./mgmtTunnelDb";
import {
  adoptLegacyPanelCdnPath,
  ensurePanelCdnPath,
  ensurePanelCdnPathPersisted,
  generateMgmtCdnPath,
  MGMT_CDN_WS_PATH_CONFLICT_CODE,
  normalizeCdnPath,
  resolveCdnWsTunnelPath,
  setPanelCdnPath,
  validateCdnPathForWrite,
  validateMgmtCdnPathStructure,
} from "./mgmtTunnelCdnPath";

const TEST_MASTER_KEY = new Uint8Array(32).fill(9);

function openMgmtDb() {
  return openDatabase(":memory:", TEST_MASTER_KEY);
}

async function seedProfile(db: ReturnType<typeof openDatabase>, label: string): Promise<number> {
  const enc = await encryptVpnPassword(TEST_MASTER_KEY, "test-pw");
  const res = db
    .query(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (?, ?, 22, 'root', ?, ?)`,
    )
    .run(label, `${label}.example.test`, enc.ciphertext, enc.nonce);
  return Number(res.lastInsertRowid);
}

describe("mgmtTunnelCdnPath", () => {
  test("generateMgmtCdnPath returns 33-char path with leading slash", () => {
    const path = generateMgmtCdnPath();
    expect(path).toMatch(/^\/[0-9a-f]{32}$/);
  });

  test("normalizeCdnPath keeps legacy fallback for empty reads only", () => {
    expect(normalizeCdnPath("")).toBe(DEFAULT_MGMT_CDN_PATH);
    expect(normalizeCdnPath("/custom")).toBe("/custom");
  });

  test("migrate adopts non-empty tunnel path for legacy installs", async () => {
    const db = openMgmtDb();
    await ensureMgmtTunnelPanelSettings(db, TEST_MASTER_KEY);
    const enc = await encryptVpnPassword(TEST_MASTER_KEY, "pw");
    db.query(`UPDATE mgmt_tunnel_panel_settings SET cdn_path = NULL WHERE id = 1`).run();
    const p = db
      .query(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('a', 'h', 22, 'root', ?, ?)`,
      )
      .run(enc.ciphertext, enc.nonce);
    upsertProfileMgmtTunnel(db, {
      profileId: Number(p.lastInsertRowid),
      mode: "cdn-ws",
      cdnPath: "/legacy-custom-path",
    });
    db.query(
      `UPDATE vpn_profile_mgmt_tunnels SET enabled = 1, local_port = 22100, reverse_domain = 'rev' WHERE profile_id = ?`,
    ).run(Number(p.lastInsertRowid));

    migrateMgmtTunnelPanelCdnPathIfNeeded(db);

    const panelPath = db
      .query<{ cdn_path: string | null }, []>(`SELECT cdn_path FROM mgmt_tunnel_panel_settings WHERE id = 1`)
      .get()?.cdn_path;
    expect(panelPath).toBe("/legacy-custom-path");
  });

  test("migrate adopts /mgmt-tunnel when cdn-ws rows have empty path", async () => {
    const db = openMgmtDb();
    await ensureMgmtTunnelPanelSettings(db, TEST_MASTER_KEY);
    const enc = await encryptVpnPassword(TEST_MASTER_KEY, "pw");
    db.query(`UPDATE mgmt_tunnel_panel_settings SET cdn_path = NULL WHERE id = 1`).run();
    db.query(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('a', 'h', 22, 'root', ?, ?)`,
    ).run(enc.ciphertext, enc.nonce);
    upsertProfileMgmtTunnel(db, { profileId: 1, mode: "cdn-ws" });
    db.query(
      `UPDATE vpn_profile_mgmt_tunnels SET enabled = 1, local_port = 22100, reverse_domain = 'rev' WHERE profile_id = 1`,
    ).run();

    migrateMgmtTunnelPanelCdnPathIfNeeded(db);

    const panelPath = db
      .query<{ cdn_path: string | null }, []>(`SELECT cdn_path FROM mgmt_tunnel_panel_settings WHERE id = 1`)
      .get()?.cdn_path;
    expect(panelPath).toBe(DEFAULT_MGMT_CDN_PATH);
  });

  test("resolveCdnWsTunnelPath reuses panel path for second tunnel when omitted", async () => {
    const db = openMgmtDb();
    await ensureMgmtTunnelPanelSettings(db, TEST_MASTER_KEY);
    setPanelCdnPath(db, "/shared-ws-path");
    const p1 = await seedProfile(db, "one");
    const p2 = await seedProfile(db, "two");

    upsertProfileMgmtTunnel(db, {
      profileId: p1,
      mode: "cdn-ws",
      cdnDomain: "cdn-a.example.test",
      cdnPath: "/shared-ws-path",
    });

    const resolved = resolveCdnWsTunnelPath(db, { profileId: p2 });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.path).toBe("/shared-ws-path");
    }
  });

  test("resolveCdnWsTunnelPath rejects conflicting path when another cdn-ws tunnel exists", async () => {
    const db = openMgmtDb();
    await ensureMgmtTunnelPanelSettings(db, TEST_MASTER_KEY);
    setPanelCdnPath(db, "/panel-path");
    const p1 = await seedProfile(db, "one");
    const p2 = await seedProfile(db, "two");
    upsertProfileMgmtTunnel(db, {
      profileId: p1,
      mode: "cdn-ws",
      cdnDomain: "cdn-a.example.test",
      cdnPath: "/panel-path",
    });

    const resolved = resolveCdnWsTunnelPath(db, {
      profileId: p2,
      requestedPath: "/other-path",
    });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.code).toBe(MGMT_CDN_WS_PATH_CONFLICT_CODE);
    }
  });

  test("ensurePanelCdnPath generates and persists when unset", async () => {
    const db = openMgmtDb();
    await ensureMgmtTunnelPanelSettings(db, TEST_MASTER_KEY);
    const path = ensurePanelCdnPath(db);
    expect(path).toMatch(/^\/[0-9a-f]{32}$/);
    expect(ensurePanelCdnPath(db)).toBe(path);
  });

  test("adoptLegacyPanelCdnPath falls back to random path when no cdn-ws rows", () => {
    const db = openMgmtDb();
    const path = adoptLegacyPanelCdnPath(db);
    expect(path).toMatch(/^\/[0-9a-f]{32}$/);
  });

  test("validateCdnPathForWrite rejects root path", () => {
    expect(validateCdnPathForWrite("/").ok).toBe(false);
    expect(validateCdnPathForWrite("").ok).toBe(false);
    expect(validateCdnPathForWrite("/custom-segment").ok).toBe(true);
  });

  test("validateMgmtCdnPathStructure rejects slashes-only, //, .., and trailing slash", () => {
    expect(validateMgmtCdnPathStructure("//")).toBeTruthy();
    expect(validateMgmtCdnPathStructure("/a//b")).toBeTruthy();
    expect(validateMgmtCdnPathStructure("/../secret")).toBeTruthy();
    expect(validateMgmtCdnPathStructure("/ws/")).toBeTruthy();
    expect(validateMgmtCdnPathStructure("/a/./b")).toBeTruthy();
    expect(validateMgmtCdnPathStructure("/ws/ok")).toBe(null);
  });

  test("ensurePanelCdnPathPersisted is stable when panel settings row was missing", async () => {
    const db = openMgmtDb();
    db.query(`DELETE FROM mgmt_tunnel_panel_settings`).run();
    const a = await ensurePanelCdnPathPersisted(db, TEST_MASTER_KEY);
    const b = await ensurePanelCdnPathPersisted(db, TEST_MASTER_KEY);
    expect(a).toBe(b);
    expect(a).toMatch(/^\/[0-9a-f]{32}$/);
  });
});

describe("mgmtTunnelCdnOrigin", () => {
  test("buildMgmtTunnelCdnOriginWarning when origin is not the panel", async () => {
    const db = openMgmtDb();
    const enc = await encryptVpnPassword(TEST_MASTER_KEY, "pw");
    db.query(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (1, 'Panel host', 'panel', 22, 'root', ?, ?)`,
    ).run(enc.ciphertext, enc.nonce);
    db.query(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (2, 'Relay exit', 'relay', 22, 'root', ?, ?)`,
    ).run(enc.ciphertext, enc.nonce);
    db.query(
      `INSERT INTO cdn_endpoints (
        id, label, provider, origin_profile_id, delivery_domain, xhttp_path,
        vlessenc_enabled, vlessenc_server_decryption, vlessenc_client_encryption,
        origin_lockdown, quota_guard_enabled, monthly_quota_gb, listen_port, service_name,
        nginx_conf_name, edge_token_hex, roles_json
      ) VALUES (
        1, 'cdn', 'yandex-cdn', 2, 'cdn-delivery.example.test', '/x',
        0, '', '', 'prep', 0, 10, 28001, 'svc', 'conf', 'aa', '[]'
      )`,
    ).run();

    const warning = buildMgmtTunnelCdnOriginWarning(db, {
      cdnDomain: "cdn-delivery.example.test",
      panelProfileId: 1,
    });
    expect(warning).toContain("Relay exit");
    expect(warning).toContain("must be this panel server");
  });

  test("listMgmtTunnelCdnEndpointHints marks panel origin", async () => {
    const db = openMgmtDb();
    const enc = await encryptVpnPassword(TEST_MASTER_KEY, "pw");
    db.query(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (1, 'Panel host', 'panel', 22, 'root', ?, ?)`,
    ).run(enc.ciphertext, enc.nonce);
    db.query(
      `INSERT INTO cdn_endpoints (
        id, label, provider, origin_profile_id, delivery_domain, xhttp_path,
        vlessenc_enabled, vlessenc_server_decryption, vlessenc_client_encryption,
        origin_lockdown, quota_guard_enabled, monthly_quota_gb, listen_port, service_name,
        nginx_conf_name, edge_token_hex, roles_json
      ) VALUES (
        1, 'cdn', 'yandex-cdn', 1, 'cdn-panel.example.test', '/x',
        0, '', '', 'prep', 0, 10, 28001, 'svc', 'conf', 'aa', '[]'
      )`,
    ).run();

    const hints = listMgmtTunnelCdnEndpointHints(db, 1);
    expect(hints).toHaveLength(1);
    expect(hints[0]?.originIsPanel).toBe(true);
  });

  test("resolvePanelProfileIdForMgmtTunnel matches local IP without SSH", async () => {
    const db = openMgmtDb();
    const enc = await encryptVpnPassword(TEST_MASTER_KEY, "pw");
    db.query(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('Panel host', '10.88.99.1', 22, 'root', ?, ?)`,
    ).run(enc.ciphertext, enc.nonce);

    const id = await resolvePanelProfileIdForMgmtTunnel(db, {
      panelIdentityPath: "/nonexistent/panel-identity-ip-only.json",
      localExec: async () => ({
        exitCode: 0,
        stdout: "10.88.99.1 192.168.1.1",
        stderr: "",
      }),
    });
    expect(id).toBe(1);
  });

  test("resolvePanelProfileIdForMgmtTunnel prefers local IP over nginx server_name", async () => {
    const db = openMgmtDb();
    const enc = await encryptVpnPassword(TEST_MASTER_KEY, "pw");
    db.query(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (1, 'Nginx name', 'panel.example.test', 22, 'root', ?, ?)`,
    ).run(enc.ciphertext, enc.nonce);
    db.query(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (2, 'Local machine', '10.0.0.8', 22, 'root', ?, ?)`,
    ).run(enc.ciphertext, enc.nonce);

    const id = await resolvePanelProfileIdForMgmtTunnel(db, {
      panelIdentityPath: "/nonexistent/panel-identity-prefer-ip.json",
      localExec: async ({ cmd }) => {
        const joined = cmd.join(" ");
        if (joined.includes("vpn-manager") && cmd[0] === "cat") {
          return {
            exitCode: 0,
            stdout: "server_name panel.example.test;\nlisten 443 ssl;\n",
            stderr: "",
          };
        }
        if (joined.includes("hostname -I")) {
          return { exitCode: 0, stdout: "10.0.0.8", stderr: "" };
        }
        if (cmd.includes("/etc/machine-id")) {
          return { exitCode: 0, stdout: "local-machine-id", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "" };
      },
    });
    expect(id).toBe(2);
  });

  test("resolvePanelProfileIdForMgmtTunnel ignores stale identity profileId", async () => {
    const db = openMgmtDb();
    const enc = await encryptVpnPassword(TEST_MASTER_KEY, "pw");
    db.query(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (7, 'Current panel', '10.9.9.9', 22, 'root', ?, ?)`,
    ).run(enc.ciphertext, enc.nonce);
    const identityPath = `${Bun.env.TMPDIR ?? "/tmp"}/panel-identity-stale-${Bun.randomUUIDv7()}.json`;
    await Bun.write(
      identityPath,
      JSON.stringify({
        profileId: 404,
        panelUrl: "https://gone.example.test/vm",
      }),
    );

    const id = await resolvePanelProfileIdForMgmtTunnel(db, {
      panelIdentityPath: identityPath,
      localExec: async ({ cmd }) => {
        if (cmd.join(" ").includes("hostname -I")) {
          return { exitCode: 0, stdout: "10.9.9.9", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "" };
      },
    });
    expect(id).toBe(7);
    await Bun.write(identityPath, "").catch(() => {});
  });

  test("listMgmtTunnelCdnEndpointHints uses null originIsPanel when panel profile unknown", async () => {
    const db = openMgmtDb();
    const enc = await encryptVpnPassword(TEST_MASTER_KEY, "pw");
    db.query(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (2, 'Relay exit', 'relay', 22, 'root', ?, ?)`,
    ).run(enc.ciphertext, enc.nonce);
    db.query(
      `INSERT INTO cdn_endpoints (
        id, label, provider, origin_profile_id, delivery_domain, xhttp_path,
        vlessenc_enabled, vlessenc_server_decryption, vlessenc_client_encryption,
        origin_lockdown, quota_guard_enabled, monthly_quota_gb, listen_port, service_name,
        nginx_conf_name, edge_token_hex, roles_json
      ) VALUES (
        1, 'cdn', 'yandex-cdn', 2, 'cdn-unknown-panel.example.test', '/x',
        0, '', '', 'prep', 0, 10, 28001, 'svc', 'conf', 'aa', '[]'
      )`,
    ).run();

    const hints = listMgmtTunnelCdnEndpointHints(db, null);
    expect(hints[0]?.originIsPanel).toBe(null);
  });

  test("buildMgmtTunnelCdnWarningPayload returns no warning when panel profile unknown", async () => {
    const db = openMgmtDb();
    const enc = await encryptVpnPassword(TEST_MASTER_KEY, "pw");
    db.query(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (2, 'Relay exit', 'relay', 22, 'root', ?, ?)`,
    ).run(enc.ciphertext, enc.nonce);
    db.query(
      `INSERT INTO cdn_endpoints (
        id, label, provider, origin_profile_id, delivery_domain, xhttp_path,
        vlessenc_enabled, vlessenc_server_decryption, vlessenc_client_encryption,
        origin_lockdown, quota_guard_enabled, monthly_quota_gb, listen_port, service_name,
        nginx_conf_name, edge_token_hex, roles_json
      ) VALUES (
        1, 'cdn', 'yandex-cdn', 2, 'cdn-unknown-panel.example.test', '/x',
        0, '', '', 'prep', 0, 10, 28001, 'svc', 'conf', 'aa', '[]'
      )`,
    ).run();

    const payload = await buildMgmtTunnelCdnWarningPayload(db, {
      cdnDomain: "cdn-unknown-panel.example.test",
      localDeps: {
        localExec: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
        panelIdentityPath: "/nonexistent/panel-identity.json",
      },
    });
    expect(payload.cdnOriginWarning).toBe(null);
    expect(payload.cdnEndpoints[0]?.originIsPanel).toBe(null);
  });

  test("buildMgmtTunnelCdnWarningPayload skips when no cdn_endpoints rows", async () => {
    const db = openMgmtDb();
    const payload = await buildMgmtTunnelCdnWarningPayload(db, {
      cdnDomain: "missing.example.test",
    });
    expect(payload).toEqual({ cdnOriginWarning: null, cdnEndpoints: [] });
  });
});