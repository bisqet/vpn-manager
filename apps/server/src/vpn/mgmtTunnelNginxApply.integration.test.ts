import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  VPN_MANAGER_NGINX_BACKUP_ROOT,
  VPN_MANAGER_NGINX_LOCK_PATH,
} from "../nginx/vpnManagerNginx";
import {
  buildMgmtTunnelNginxSnippetFile,
  renderMgmtTunnelNginxApplyScript,
  upsertMgmtTunnelIncludeInVhost,
} from "./mgmtTunnelNginxApply";
import {
  renderPanelNginxVhost,
  renderSubscriptionNginxVhost,
} from "../panel/panelNginx";
import { nginxListenSslStyleFromVersion } from "../nginx/vpnManagerNginx";

const nginxAvailable = (() => {
  const p = spawnSync("bash", ["-lc", "command -v nginx"], { encoding: "utf8" });
  return p.status === 0;
})();

const DEFAULT_VHOST = `server {
  listen 18080 default_server;
  listen [::]:18080 default_server;
  server_name _;
  # listen 443 ssl default_server;
  location / { return 404; }
}
`;

const PANEL_VHOST = `server {
  listen 18443 ssl;
  server_name panel.example.test;
  ssl_certificate __CERT__;
  ssl_certificate_key __KEY__;
  location / { return 200 "panel\\n"; }
}
`;

const SUB_CONF = `server {
  listen 19443 ssl;
  server_name sub.example.test;
  ssl_certificate __CERT__;
  ssl_certificate_key __KEY__;
  location / { return 404; }
}
`;

function localizeScript(script: string, root: string): string {
  return script
    .replaceAll("/etc/nginx", `${root}/etc/nginx`)
    .replaceAll(VPN_MANAGER_NGINX_BACKUP_ROOT, `${root}/var/backups/vpn-manager/nginx`)
    .replaceAll(VPN_MANAGER_NGINX_LOCK_PATH, `${root}/run/vpn-manager/nginx-apply.lock`);
}

async function runLocalizedScript(
  root: string,
  script: string,
  extraEnv?: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const localized = localizeScript(script, root);
  const nginxConf = join(root, "etc/nginx/nginx.conf");
  const proc = spawnSync("bash", ["-lc", localized], {
    encoding: "utf8",
    env: {
      ...process.env,
      VPN_MANAGER_NGINX_CONF: nginxConf,
      ...extraEnv,
    },
  });
  return {
    code: proc.status ?? 1,
    stdout: proc.stdout ?? "",
    stderr: proc.stderr ?? "",
  };
}

