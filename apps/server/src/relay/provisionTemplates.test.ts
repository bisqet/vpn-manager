import { describe, expect, test } from "bun:test";
import { withDefaultRelayConfig } from "./defaults";
import { renderEntryProvisionExtras, renderExitProvisionExtras } from "./provisionTemplates";
import type { RelayPairSecrets } from "./types";

const secrets = {
  ratholeToken: "t",
  noisePrivateKeyB64: "a",
  noisePublicKeyB64: "b",
  wgEntryPrivateKeyB64: "c",
  wgEntryPublicKeyB64: "d",
  wgExitPrivateKeyB64: "e",
  wgExitPublicKeyB64: "f",
  ssRuexitPassword: "g",
  subscriptionSyncKey: "sync-key-abcdefghijkl",
  hy2ObfsPassword: "obfs-a-secret-1234",
  hy2ObfsPasswordB: "obfs-b-secret-5678",
  tuicTlsCertPath: "/opt/vpn-manager/test-tuic/tuic.crt",
  tuicTlsKeyPath: "/opt/vpn-manager/test-tuic/tuic.key",
} satisfies RelayPairSecrets;

describe("provisionTemplates", () => {
  test("entry nginx uses separate conf and :8443", () => {
    const config = withDefaultRelayConfig({
      name: "x",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2" },
    });
    const nginx = renderEntryProvisionExtras(config, secrets)["/etc/nginx/conf.d/vpn-manager-subs.conf"]!;
    expect(nginx).toContain("/sub/");
    expect(nginx).toContain("8443");
    expect(nginx).not.toContain("listen 80");
  });

  test("exit includes hy2 salamander and awg nft", () => {
    const config = withDefaultRelayConfig({
      name: "x",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "test.example" },
    });
    const files = renderExitProvisionExtras(config, secrets);
    expect(files["/opt/vpn-manager/test-hy2/config.yaml"]).toContain("salamander");
    expect(files["/etc/vpn-relay/ruexit-awg.nft"]).toContain("awg0");
  });

  test("exit selfsteal Caddyfile places https_port in top-level global options block", () => {
    const config = withDefaultRelayConfig({
      name: "x",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "test.example" },
    });
    const caddyfile = renderExitProvisionExtras(config, secrets)["/opt/vpn-manager/test-selfsteal/Caddyfile"]!;
    expect(caddyfile).toMatch(/^\{\n\s*auto_https disable_redirects\n\s*https_port 8444\n\}\n/);
    const siteBlock = caddyfile.slice(caddyfile.indexOf("test.example {"));
    expect(siteBlock).not.toContain("https_port");
    expect(siteBlock).toContain("tls internal");
  });
});
