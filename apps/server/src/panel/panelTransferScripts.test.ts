import { describe, expect, test } from "bun:test";
import { renderPanelNginxVhost } from "./panelNginx";
import {
  missingToolIdsFromChecks,
  renderBootstrapDepsScript,
  renderResolvePanelTlsScript,
  renderStageCodeScript,
} from "./panelTransferScripts";

describe("panelTransferScripts", () => {
  test("missingToolIdsFromChecks collects non-ok tool checks", () => {
    expect(
      missingToolIdsFromChecks([
        { id: "bun", status: "warn" },
        { id: "nginx", status: "ok" },
        { id: "git", status: "warn" },
      ]),
    ).toEqual(["bun", "git"]);
  });

  test("renderBootstrapDepsScript installs apt packages and bun when needed", () => {
    const script = renderBootstrapDepsScript(["bun", "nginx"]);
    expect(script).toContain("apt-get install -y");
    expect(script).toContain("nginx sqlite3 git");
    expect(script).toContain("bun.sh/install");
    expect(script).toContain("/usr/local/bin/bun");
  });

  test("renderStageCodeScript runs bun install before web build", () => {
    const script = renderStageCodeScript("/tmp/vpn-manager.bundle");
    expect(script).toContain("bun install --frozen-lockfile");
    expect(script).toContain("bun --cwd apps/web build");
  });

  test("renderResolvePanelTlsScript falls back to self-signed paths", () => {
    const script = renderResolvePanelTlsScript("panel.example.test");
    expect(script).toContain("openssl req -x509");
    expect(script).toContain("/etc/vpn-manager/tls/panel.example.test.crt");
    expect(script).toContain("subjectAltName=DNS:panel.example.test");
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
    expect(vhost).toContain('proxy_set_header Connection "upgrade";');
    expect(vhost).toContain("proxy_read_timeout 3600s");
  });
});