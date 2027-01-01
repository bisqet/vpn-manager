import { describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { redactForDiff } from "./fileDiff";
import { renderExitRelayFiles } from "./renderRelayBundle";
import { buildRelaySubscriberArtifacts } from "./relayExitSubscriptionBuild";
import { exitRestartUnitsForChangedPaths } from "./relayApplyPaths";
import { ensureCdnFallbackSecrets } from "./cdnFallback/secrets";
import {
  appendCdnFallbackExitFiles,
  CDN_NGINX_CONF_PATH,
  renderCdnNginxOrigin,
  renderCdnNginxOriginForRoutes,
  renderXrayCdnJson,
} from "./cdnFallback/render";
import { buildCdnProviderInstructions } from "./cdnFallback/instructions";
import { buildCdnVlessShareLink, applyCdnFallbackToSubscriberArtifacts } from "./cdnFallback/subscription";
import { cdnFallbackEndpointSchema, type CdnFallbackEndpoint } from "./cdnFallback/schema";

function parsedCdn(cf: Partial<CdnFallbackEndpoint>): CdnFallbackEndpoint {
  return cdnFallbackEndpointSchema.parse({ enabled: true, deliveryDomain: "cdn.example.com", ...cf });
}

async function writeTempTlsCerts(dir: string): Promise<{ cert: string; key: string }> {
  await mkdir(dir, { recursive: true });
  const cert = `${dir}/fullchain.pem`;
  const key = `${dir}/privkey.pem`;
  const proc = Bun.spawn(
    [
      "openssl",
      "req",
      "-x509",
      "-nodes",
      "-newkey",
      "rsa:2048",
      "-days",
      "1",
      "-subj",
      "/CN=cdn.example.com",
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const code = await proc.exited;
  if (code !== 0) {
    const err = await new Response(proc.stderr).text();
    throw new Error(`openssl cert generation failed: ${err.trim()}`);
  }
  return { cert, key };
}

function nginxConfForSyntaxTest(
  nginxOrigin: string,
  domain: string,
  cert: string,
  key: string,
  pidPath: string,
): string {
  const substituted = nginxOrigin
    .replace(`/etc/letsencrypt/live/${domain}/fullchain.pem`, cert)
    .replace(`/etc/letsencrypt/live/${domain}/privkey.pem`, key)
    .replaceAll("listen 80;", "listen 18080;")
    .replaceAll("listen [::]:80;", "listen [::]:18080;")
    .replaceAll("listen 443 ssl http2;", "listen 18443 ssl http2;")
    .replaceAll("listen [::]:443 ssl http2;", "listen [::]:18443 ssl http2;");
  const tmpBase = pidPath.replace(/\/[^/]+$/, "");
  return `pid ${pidPath};
error_log ${tmpBase}/error.log;
events {}
http {
  client_body_temp_path ${tmpBase}/body;
  proxy_temp_path ${tmpBase}/proxy;
  fastcgi_temp_path ${tmpBase}/fastcgi;
  uwsgi_temp_path ${tmpBase}/uwsgi;
  scgi_temp_path ${tmpBase}/scgi;
${substituted}
}
`;
}

const baseConfig = () =>
  withDefaultRelayConfig({
    name: "cdn-test",
    entryAddresses: { ipv4: "203.0.113.10" },
    exitAddresses: { ipv4: "198.51.100.20", tlsName: "exit.example.com" },
    cdnFallback: {
      enabled: true,
      provider: "yandex-cdn",
      deliveryDomain: "cdn.example.com",
      cdnCnameTarget: "gv-edge.example.net",
      originLockdown: "prep",
    },
  });

async function secretsWithCdn() {
  const base = await generateRelayPairSecrets();
  return ensureCdnFallbackSecrets(base).secrets;
}

describe("cdn fallback render", () => {
  test("disabled config is strict no-op on exit bundle", async () => {
    const config = withDefaultRelayConfig({
      name: "noop",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "198.51.100.20", tlsName: "exit.example.com" },
    });
    const secrets = await generateRelayPairSecrets();
    const files = renderExitRelayFiles(config, secrets).files;
    expect(files[CDN_NGINX_CONF_PATH]).toBeUndefined();
    expect(files["/etc/vpn-relay/xray-cdn.json"]).toBeUndefined();
  });

  test("xray-cdn uses vlessenc decryption and subscriber uuid", async () => {
    const cf = parsedCdn(baseConfig().cdnFallback ?? {});
    const secrets = await secretsWithCdn();
    const json = renderXrayCdnJson(cf, secrets, [
      { token: "00000000-0000-4000-8000-000000000099", disabled: false },
    ]);
    const parsed = JSON.parse(json) as {
      inbounds: { settings: { decryption?: string; clients: { id: string }[] } }[];
    };
    expect(parsed.inbounds[0]?.settings.decryption).toContain("mlkem768x25519plus.native");
    expect(parsed.inbounds[0]?.settings.clients[0]?.id).toBe("00000000-0000-4000-8000-000000000099");
  });

  test("nginx prep vs enforced lockdown", async () => {
    const secrets = await secretsWithCdn();
    const cfPrep = parsedCdn({ ...baseConfig().cdnFallback, originLockdown: "prep" });
    const prep = renderCdnNginxOrigin(cfPrep, secrets);
    expect(prep).toContain("listen 80");
    expect(prep).toContain("location = /assets/v2/feed");
    expect(prep).toContain("location ^~ /assets/v2/feed/");
    expect(prep).not.toContain("if ($edge_ok_cdn_example_com = 0)");

    const cfEnf = parsedCdn({ ...baseConfig().cdnFallback, originLockdown: "enforced" });
    const enf = renderCdnNginxOrigin(cfEnf, secrets);
    expect(enf).toContain("if ($edge_ok_cdn_example_com = 0) { return 404; }");
    const httpBlock = enf.split("listen 443")[0] ?? "";
    expect(httpBlock).not.toContain("proxy_pass http://127.0.0.1:20443");
    expect(enf).toContain("large_client_header_buffers 8 16k");
    expect(enf).not.toContain("proxy_set_header Upgrade");
    expect(enf).not.toContain("access_log $http_x_edge_token");
  });

  test(
    "merged routes use prefix locations for packet-up subpaths",
    async () => {
    const nginx = renderCdnNginxOriginForRoutes("cdn.example.com", "a".repeat(32), [
      { path: "/assets/v2/aa", upstream: "http://127.0.0.1:20443", originLockdown: "prep" },
      { path: "/assets/v2/bb", upstream: "http://127.0.0.1:20444", originLockdown: "enforced" },
    ]);
    expect(nginx).toContain("location ^~ /assets/v2/aa/");
    expect(nginx).toContain("location ^~ /assets/v2/bb/");
    expect(nginx).not.toContain("$connection_upgrade");
    const whichProc = Bun.spawn(["which", "nginx"], { stdout: "pipe" });
    const whichOut = await new Response(whichProc.stdout).text();
    await whichProc.exited;
    const whichOpenssl = Bun.spawn(["which", "openssl"], { stdout: "pipe" });
    const opensslOut = await new Response(whichOpenssl.stdout).text();
    await whichOpenssl.exited;
    if (whichOut.trim() && opensslOut.trim()) {
      const stamp = Date.now();
      const certDir = `/tmp/vpn-mgr-cdn-nginx-certs-${stamp}`;
      const { cert, key } = await writeTempTlsCerts(certDir);
      const tmp = `/tmp/vpn-mgr-cdn-nginx-test-${stamp}.conf`;
      const pidPath = `/tmp/vpn-mgr-cdn-nginx-pid-${stamp}.pid`;
      const tmpBase = pidPath.replace(/\/[^/]+$/, "");
      await mkdir(`${tmpBase}/body`, { recursive: true });
      await mkdir(`${tmpBase}/proxy`, { recursive: true });
      await mkdir(`${tmpBase}/fastcgi`, { recursive: true });
      await mkdir(`${tmpBase}/uwsgi`, { recursive: true });
      await mkdir(`${tmpBase}/scgi`, { recursive: true });
      await Bun.write(tmp, nginxConfForSyntaxTest(nginx, "cdn.example.com", cert, key, pidPath));
      const proc = Bun.spawn(["nginx", "-t", "-c", tmp], { stdout: "pipe", stderr: "pipe" });
      const code = await proc.exited;
      if (code !== 0) {
        const err = await new Response(proc.stderr).text();
        throw new Error(`nginx -t failed: ${err.trim()}`);
      }
      expect(code).toBe(0);
    }
  },
    20_000,
  );

  test("edge token redacted in diff preview", async () => {
    const secrets = await secretsWithCdn();
    const cf = parsedCdn(baseConfig().cdnFallback ?? {});
    const nginx = renderCdnNginxOrigin(cf, secrets);
    const redacted = redactForDiff(nginx);
    expect(redacted).not.toContain(secrets.cdnEdgeTokenHex);
    expect(redacted).toContain("edge_ok");
  });
});

describe("cdn fallback subscription", () => {
  test("vless share link encoding for XHTTP GET header", async () => {
    const link = buildCdnVlessShareLink({
      uuid: "00000000-0000-4000-8000-0000000000aa",
      cdnDomain: "cdn.example.com",
      path: "/assets/v2/feed",
      clientEncryption: "mlkem768x25519plus.native:testsegment",
      vlessencEnabled: true,
      uplinkHTTPMethod: "GET",
      uplinkDataPlacement: "header",
      scMaxEachPostBytes: 2048,
      scMinPostsIntervalMs: 30,
      displayName: "User",
    });
    expect(link).toContain("cdn.example.com");
    expect(link).toContain("type=xhttp");
    expect(link).toContain("mode=packet-up");
    expect(link).toContain("encryption=mlkem768x25519plus.native");
    expect(link).toContain("path=%2Fassets%2Fv2%2Ffeed");
    expect(link).not.toContain("%252F");
    expect(link).toContain("extra=");
  });

  test("subscriber artifacts include CDN outbound when enabled", async () => {
    const config = baseConfig();
    const secrets = await secretsWithCdn();
    const art = buildRelaySubscriberArtifacts(config, secrets, {
      displayName: "U",
      token: "00000000-0000-4000-8000-0000000000bb",
    });
    const plain = Buffer.from(art.linksB64Lines, "base64").toString("utf8");
    expect(plain).toContain("cdn.example.com");
    const outbounds = art.xray.outbounds as { tag: string }[];
    expect(outbounds.some((o) => o.tag === "cdn")).toBe(true);
    expect(outbounds.some((o) => o.tag === "cdn-hc-delay")).toBe(true);
    const sbOutbounds = art.singbox.outbounds as { tag: string; transport?: { type?: string } }[];
    expect(sbOutbounds.some((o) => o.tag === "cdn" || o.transport?.type === "xhttp")).toBe(false);
  });

  test("renderXrayCdnJson emits decryption none when vlessenc is disabled", async () => {
    const cf = parsedCdn({ ...baseConfig().cdnFallback, vlessencEnabled: false });
    const secrets = await secretsWithCdn();
    const parsed = JSON.parse(renderXrayCdnJson(cf, secrets, [])) as {
      inbounds: { settings: { decryption?: string } }[];
    };
    expect(parsed.inbounds[0]?.settings.decryption).toBe("none");
  });

  test("exitRestartUnitsForChangedPaths restarts custom xray-cdn service only", () => {
    const units = exitRestartUnitsForChangedPaths(new Set(["/etc/vpn-relay/xray-cdn-custom.json"]));
    expect(units).toEqual(["xray-cdn-custom.service"]);
  });

  test("applyCdnFallback no-op when disabled", async () => {
    const config = withDefaultRelayConfig({
      name: "x",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "198.51.100.20" },
    });
    const secrets = await generateRelayPairSecrets();
    const base = buildRelaySubscriberArtifacts(config, secrets, {
      displayName: "U",
      token: "00000000-0000-4000-8000-0000000000cc",
    });
    const next = applyCdnFallbackToSubscriberArtifacts(
      config,
      secrets,
      { displayName: "U", token: "00000000-0000-4000-8000-0000000000cc" },
      base,
    );
    expect(next.linksB64Lines).toBe(base.linksB64Lines);
  });
});

describe("cdn fallback instructions", () => {
  test("yandex provider checklist matches Certificate Manager-first console flow", async () => {
    const config = baseConfig();
    const secrets = await secretsWithCdn();
    const doc = buildCdnProviderInstructions(config, secrets, { revealSecrets: false });
    expect(doc?.provider).toBe("yandex-cdn");
    expect(doc?.steps[0]?.id).toBe("yandex-cert");
    expect(doc?.steps.some((s) => s.id === "dns-cname")).toBe(true);
    expect(doc?.steps.some((s) => s.id === "yandex-origin-group")).toBe(true);
    const originStep = doc?.steps.find((s) => s.id === "yandex-origin-group");
    expect(originStep?.copyValues?.some((c) => c.label === "Origin type" && c.value === "Server")).toBe(true);
    const headerStep = doc?.steps.find((s) => s.id === "yandex-headers");
    expect(headerStep?.body).toContain("GET, HEAD, OPTIONS");
    expect(headerStep?.copyValues?.some((c) => c.label === "Header name" && c.value === "X-Edge-Token")).toBe(
      true,
    );
    expect(headerStep?.copyValues?.[1]?.value).not.toBe(secrets.cdnEdgeTokenHex);
  });
});

describe("cdn fallback provision merge", () => {
  test("appendCdnFallbackExitFiles writes systemd units", async () => {
    const config = baseConfig();
    const secrets = await secretsWithCdn();
    const files: Record<string, string> = {};
    appendCdnFallbackExitFiles(files, config, secrets, []);
    expect(files["/etc/systemd/system/xray-cdn.service"]).toContain("xray-cdn.json");
    expect(files["/usr/local/sbin/vpn-cdn-probe.sh"]).toContain("X-Edge-Token");
  });
  test("hc-delay is disabled by default and quota-guard defaults to 1000 GB", async () => {
    const config = baseConfig();
    const secrets = await secretsWithCdn();
    const files: Record<string, string> = {};
    appendCdnFallbackExitFiles(files, config, secrets, []);
    expect(files["/etc/systemd/system/cdn-hc-delay.service"]).toBeUndefined();
    expect(files["/etc/systemd/system/cdn-hc-delay-xray.service"]).toBeUndefined();
    expect(files["/usr/local/lib/cdn-quota-guard/guard.py"]).toContain("DEF_LIMIT = 1000000000000");
    expect(files["/usr/local/lib/cdn-quota-guard/guard.py"]).toContain('SVC = "xray-cdn.service"');
    expect(files["/etc/systemd/system/cdn-quota-guard.service"]).toContain("guard.py");
    expect(files["/etc/systemd/system/cdn-quota-guard.timer"]).toContain("OnUnitActiveSec=1h");
  });

  test("supports non-colliding service/nginx names and shared-host skip flags", async () => {
    const config = withDefaultRelayConfig({
      name: "cdn-shared",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "198.51.100.20", wanInterface: "eth0", tlsName: "exit.example.com" },
      cdnFallback: {
        enabled: true,
        provider: "yandex-cdn",
        deliveryDomain: "cdn2.example.com",
        serviceName: "xray-cdn-alt",
        nginxConfName: "cdn-alt.conf",
        monthlyQuotaGb: 500,
        xrayCdnListenPort: 20444,
        skipNginxOrigin: true,
        scopedHostFiles: true,
      },
    });
    const secrets = await secretsWithCdn();
    const files: Record<string, string> = {};
    appendCdnFallbackExitFiles(files, config, secrets, []);
    expect(files["/etc/vpn-relay/xray-cdn-alt.json"]).toContain('"port": 20444');
    expect(files["/etc/systemd/system/xray-cdn-alt.service"]).toContain("xray-cdn-alt.json");
    expect("/etc/nginx/conf.d/cdn-alt.conf" in files).toBe(false);
    expect(files["/usr/local/lib/cdn-quota-guard/guard-xray-cdn-alt.py"]).toContain('IFACE = "lo"');
    expect(files["/usr/local/lib/cdn-quota-guard/guard-xray-cdn-alt.py"]).toContain('SVC = "xray-cdn-alt.service"');
    expect(files["/usr/local/lib/cdn-quota-guard/guard-xray-cdn-alt.py"]).toContain("DEF_LIMIT = 500000000000");
    expect(files["/etc/systemd/system/cdn-quota-guard-xray-cdn-alt.service"]).toContain("guard-xray-cdn-alt.py");
  });
});
