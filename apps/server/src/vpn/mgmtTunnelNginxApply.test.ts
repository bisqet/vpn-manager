import { describe, expect, it } from "bun:test";
import {
  MGMT_TUNNEL_NGINX_BEGIN,
  MGMT_TUNNEL_NGINX_END,
  MGMT_TUNNEL_NGINX_SNIPPET_PATH,
  applyMgmtTunnelCdnNginx,
  buildMgmtTunnelNginxSnippetFile,
  discoverNginxVhostFiles,
  planMgmtTunnelNginxVhostPatches,
  renderMgmtTunnelNginxApplyScript,
  upsertMarkedBlock,
  upsertMarkedBlockAnyIndent,
  upsertMgmtTunnelIncludeInVhost,
} from "./mgmtTunnelNginxApply";
import { defaultLocalExec } from "./mgmtTunnelPortalApply";

const SAMPLE_VHOST = `server {
  listen 80;
  server_name example.test;
}

server {
  listen 443 ssl;
  server_name panel.example.test;
  root /var/www;
}
`;

const CONF_D_HTTP2_VHOST = `server {
  listen 443 ssl http2;
  listen [::]:443 ssl http2;
  server_name sub.example.test;
}
`;

describe("mgmtTunnelNginxApply", () => {
  it("upserts marked blocks idempotently", () => {
    const first = upsertMarkedBlock("line1", MGMT_TUNNEL_NGINX_BEGIN, MGMT_TUNNEL_NGINX_END, "inner-a");
    const second = upsertMarkedBlock(first, MGMT_TUNNEL_NGINX_BEGIN, MGMT_TUNNEL_NGINX_END, "inner-b");
    expect(first).toContain("inner-a");
    expect(second).toContain("inner-b");
    expect(second.match(new RegExp(MGMT_TUNNEL_NGINX_BEGIN, "g"))).toHaveLength(1);
  });

  it("injects include into HTTPS server block", () => {
    const next = upsertMgmtTunnelIncludeInVhost(SAMPLE_VHOST);
    expect(next).toContain(MGMT_TUNNEL_NGINX_BEGIN);
    expect(next).toContain(`include ${MGMT_TUNNEL_NGINX_SNIPPET_PATH}`);
    expect(next).toContain("listen 80");
    const twice = upsertMgmtTunnelIncludeInVhost(next);
    expect(twice).toContain(`include ${MGMT_TUNNEL_NGINX_SNIPPET_PATH}`);
    expect((twice.match(new RegExp(MGMT_TUNNEL_NGINX_BEGIN, "g")) ?? []).length).toBe(1);
  });

  it("plans vhost patches only for HTTPS blocks", () => {
    const patches = planMgmtTunnelNginxVhostPatches([{ path: "/etc/nginx/sites-enabled/panel", content: SAMPLE_VHOST }]);
    expect(patches).toHaveLength(1);
    expect(patches[0]?.path).toBe("/etc/nginx/sites-enabled/panel");
  });

  it("plans vhost patches for conf.d ssl http2 listen lines", () => {
    const path = "/etc/nginx/conf.d/vpn-manager-sub-domain.conf";
    const patches = planMgmtTunnelNginxVhostPatches([{ path, content: CONF_D_HTTP2_VHOST }]);
    expect(patches).toHaveLength(1);
    expect(patches[0]?.path).toBe(path);
    expect(patches[0]?.nextContent).toContain(MGMT_TUNNEL_NGINX_BEGIN);
  });

  it("discoverNginxVhostFiles completes under bash pipefail when globs are empty", async () => {
    const discovery = await discoverNginxVhostFiles(defaultLocalExec);
    expect(discovery.ok).toBe(true);
    if (discovery.ok) {
      expect(Array.isArray(discovery.paths)).toBe(true);
    }
  });

  it("applyMgmtTunnelCdnNginx uses defaultLocalExec instead of a no-exec stub", async () => {
    const result = await applyMgmtTunnelCdnNginx({
      cdnPath: "/vpn-mgmt",
      originPort: 24444,
    });
    expect(result.nginxError ?? "").not.toContain("no exec");
  });

  it("applyMgmtTunnelCdnNginx surfaces discovery exec failure", async () => {
    const result = await applyMgmtTunnelCdnNginx({
      cdnPath: "/vpn-mgmt",
      originPort: 24444,
      localExec: async () => ({
        code: 1,
        stdout: "",
        stderr: "discovery failed: permission denied",
      }),
    });
    expect(result.nginxConfigured).toBe(false);
    expect(result.nginxError).toBe("discovery failed: permission denied");
    expect(result.nginxError).not.toContain("Could not find an nginx HTTPS");
  });

  it("apply script uses external backup dir and rollback traps", () => {
    const snippet = buildMgmtTunnelNginxSnippetFile("location /mgmt-tunnel { proxy_pass http://127.0.0.1:24444; }");
    const script = renderMgmtTunnelNginxApplyScript({
      snippetFileContent: snippet,
      patches: [
        {
          path: "/etc/nginx/sites-enabled/panel",
          previousContent: SAMPLE_VHOST,
          nextContent: upsertMgmtTunnelIncludeInVhost(SAMPLE_VHOST),
        },
      ],
    });
    expect(script).toContain("vpnmgr_rollback");
    expect(script).toContain("vpnmgr_nginx_test");
    expect(script).not.toMatch(/cp\s+.*vpn-manager-mgmt-nginx\.bak/);
    expect(script).toContain("/var/backups/vpn-manager/nginx");
    expect(script).toContain("flock");
  });

  it("upserts marked blocks with mismatched indentation without duplicating", () => {
    const source = `server {
  listen 443 ssl;
  # BEGIN VPN_MANAGER_MGMT_TUNNEL
    include /etc/nginx/snippets/vpn-manager-mgmt-tunnel.conf;
  # END VPN_MANAGER_MGMT_TUNNEL
}`;
    const next = upsertMarkedBlockAnyIndent(
      source,
      "# BEGIN VPN_MANAGER_MGMT_TUNNEL",
      "# END VPN_MANAGER_MGMT_TUNNEL",
      "    include /etc/nginx/snippets/vpn-manager-mgmt-tunnel.conf;",
    );
    expect((next.match(/BEGIN VPN_MANAGER_MGMT_TUNNEL/g) ?? []).length).toBe(1);
    expect(next).toContain("include /etc/nginx/snippets/vpn-manager-mgmt-tunnel.conf;");
  });

  it("does not treat commented 443 listen as HTTPS server block", () => {
    const httpOnlyWithComment = `server {
  listen 80 default_server;
  # listen 443 ssl default_server;
}`;
    const patches = planMgmtTunnelNginxVhostPatches([
      { path: "/etc/nginx/sites-enabled/default", content: httpOnlyWithComment },
    ]);
    expect(patches).toHaveLength(0);
  });
});