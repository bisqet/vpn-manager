import { describe, expect, it } from "bun:test";
import {
  listenSpecHasHttpsPort,
  nginxListenSslStyleFromVersion,
  nginxVersionSupportsHttp2Directive,
  renderNginxSslListenBlock,
  serverBlockListensOnHttpsPort,
  shouldSkipNginxDiscoveryBasename,
  stripNginxHashComments,
} from "./vpnManagerNginx";

describe("vpnManagerNginx listen discovery", () => {
  it("ignores commented-out 443 listen directives", () => {
    const block = `server {
  listen 80;
  # listen 443 ssl default_server;
  server_name _;
}`;
    expect(serverBlockListensOnHttpsPort(block)).toBe(false);
  });

  it("detects active 443 and 8443 without false positives on 8443 or 44330", () => {
    expect(
      serverBlockListensOnHttpsPort(`server { listen 443 ssl; }`),
    ).toBe(true);
    expect(
      serverBlockListensOnHttpsPort(`server { listen 8443 ssl http2; }`),
    ).toBe(true);
    expect(
      serverBlockListensOnHttpsPort(
        `server { listen 127.0.0.1:10443 ssl proxy_protocol; }`,
      ),
    ).toBe(true);
    expect(
      serverBlockListensOnHttpsPort(`server { listen 44330 ssl; }`),
    ).toBe(false);
    expect(listenSpecHasHttpsPort("8443 ssl")).toBe(true);
    expect(listenSpecHasHttpsPort("44330 ssl")).toBe(false);
  });

  it("stripNginxHashComments removes inline comments before parsing", () => {
    const stripped = stripNginxHashComments("listen 80; # listen 443 ssl");
    expect(serverBlockListensOnHttpsPort(`server { ${stripped} }`)).toBe(false);
  });
});

describe("vpnManagerNginx discovery skip names", () => {
  it("skips backup and vpn-manager artifact names", () => {
    expect(shouldSkipNginxDiscoveryBasename("default.vpn-manager-mgmt-nginx.bak")).toBe(true);
    expect(shouldSkipNginxDiscoveryBasename("panel.conf.bak")).toBe(true);
    expect(shouldSkipNginxDiscoveryBasename("panel.conf")).toBe(false);
    expect(shouldSkipNginxDiscoveryBasename("unrelated.bak.manual")).toBe(true);
    expect(shouldSkipNginxDiscoveryBasename("scratch.tmp")).toBe(true);
  });
});

describe("vpnManagerNginx http2 listen rendering", () => {
  it("uses legacy listen ssl http2 for nginx 1.24.x", () => {
    const style = nginxListenSslStyleFromVersion("nginx version: nginx/1.24.0 (Ubuntu)");
    expect(style).toBe("legacy_http2_on_listen");
    const block = renderNginxSslListenBlock({ ports: [443], style });
    expect(block).toContain("listen 443 ssl http2;");
    expect(block).not.toContain("http2 on;");
  });

  it("uses http2 on; for nginx 1.25.1+", () => {
    expect(nginxVersionSupportsHttp2Directive({ major: 1, minor: 25, patch: 1 })).toBe(true);
    const style = nginxListenSslStyleFromVersion("nginx/1.25.1");
    const block = renderNginxSslListenBlock({ ports: [443, 8443], style });
    expect(block).toContain("listen 443 ssl;");
    expect(block).toContain("listen 8443 ssl;");
    expect(block).toContain("http2 on;");
    expect(block).not.toContain("ssl http2");
  });
});