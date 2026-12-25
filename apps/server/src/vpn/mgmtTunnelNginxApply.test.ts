import { describe, expect, it } from "bun:test";
import {
  MGMT_TUNNEL_NGINX_BEGIN,
  MGMT_TUNNEL_NGINX_END,
  MGMT_TUNNEL_NGINX_SNIPPET_PATH,
  buildMgmtTunnelNginxSnippetFile,
  planMgmtTunnelNginxVhostPatches,
  renderMgmtTunnelNginxApplyScript,
  upsertMarkedBlock,
  upsertMgmtTunnelIncludeInVhost,
} from "./mgmtTunnelNginxApply";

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

  it("apply script rolls back vhost and snippet when nginx -t fails", () => {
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
    expect(script).toContain("trap rollback ERR");
    expect(script).toContain("nginx -t");
    expect(script).toContain("rollback");
    expect(script).toContain("vpn-manager-mgmt-nginx.bak");
    expect(script).toContain("systemctl reload nginx");
  });
});