import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  renderMgmtCdnDedicatedNginxVhost,
  renderPanelNginxVhost,
  renderSubscriptionNginxVhost,
} from "./panelNginx";
import { MGMT_TUNNEL_NGINX_SNIPPET_PATH } from "../vpn/mgmtTunnelNginxApply";
import {
  replaceLoopbackListensWithPublic443,
  restoreNginxHttpsListensFromManifest,
  rewriteNginxHttpsListensToBackend,
  stripNginxProxyProtocolRealIp,
} from "../relay/sni443/httpsListenMove";

const nginxAvailable = (() => {
  const p = spawnSync("bash", ["-lc", "command -v nginx"], { encoding: "utf8" });
  return p.status === 0;
})();

const nginxVersionOutput = (() => {
  if (!nginxAvailable) return "";
  const p = spawnSync("nginx", ["-v"], { encoding: "utf8" });
  return `${p.stderr}\n${p.stdout}`;
})();

const isModernHttp2 =
  /nginx\/1\.(2[6-9]|[3-9][0-9])/.test(nginxVersionOutput) ||
  /nginx\/1\.25\.([1-9]|[1-9][0-9])/.test(nginxVersionOutput);

function nginxSyntaxOk(confPath: string): void {
  const test = spawnSync("nginx", ["-t", "-c", confPath], { encoding: "utf8" });
  if (test.status !== 0) {
    throw new Error(`nginx -t failed: ${test.stderr}\n${test.stdout}`);
  }
  expect(test.status).toBe(0);
}

async function setupConfRoot(serverBlocks: string): Promise<{ root: string; confPath: string }> {
  const root = await mkdtemp(join(tmpdir(), "vpnmgr-panel-ngx-"));
  const ngx = join(root, "etc/nginx");
  const lib = join(root, "var/lib/nginx");
  await mkdir(join(root, "var/log/nginx"), { recursive: true });
  await mkdir(join(root, "var/run"), { recursive: true });
  for (const sub of ["body", "proxy", "fastcgi", "uwsgi", "scgi"]) {
    await mkdir(join(lib, sub), { recursive: true });
  }
  const cert = join(root, "cert.pem");
  const key = join(root, "key.pem");
  spawnSync("openssl", [
    "req",
    "-x509",
    "-nodes",
    "-days",
    "1",
    "-newkey",
    "rsa:2048",
    "-keyout",
    key,
    "-out",
    cert,
    "-subj",
    "/CN=panel.example.test",
  ]);
  const confPath = join(ngx, "nginx.conf");
  await mkdir(ngx, { recursive: true });
  const body = serverBlocks
    .replaceAll("__CERT__", cert)
    .replaceAll("__KEY__", key)
    .replaceAll("listen 443 ", "listen 19443 ")
    .replaceAll("listen [::]:443 ", "listen [::]:19443 ")
    .replaceAll("listen 8443 ", "listen 18443 ")
    .replaceAll("listen [::]:8443 ", "listen [::]:18443 ")
    .replaceAll("listen 2053 ", "listen 12053 ")
    .replaceAll("listen [::]:2053 ", "listen [::]:12053 ")
    .replaceAll("127.0.0.1:10443", "127.0.0.1:29443")
    .replaceAll("[::1]:10443", "[::1]:29443");
  const nginxConf = `pid ${join(root, "var/run/nginx.pid")};
error_log ${join(root, "var/log/nginx/error.log")};
events { worker_connections 32; }
http {
  client_body_temp_path ${join(lib, "body")};
  proxy_temp_path ${join(lib, "proxy")};
  fastcgi_temp_path ${join(lib, "fastcgi")};
  uwsgi_temp_path ${join(lib, "uwsgi")};
  scgi_temp_path ${join(lib, "scgi")};
  access_log ${join(root, "var/log/nginx/access.log")};
  default_type application/octet-stream;
${body}
}
`;
  const snippetDir = join(ngx, "snippets");
  const snippetPath = join(snippetDir, "vpn-manager-mgmt-tunnel.conf");
  await mkdir(snippetDir, { recursive: true });
  await writeFile(
    snippetPath,
    "# vpn-manager mgmt tunnel (test stub)\nlocation /cdn-mgmt-stub/ { return 404; }\n",
    "utf8",
  );
  const confBody = body.replaceAll(MGMT_TUNNEL_NGINX_SNIPPET_PATH, snippetPath);
  const nginxConfFinal = nginxConf.replace(body, confBody);
  await writeFile(confPath, nginxConfFinal, "utf8");
  return { root, confPath };
}

