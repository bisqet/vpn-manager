import { describe, expect, test } from "bun:test";
import { buildExitRelayApplyPhases } from "./applyPhases";
import { CDN_NGINX_MANAGED_HEADER } from "./cdnFallback/nginxMerge";

describe("exit apply phases CDN nginx", () => {
  test("emit deletion and nginx reload when managed CDN configs are removed", () => {
    const stalePath = "/etc/nginx/conf.d/vpn-manager-cdn-orphan.conf";
    const phases = buildExitRelayApplyPhases({
      backupStamp: "test-stamp",
      backupPaths: [stalePath],
      changedPaths: new Set([stalePath]),
      deletedPaths: new Set([stalePath]),
      renderCtx: undefined,
      skipSidecarInstall: true,
      skipExitSubsPipeline: true,
      dockerE2e: false,
      backboneActive: "v6",
      xrayTieredBackbone: true,
      cdnPrereqs: { installNginx: true, installXray: true },
      healthProbe: { entryIpv4: "203.0.113.1", controlPort: 24680 },
    });
    const ids = phases.map((p) => p.id);
    expect(ids).toContain("cdn_nginx_delete");
    expect(ids).toContain("nginx_validate_reload");
    const del = phases.find((p) => p.id === "cdn_nginx_delete");
    expect(del?.script).toContain(stalePath);
    expect(del?.script).toContain(CDN_NGINX_MANAGED_HEADER);
  });
});