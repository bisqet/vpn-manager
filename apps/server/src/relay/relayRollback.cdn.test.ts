import { describe, expect, test } from "bun:test";
import { withDefaultRelayConfig } from "./defaults";
import { buildRelayRollbackScript } from "./relayRollback";
import { buildRollbackScript } from "./relayApplyPaths";
import { relayPairConfigSchema } from "./types";

describe("CDN nginx rollback", () => {
  test("buildRelayRollbackScript restores every path from apply backup list", () => {
    const config = relayPairConfigSchema.parse(
      withDefaultRelayConfig({
        name: "p",
        entryAddresses: { ipv4: "203.0.113.1" },
        exitAddresses: { ipv4: "203.0.113.2" },
        cdnFallback: { enabled: true, deliveryDomain: "edge.example.test" },
      }),
    );
    const cdnPath = "/etc/nginx/conf.d/vpn-manager-cdn-origin.conf";
    const script = buildRelayRollbackScript("test-stamp", "exit", config, {}, {
      backupPaths: [cdnPath, "/etc/vpn-relay/xray-cdn.json"],
      changedPaths: new Set([cdnPath]),
    });
    expect(script).toContain(cdnPath);
    expect(script).toMatch(/reload nginx|systemctl reload nginx/);
  });

  test("buildRollbackScript restores managed CDN conf paths listed only in MANIFEST", () => {
    const script = buildRollbackScript("s1", ["/etc/vpn-relay/foo"], "", { nginxReload: true });
    expect(script).toContain("/etc/nginx/conf.d/vpn-manager-cdn*.conf");
    expect(script).toContain('done < "$manifest"');
  });
});