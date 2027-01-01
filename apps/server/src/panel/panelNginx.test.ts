import { describe, expect, test } from "bun:test";
import {
  parseSubscriptionNginxHostname,
  renderPanelNginxVhost,
  renderSubscriptionNginxVhost,
  shouldProvisionSubscriptionNginxVhost,
  subscriptionNginxVhostPath,
  panelPublicHealthCheckUrl,
} from "./panelNginx";

describe("panelNginx", () => {
  test("parseSubscriptionNginxHostname accepts domain origins and rejects IPs", () => {
    expect(parseSubscriptionNginxHostname("https://sub.example.test/")).toBe("sub.example.test");
    expect(parseSubscriptionNginxHostname("https://sub.example.test:8443")).toBe("sub.example.test");
    expect(parseSubscriptionNginxHostname("")).toBeNull();
    expect(parseSubscriptionNginxHostname("https://203.0.113.10/")).toBeNull();
    expect(parseSubscriptionNginxHostname("not-a-url")).toBeNull();
  });

  test("shouldProvisionSubscriptionNginxVhost when host differs or panel not on 443", () => {
    expect(
      shouldProvisionSubscriptionNginxVhost({
        subHost: "sub.example.test",
        panelHost: "panel.example.test",
        panelPort: 443,
      }),
    ).toBe(true);
    expect(
      shouldProvisionSubscriptionNginxVhost({
        subHost: "panel.example.test",
        panelHost: "panel.example.test",
        panelPort: 2053,
      }),
    ).toBe(true);
    expect(
      shouldProvisionSubscriptionNginxVhost({
        subHost: "panel.example.test",
        panelHost: "panel.example.test",
        panelPort: 443,
      }),
    ).toBe(false);
  });

  test("renderSubscriptionNginxVhost without fallback uses panel upstream only", () => {
    const vhost = renderSubscriptionNginxVhost({
      subHost: "sub.example.test",
      appPort: 3000,
      sslCertPath: "/etc/letsencrypt/live/sub.example.test/fullchain.pem",
      sslKeyPath: "/etc/letsencrypt/live/sub.example.test/privkey.pem",
      subscriptionBaseUrl: "https://sub.example.test",
    });
    expect(vhost).not.toContain("upstream vpn_manager_sub_backend");
    expect(vhost).toContain("proxy_pass http://127.0.0.1:3000/sub/");
    expect(vhost).not.toContain("proxy_next_upstream");
  });

  test("renderSubscriptionNginxVhost with sni443 front and modern http2 emits single http2 on", () => {
    const vhost = renderSubscriptionNginxVhost({
      subHost: "sub.example.test",
      appPort: 3000,
      sslCertPath: "/etc/letsencrypt/live/sub.example.test/fullchain.pem",
      sslKeyPath: "/etc/letsencrypt/live/sub.example.test/privkey.pem",
      subscriptionBaseUrl: "https://sub.example.test",
      listenSslStyle: "modern_http2_directive",
      sni443Front: { enabled: true, backendPort: 10_443 },
    });
    expect((vhost.match(/http2 on;/g) ?? []).length).toBe(1);
    expect(vhost).toContain("listen 127.0.0.1:10443 ssl proxy_protocol;");
    expect(vhost).not.toContain("listen 443 ssl;");
    expect(vhost).toContain("listen 8443 ssl;");
  });

  test("renderSubscriptionNginxVhost modern http2 emits a single http2 on directive", () => {
    const vhost = renderSubscriptionNginxVhost({
      subHost: "sub.example.test",
      appPort: 3000,
      sslCertPath: "/etc/letsencrypt/live/sub.example.test/fullchain.pem",
      sslKeyPath: "/etc/letsencrypt/live/sub.example.test/privkey.pem",
      subscriptionBaseUrl: "https://sub.example.test",
      listenSslStyle: "modern_http2_directive",
    });
    expect((vhost.match(/http2 on;/g) ?? []).length).toBe(1);
    expect(vhost).toContain("listen 443 ssl;");
    expect(vhost).toContain("listen 8443 ssl;");
  });

  test("renderSubscriptionNginxVhost with fallback adds backup upstream", () => {
    const vhost = renderSubscriptionNginxVhost({
      subHost: "sub.example.test",
      appPort: 3000,
      subscriptionCacheFallbackEnabled: true,
      sslCertPath: "/etc/letsencrypt/live/sub.example.test/fullchain.pem",
      sslKeyPath: "/etc/letsencrypt/live/sub.example.test/privkey.pem",
      subscriptionBaseUrl: "https://sub.example.test",
    });
    expect(vhost).toContain("server_name sub.example.test");
    expect(vhost).toContain("listen 443 ssl http2");
    expect(vhost).toContain("location ^~ /sub/");
    expect(vhost).toContain("upstream vpn_manager_sub_backend");
    expect(vhost).toContain("server 127.0.0.1:3010 backup;");
    expect(vhost).toContain("proxy_pass http://vpn_manager_sub_backend/sub/");
    expect(vhost).toContain("proxy_next_upstream error timeout http_502 http_503 http_504");
    expect(vhost).toContain('proxy_set_header X-Forwarded-Proto https');
    expect(subscriptionNginxVhostPath("sub.example.test")).toBe(
      "/etc/nginx/conf.d/vpn-manager-sub-domain.conf",
    );
  });

  test("panelPublicHealthCheckUrl does not duplicate WEB_BASE_PATH slug", () => {
    expect(
      panelPublicHealthCheckUrl("https://panel-transfer.example.test/e2epanel/", "e2epanel"),
    ).toBe("https://panel-transfer.example.test/e2epanel/api/auth/me");
  });

  test("renderPanelNginxVhost includes websocket proxy headers", () => {
    const vhost = renderPanelNginxVhost({
      panelHost: "panel.example.test",
      panelPort: 2053,
      appPort: 3000,
      webBasePathSlug: "",
      sslCertPath: "/etc/vpn-manager/tls/panel.example.test.crt",
      sslKeyPath: "/etc/vpn-manager/tls/panel.example.test.key",
    });
    expect(vhost).toContain('proxy_set_header Upgrade $http_upgrade;');
    expect(vhost).toContain("proxy_set_header Connection $connection_upgrade;");
    expect(vhost).toContain("proxy_read_timeout 3600s");
  });
});