describe.skipIf(!nginxAvailable)("panel nginx vhost syntax (real nginx -t)", () => {
  const roots: string[] = [];

  afterAll(async () => {
    for (const r of roots) {
      await rm(r, { recursive: true, force: true });
    }
  });

  it.skipIf(!isModernHttp2)(
    "modern http2: subscription vhost with 443 and 8443 passes nginx -t",
    async () => {
      const vhost = renderSubscriptionNginxVhost({
        subHost: "sub.example.test",
        appPort: 3000,
        sslCertPath: "__CERT__",
        sslKeyPath: "__KEY__",
        subscriptionBaseUrl: "https://sub.example.test",
        listenSslStyle: "modern_http2_directive",
      });
      expect((vhost.match(/http2 on;/g) ?? []).length).toBe(1);
      const { root, confPath } = await setupConfRoot(vhost);
      roots.push(root);
      nginxSyntaxOk(confPath);
    },
  );

  it("legacy http2 listen syntax passes nginx -t", async () => {
    const cases = [
      renderPanelNginxVhost({
        panelHost: "panel.example.test",
        panelPort: 2053,
        appPort: 3000,
        webBasePathSlug: "slug",
        sslCertPath: "__CERT__",
        sslKeyPath: "__KEY__",
        listenSslStyle: "legacy_http2_on_listen",
      }),
      renderSubscriptionNginxVhost({
        subHost: "sub.example.test",
        appPort: 3000,
        sslCertPath: "__CERT__",
        sslKeyPath: "__KEY__",
        subscriptionBaseUrl: "https://sub.example.test",
        listenSslStyle: "legacy_http2_on_listen",
      }),
      renderMgmtCdnDedicatedNginxVhost({
        serverName: "mgmt-only.example.test",
        sslCertPath: "__CERT__",
        sslKeyPath: "__KEY__",
        includeMgmtTunnelSnippet: false,
        listenSslStyle: "legacy_http2_on_listen",
      }),
    ];
    for (const block of cases) {
      const { root, confPath } = await setupConfRoot(block);
      roots.push(root);
      nginxSyntaxOk(confPath);
    }
  });

  it.skipIf(!isModernHttp2)(
    "production legacy loopback then modern re-render disables with nginx -t",
    async () => {
      const backend = 10_443;
      const legacyMigrated = renderSubscriptionNginxVhost({
        subHost: "sub.example.test",
        appPort: 3000,
        sslCertPath: "__CERT__",
        sslKeyPath: "__KEY__",
        subscriptionBaseUrl: "https://sub.example.test",
        listenSslStyle: "legacy_http2_on_listen",
        sni443Front: { enabled: true, backendPort: backend },
      }).replace(
        `listen 127.0.0.1:${backend} ssl proxy_protocol;`,
        `listen 127.0.0.1:${backend} ssl http2 proxy_protocol;`,
      );
      const modernRendered = renderSubscriptionNginxVhost({
        subHost: "sub.example.test",
        appPort: 3000,
        sslCertPath: "__CERT__",
        sslKeyPath: "__KEY__",
        subscriptionBaseUrl: "https://sub.example.test",
        listenSslStyle: "modern_http2_directive",
        sni443Front: { enabled: true, backendPort: backend },
      });
      for (const body of [modernRendered, legacyMigrated]) {
        const disabled = replaceLoopbackListensWithPublic443(
          stripNginxProxyProtocolRealIp(body),
          backend,
          "modern_http2_directive",
        );
        const { root, confPath } = await setupConfRoot(disabled);
        roots.push(root);
        nginxSyntaxOk(confPath);
      }
    },
  );

  it.skipIf(!isModernHttp2)(
    "modern subscription with sni443 front disables to public 443 and passes nginx -t",
    async () => {
      const backend = 10_443;
      const deployed = renderSubscriptionNginxVhost({
        subHost: "sub.example.test",
        appPort: 3000,
        sslCertPath: "__CERT__",
        sslKeyPath: "__KEY__",
        subscriptionBaseUrl: "https://sub.example.test",
        listenSslStyle: "modern_http2_directive",
        sni443Front: { enabled: true, backendPort: backend },
      });
      let disabled = stripNginxProxyProtocolRealIp(deployed);
      disabled = replaceLoopbackListensWithPublic443(
        disabled,
        backend,
        "modern_http2_directive",
      );
      expect((disabled.match(/http2 on;/g) ?? []).length).toBe(1);
      const { root, confPath } = await setupConfRoot(disabled);
      roots.push(root);
      nginxSyntaxOk(confPath);
    },
  );

  it.skipIf(!isModernHttp2)(
    "modern subscription vhost passes nginx -t after sni443 https migrate round-trip",
    async () => {
      const backend = 10_443;
      const src = renderSubscriptionNginxVhost({
        subHost: "sub.example.test",
        appPort: 3000,
        sslCertPath: "__CERT__",
        sslKeyPath: "__KEY__",
        subscriptionBaseUrl: "https://sub.example.test",
        listenSslStyle: "modern_http2_directive",
      });
      const moved = rewriteNginxHttpsListensToBackend(src, backend, {
        realIpDirectives: true,
        withProxyProtocol: true,
        listenSslStyle: "modern_http2_directive",
      });
      expect(moved.changed).toBe(true);
      const { root: migratedRoot, confPath: migratedConf } = await setupConfRoot(moved.content);
      roots.push(migratedRoot);
      nginxSyntaxOk(migratedConf);

      const manifest = moved.manifest.map((e) => ({
        ...e,
        file: "/etc/nginx/conf.d/vpn-manager-sub-domain.conf",
      }));
      let restored = restoreNginxHttpsListensFromManifest(moved.content, manifest, backend);
      restored = stripNginxProxyProtocolRealIp(restored);
      const { root: restoredRoot, confPath: restoredConf } = await setupConfRoot(restored);
      roots.push(restoredRoot);
      nginxSyntaxOk(restoredConf);
    },
  );

  it.skipIf(!isModernHttp2)("modern http2: panel and mgmt CDN vhosts pass nginx -t", async () => {
    const panel = renderPanelNginxVhost({
      panelHost: "panel.example.test",
      panelPort: 2053,
      appPort: 3000,
      webBasePathSlug: "",
      sslCertPath: "__CERT__",
      sslKeyPath: "__KEY__",
      listenSslStyle: "modern_http2_directive",
    });
    const mgmt = renderMgmtCdnDedicatedNginxVhost({
      serverName: "panel.example.test",
      sslCertPath: "__CERT__",
      sslKeyPath: "__KEY__",
      includeMgmtTunnelSnippet: true,
      listenSslStyle: "modern_http2_directive",
    });
    const { root, confPath } = await setupConfRoot(`${panel}\n${mgmt}`);
    roots.push(root);
    nginxSyntaxOk(confPath);
  });
});