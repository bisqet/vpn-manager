import { describe, expect, test } from "bun:test";
import { renderTuicSingboxConfig } from "./relaySidecarAuth";
import { renderHy2ServerYaml } from "./relaySidecarAuth";

describe("renderHy2ServerYaml", () => {
  test("maps subscriber token to userpass entries", () => {
    const yaml = renderHy2ServerYaml({
      listenPort: 443,
      obfsPassword: "obfs-test",
      subscribers: [{ token: "11111111-1111-4111-8111-111111111111", disabled: false }],
      ruSocksPort: 10881,
    });
    expect(yaml).toContain("11111111-1111-4111-8111-111111111111:");
  });

  test("omits disabled subscribers from userpass", () => {
    const yaml = renderHy2ServerYaml({
      listenPort: 443,
      obfsPassword: "obfs-test",
      subscribers: [{ token: "11111111-1111-4111-8111-111111111111", disabled: true }],
      ruSocksPort: 10881,
      lockSeed: "test-lock-seed-min-16-chars",
    });
    expect(yaml).not.toContain("11111111-1111-4111-8111-111111111111:");
    expect(yaml).toContain("_vpnmgr_locked:");
    expect(yaml).not.toContain("11111111-1111-4111-8111-111111111111");
  });

  test("omits geoip:ru by default so hysteria never downloads geoip.dat on startup", () => {
    const yaml = renderHy2ServerYaml({
      listenPort: 443,
      obfsPassword: "obfs-test",
      subscribers: [{ token: "11111111-1111-4111-8111-111111111111", disabled: false }],
      ruSocksPort: 10881,
    });
    expect(yaml).not.toContain("geoip:ru");
    expect(yaml).not.toContain("geoip:");
    expect(yaml).toContain("- ruexit(suffix:ru)");
    expect(yaml).toContain("- ruexit(suffix:rf)");
    expect(yaml).toContain("- direct(all)");
  });

  test("emits acl.geoip and geoip:ru only when explicit local geoipPath is provided", () => {
    const yaml = renderHy2ServerYaml({
      listenPort: 443,
      obfsPassword: "obfs-test",
      subscribers: [{ token: "11111111-1111-4111-8111-111111111111", disabled: false }],
      ruSocksPort: 10881,
      geoipPath: "/usr/local/share/xray/geoip.dat",
    });
    expect(yaml).toContain("geoip: /usr/local/share/xray/geoip.dat");
    expect(yaml).toContain("- ruexit(geoip:ru)");
  });

  test("enables sniff when exit routing ACL rules are active", () => {
    const yaml = renderHy2ServerYaml({
      listenPort: 443,
      obfsPassword: "obfs-test",
      subscribers: [{ token: "11111111-1111-4111-8111-111111111111", disabled: false }],
      ruSocksPort: 10881,
      exitRouting: {
        rules: [{ matchKind: "domain", matchValue: ".blocked.test", action: "block" }],
        defaultAction: "direct",
      },
    });
    expect(yaml).toContain("sniff:\n  enable: true");
    expect(yaml).toContain("timeout: 2s");
    expect(yaml).toContain("rewriteDomain: false");
    expect(yaml).toContain("reject(suffix:blocked.test)");
  });

  test("omits sniff when no custom exit routing is active", () => {
    const yaml = renderHy2ServerYaml({
      listenPort: 443,
      obfsPassword: "obfs-test",
      subscribers: [{ token: "11111111-1111-4111-8111-111111111111", disabled: false }],
      ruSocksPort: 10881,
    });
    expect(yaml).not.toContain("sniff:");
  });

  test("emits quic tuning to avoid 30s idle drops and PMTUD issues over 1280 MTU tunnels", () => {
    const yaml = renderHy2ServerYaml({
      listenPort: 443,
      obfsPassword: "obfs-test",
      subscribers: [{ token: "11111111-1111-4111-8111-111111111111", disabled: false }],
      ruSocksPort: 10881,
    });
    expect(yaml).toContain("quic:\n  maxIdleTimeout: 60s\n  disablePathMTUDiscovery: true");
  });
});

describe("renderTuicSingboxConfig ALPN", () => {
  test("advertises h3 so tuic:// share-link clients (alpn=h3) can connect", () => {
    const cfg = JSON.parse(
      renderTuicSingboxConfig({
        listenPort: 8443,
        tlsName: "sub.example.test",
        certPath: "/tmp/cert.pem",
        keyPath: "/tmp/key.pem",
        subscribers: [],
        lockSeed: "seed",
      }),
    );
    expect(cfg.inbounds[0].tls.alpn).toEqual(["h3"]);
  });
});