async function findBackupArtifacts(root: string): Promise<string[]> {
  const proc = spawnSync(
    "bash",
    [
      "-lc",
      `find ${root}/etc/nginx/sites-enabled ${root}/etc/nginx/conf.d -name '*.bak*' -o -name '*.vpn-manager*.bak*' 2>/dev/null || true`,
    ],
    { encoding: "utf8" },
  );
  return (proc.stdout ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

describe.skipIf(!nginxAvailable)("mgmtTunnelNginxApply integration (real nginx)", () => {
  let root: string;
  let certPath: string;
  let keyPath: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "vpnmgr-ngx-int-"));
    const ngx = join(root, "etc/nginx");
    await mkdir(join(ngx, "sites-enabled"), { recursive: true });
    await mkdir(join(ngx, "sites-available"), { recursive: true });
    await mkdir(join(ngx, "conf.d"), { recursive: true });
    await mkdir(join(ngx, "snippets"), { recursive: true });
    await mkdir(join(root, "var/backups/vpn-manager/nginx"), { recursive: true });
    await mkdir(join(root, "run/vpn-manager"), { recursive: true });
    await mkdir(join(root, "var/log/nginx"), { recursive: true });
    await mkdir(join(root, "var/run"), { recursive: true });
    await mkdir(join(root, "var/lib/nginx/body"), { recursive: true });
    await mkdir(join(root, "var/lib/nginx/proxy"), { recursive: true });
    await mkdir(join(root, "var/lib/nginx/fastcgi"), { recursive: true });
    await mkdir(join(root, "var/lib/nginx/uwsgi"), { recursive: true });
    await mkdir(join(root, "var/lib/nginx/scgi"), { recursive: true });

    certPath = join(root, "panel.crt");
    keyPath = join(root, "panel.key");
    spawnSync("openssl", [
      "req",
      "-x509",
      "-nodes",
      "-days",
      "1",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-subj",
      "/CN=panel.example.test",
    ]);

    const panelBody = PANEL_VHOST.replace(/__CERT__/g, certPath).replace(/__KEY__/g, keyPath);
    const subBody = SUB_CONF.replace(/__CERT__/g, certPath).replace(/__KEY__/g, keyPath);

    await writeFile(join(ngx, "sites-enabled/default"), DEFAULT_VHOST, "utf8");
    await writeFile(join(ngx, "sites-available/panel"), panelBody, "utf8");
    await symlink(join(ngx, "sites-available/panel"), join(ngx, "sites-enabled/panel"));
    await writeFile(join(ngx, "conf.d/sub.conf"), subBody, "utf8");
    await chmod(join(ngx, "sites-enabled/default"), 0o644);

    const nginxConf = `pid ${join(root, "var/run/nginx.pid")};
error_log ${join(root, "var/log/nginx/error.log")};
events { worker_connections 64; }
http {
  client_body_temp_path ${join(root, "var/lib/nginx/body")};
  proxy_temp_path ${join(root, "var/lib/nginx/proxy")};
  fastcgi_temp_path ${join(root, "var/lib/nginx/fastcgi")};
  uwsgi_temp_path ${join(root, "var/lib/nginx/uwsgi")};
  scgi_temp_path ${join(root, "var/lib/nginx/scgi")};
  include ${ngx}/mime.types;
  default_type application/octet-stream;
  access_log ${join(root, "var/log/nginx/access.log")};
  include ${ngx}/sites-enabled/*;
  include ${ngx}/conf.d/*.conf;
}
`;
    await writeFile(join(ngx, "nginx.conf"), nginxConf, "utf8");
    const mimeTypes = `types { text/plain txt; application/octet-stream bin; }
`;
    await writeFile(join(ngx, "mime.types"), mimeTypes, "utf8");

    const confPath = join(ngx, "nginx.conf");
    const test = spawnSync("nginx", ["-t", "-c", confPath], { encoding: "utf8" });
    if (test.status !== 0) {
      throw new Error(`fixture nginx -t failed: ${test.stderr}`);
    }
    spawnSync("nginx", ["-c", confPath], { encoding: "utf8" });
  });

  afterAll(async () => {
    const confPath = join(root, "etc/nginx/nginx.conf");
    spawnSync("nginx", ["-s", "stop", "-c", confPath], { encoding: "utf8" });
    await rm(root, { recursive: true, force: true });
  });

  it("applies snippet to HTTPS vhosts without touching the default site", async () => {
    const snippet = buildMgmtTunnelNginxSnippetFile(
      "location /cdn-mgmt { proxy_pass http://127.0.0.1:24444; }",
    );
    const panelResolved = join(root, "etc/nginx/sites-available/panel");
    const panelBefore = await readFile(panelResolved, "utf8");
    const subBefore = await readFile(join(root, "etc/nginx/conf.d/sub.conf"), "utf8");
    const script = renderMgmtTunnelNginxApplyScript({
      snippetFileContent: snippet,
      patches: [
        {
          path: "/etc/nginx/sites-enabled/panel",
          previousContent: panelBefore,
          nextContent: upsertMgmtTunnelIncludeInVhost(panelBefore),
        },
        {
          path: "/etc/nginx/conf.d/sub.conf",
          previousContent: subBefore,
          nextContent: upsertMgmtTunnelIncludeInVhost(subBefore),
        },
      ],
    });
    const res = await runLocalizedScript(root, script);
    expect(res.code).toBe(0);
    expect(await findBackupArtifacts(root)).toHaveLength(0);
    const defaultAfter = await readFile(join(root, "etc/nginx/sites-enabled/default"), "utf8");
    expect(defaultAfter).toBe(DEFAULT_VHOST);
    const { lstat } = await import("node:fs/promises");
    const st = await lstat(join(root, "etc/nginx/sites-enabled/panel"));
    expect(st.isSymbolicLink()).toBe(true);

    const second = await runLocalizedScript(root, script);
    expect(second.stdout).toMatch(/VPN_MANAGER_NGINX_(NOOP|OK)=1/);
    expect(second.code).toBe(0);
  });

  it("migrates stale vpn-manager backups out of sites-enabled before apply", async () => {
    const stale = join(root, "etc/nginx/sites-enabled/default.vpn-manager-mgmt-nginx.bak");
    await writeFile(stale, "stale duplicate server {}", "utf8");
    const snippet = buildMgmtTunnelNginxSnippetFile("location /x { }");
    const script = renderMgmtTunnelNginxApplyScript({
      snippetFileContent: snippet,
      patches: [],
    });
    const res = await runLocalizedScript(root, script);
    expect(res.code).toBe(0);
    const stillThere = await Bun.file(stale).exists();
    expect(stillThere).toBe(false);
  });

  it("leaves unrelated .bak files in include dirs", async () => {
    const unrelated = join(root, "etc/nginx/conf.d/manual.keep.bak");
    await writeFile(unrelated, "# kept", "utf8");
    const script = renderMgmtTunnelNginxApplyScript({
      snippetFileContent: buildMgmtTunnelNginxSnippetFile("location /y { }"),
      patches: [],
    });
    const res = await runLocalizedScript(root, script);
    expect(res.code).toBe(0);
    expect(await Bun.file(unrelated).exists()).toBe(true);
    expect((await readFile(unrelated, "utf8")).trim()).toBe("# kept");
  });

  it("rolls back when generated config fails nginx -t", async () => {
    const panelPath = join(root, "etc/nginx/sites-enabled/panel");
    const before = await readFile(panelPath, "utf8");
    const broken = renderMgmtTunnelNginxApplyScript({
      snippetFileContent: buildMgmtTunnelNginxSnippetFile("this is not valid nginx;"),
      patches: [
        {
          path: "/etc/nginx/sites-enabled/panel",
          previousContent: before,
          nextContent: `${before}\nthis is not valid nginx inside vhost`,
        },
      ],
    });
    const res = await runLocalizedScript(root, broken);
    expect(res.code).toBe(1);
    expect(`${res.stdout}\n${res.stderr}`).toContain("VPN_MANAGER_NGINX_ROLLBACK_DONE=1");
    const after = await readFile(panelPath, "utf8");
    expect(after).toBe(before);
  });

  it("aborts when backup cannot be created", async () => {
    const fakeBin = join(root, "fakebin");
    await mkdir(fakeBin, { recursive: true });
    await writeFile(
      join(fakeBin, "cp"),
      `#!/bin/bash
if [ "$1" = "-a" ]; then exit 1; fi
exec /bin/cp "$@"
`,
      { mode: 0o755 },
    );
    const script = renderMgmtTunnelNginxApplyScript({
      snippetFileContent: buildMgmtTunnelNginxSnippetFile("location /z { }"),
      patches: [
        {
          path: "/etc/nginx/sites-enabled/panel",
          previousContent: "",
          nextContent: `${await readFile(join(root, "etc/nginx/sites-available/panel"), "utf8")}`,
        },
      ],
    });
    const localized = localizeScript(script, root);
    const nginxConf = join(root, "etc/nginx/nginx.conf");
    const res = spawnSync("bash", ["-c", localized], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        VPN_MANAGER_NGINX_CONF: nginxConf,
      },
    });
    expect(res.status).toBe(3);
    expect(res.stderr ?? "").toContain("no nginx files were modified");
    const after = await readFile(join(root, "etc/nginx/sites-available/panel"), "utf8");
    expect(after).toContain("listen 18443 ssl");
  });

  it("rolls back when reload fails", async () => {
    const panelBefore = await readFile(join(root, "etc/nginx/sites-available/panel"), "utf8");
    const snippet = buildMgmtTunnelNginxSnippetFile("location /reload-fail { }");
    const script = renderMgmtTunnelNginxApplyScript({
      snippetFileContent: snippet,
      patches: [],
    });
    const res = await runLocalizedScript(root, script, {
      VPN_MANAGER_NGINX_TEST_FORCE_RELOAD_FAIL: "1",
    });
    expect(res.code).toBe(1);
    expect(`${res.stdout}\n${res.stderr}`).toContain("VPN_MANAGER_NGINX_ROLLBACK_DONE=1");
    const panelAfter = await readFile(join(root, "etc/nginx/sites-available/panel"), "utf8");
    expect(panelAfter).toBe(panelBefore);
  });

  it("normalises mode to 0644 without content change", async () => {
    const subPath = join(root, "etc/nginx/conf.d/sub.conf");
    const snippetPath = join(root, "etc/nginx/snippets/vpn-manager-mgmt-tunnel.conf");
    await chmod(subPath, 0o600);
    const before = await readFile(subPath, "utf8");
    const snippetOnDisk = (await readFile(snippetPath, "utf8").catch(() => "")) ||
      buildMgmtTunnelNginxSnippetFile("location /mode-norm { }");
    const script = renderMgmtTunnelNginxApplyScript({
      snippetFileContent: snippetOnDisk,
      patches: [
        {
          path: "/etc/nginx/conf.d/sub.conf",
          previousContent: before,
          nextContent: before,
        },
      ],
    });
    const res = await runLocalizedScript(root, script);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("VPN_MANAGER_NGINX_OK=1");
    expect((await readFile(subPath, "utf8"))).toBe(before);
    const st = await import("node:fs/promises").then((m) => m.stat(subPath));
    expect(st.mode & 0o777).toBe(0o644);
  });
});

describe.skipIf(!nginxAvailable)("panel render http2 branches", () => {
  it("detects nginx version and renders subscription vhost for syntax", () => {
    const ver = spawnSync("nginx", ["-v"], { encoding: "utf8" });
    const style = nginxListenSslStyleFromVersion(`${ver.stderr}${ver.stdout}`);
    const vhost = renderSubscriptionNginxVhost({
      subHost: "sub.example.test",
      appPort: 3000,
      sslCertPath: "/x.crt",
      sslKeyPath: "/x.key",
      subscriptionBaseUrl: "https://sub.example.test",
      listenSslStyle: style,
    });
    if (style === "modern_http2_directive") {
      expect((vhost.match(/http2 on;/g) ?? []).length).toBe(1);
    } else {
      expect(vhost).toContain("ssl http2");
    }
    const panel = renderPanelNginxVhost({
      panelHost: "panel.example.test",
      panelPort: 2053,
      appPort: 3000,
      webBasePathSlug: "",
      listenSslStyle: style,
    });
    expect(panel.length).toBeGreaterThan(10);
  });
});