import { describe, expect, test } from "bun:test";
import { execSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import {
  compileEffectiveEntryRouting,
  compileEffectiveExitRouting,
  type EffectiveExitRouting,
} from "./chainRoutingCompile";
import {
  renderExitSidecarAuthFiles,
  renderExitXraySidecarConfig,
  renderHy2ServerYaml,
  renderTuicSingboxConfig,
  renderVlessVisionSingboxConfig,
} from "./relaySidecarAuth";

const XRAY_BIN =
  process.env.XRAY_BIN ?? join(import.meta.dir, "../../../../tools/xray/xray");
const HAS_XRAY_BIN = existsSync(XRAY_BIN);

function substituteSelfSignedCerts(jsonText: string, certPath: string, keyPath: string): string {
  execSync(
    `openssl req -x509 -newkey rsa:2048 -nodes -keyout '${keyPath}' -out '${certPath}' -days 1 -subj '/CN=test'`,
    { stdio: "pipe" },
  );
  return jsonText
    .replace(/"certificateFile":\s*"[^"]+"/g, `"certificateFile": "${certPath}"`)
    .replace(/"keyFile":\s*"[^"]+"/g, `"keyFile": "${keyPath}"`);
}

function xrayRunTest(configJson: string): void {
  if (!HAS_XRAY_BIN) {
    return;
  }
  const work = mkdtempSync(join(tmpdir(), "exit-xray-routing-"));
  const cert = join(work, "cert.pem");
  const key = join(work, "key.pem");
  const cfgPath = join(work, "config.json");
  writeFileSync(cfgPath, substituteSelfSignedCerts(configJson, cert, key));
  const result = spawnSync(XRAY_BIN, ["run", "-test", "-c", cfgPath], { encoding: "utf8", cwd: work });
  try {
    expect(result.status).toBe(0);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function minimalExitXraySecrets() {
  const secrets = await generateRelayPairSecrets();
  secrets.panelRealityByTag = {
    "relay-selfsteal": {
      privateKeyB64: "a".repeat(43),
      publicKeyB64: "b".repeat(43),
      shortIds: ["abcd"],
    },
    "relay-xhttp-reality": {
      privateKeyB64: "c".repeat(43),
      publicKeyB64: "d".repeat(43),
      shortIds: ["ef01"],
    },
    "relay-tcp-reality": {
      privateKeyB64: "e".repeat(43),
      publicKeyB64: "f".repeat(43),
      shortIds: ["1234"],
    },
  };
  secrets.exitXrayVlessencDecryption = "none";
  secrets.exitXrayVlessencEncryption = "none";
  return secrets;
}

describe("relaySidecarAuth exit routing", () => {
  const exitHopProfile = {
    defaultAction: "direct" as const,
    terminationMode: "exit_only" as const,
    rules: [
      { matchKind: "domain" as const, matchValue: ".exit.test", action: "direct" as const },
      { matchKind: "cidr" as const, matchValue: "192.0.2.0/24", action: "block" as const },
    ],
  };
  const exitRouting = compileEffectiveExitRouting({ entry: null, exit: exitHopProfile }, { ruHubSocksPort: 10881 })!;

  test("exit Xray adds compiled rules without invalid api outbound or dokodemo inbound", async () => {
    const config = withDefaultRelayConfig({
      name: "t",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "exit.test" },
    });
    const secrets = await minimalExitXraySecrets();
    const raw = renderExitXraySidecarConfig({
      config,
      secrets,
      certPath: "/tmp/cert.crt",
      keyPath: "/tmp/key.key",
      tlsName: "exit.test",
      subscribers: [{ token: "a".repeat(32), disabled: false }],
      lockSeed: "seed",
      exitRouting,
      ruSocksPort: 10881,
    });
    const doc = JSON.parse(raw) as {
      api?: { listen?: string; services?: string[] };
      routing: { rules: { outboundTag?: string; domain?: string[] }[] };
      outbounds: { tag: string; protocol: string }[];
      inbounds: { protocol?: string; sniffing?: { routeOnly?: boolean } }[];
    };
    expect(doc.api?.services).toContain("StatsService");
    expect(doc.outbounds.map((o) => o.tag)).toEqual(["direct", "blocked"]);
    expect(doc.outbounds.some((o) => o.protocol === "api")).toBe(false);
    expect(doc.inbounds.some((i) => i.protocol === "dokodemo-door")).toBe(false);
    expect(
      doc.routing.rules.some(
        (r) => Array.isArray(r.domain) && r.domain.includes("domain:exit.test"),
      ),
    ).toBe(true);
    expect(doc.inbounds[0]?.sniffing?.routeOnly).toBe(true);
    xrayRunTest(raw);
  });

  test("exit Xray without exit routing omits routing and passes xray run -test", async () => {
    const config = withDefaultRelayConfig({
      name: "t",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "exit.test" },
    });
    const secrets = await minimalExitXraySecrets();
    const raw = renderExitXraySidecarConfig({
      config,
      secrets,
      certPath: "/tmp/cert.crt",
      keyPath: "/tmp/key.key",
      tlsName: "exit.test",
      subscribers: [{ token: "a".repeat(32), disabled: false }],
      lockSeed: "seed",
    });
    const doc = JSON.parse(raw) as {
      routing?: unknown;
      outbounds: { tag: string }[];
    };
    expect(doc.routing).toBeUndefined();
    expect(doc.outbounds.map((o) => o.tag)).toEqual(["direct", "block"]);
    xrayRunTest(raw);
  });

  test("exit sing-box TUIC injects sniff and domain_suffix routes", () => {
    const json = renderTuicSingboxConfig({
      listenPort: 15831,
      tlsName: "exit.test",
      certPath: "/tmp/cert.crt",
      keyPath: "/tmp/key.key",
      subscribers: [{ token: "b".repeat(32), disabled: false }],
      exitRouting: compileEffectiveExitRouting(
        {
          entry: null,
          exit: {
            defaultAction: "block",
            terminationMode: "exit_only",
            rules: [{ matchKind: "domain", matchValue: ".deny.test", action: "block" }],
          },
        },
        { ruHubSocksPort: 10881 },
      ),
    });
    const doc = JSON.parse(json) as {
      route: { rules: { domain_suffix?: string[]; action?: string }[] };
    };
    expect(doc.route.rules[0]).toEqual({ action: "sniff" });
    expect(
      doc.route.rules.some(
        (r) => Array.isArray(r.domain_suffix) && r.domain_suffix.includes("deny.test"),
      ),
    ).toBe(true);
    expect(
      doc.route.rules.some(
        (r) => Array.isArray(r.domain_suffix) && r.domain_suffix.some((s) => s.startsWith(".")),
      ),
    ).toBe(false);
  });

  test("exit sing-box VLESS Vision injects sniff, domain_suffix, ip_cidr routes and default block", () => {
    const json = renderVlessVisionSingboxConfig({
      listenPort: 9443,
      sni: "yahoo.com",
      privateKeyB64: "a".repeat(43),
      shortIds: ["abcd1234"],
      subscribers: [{ token: "e".repeat(32), disabled: false }],
      exitRouting: compileEffectiveExitRouting(
        {
          entry: null,
          exit: {
            defaultAction: "block",
            terminationMode: "exit_only",
            rules: [
              { matchKind: "domain", matchValue: ".deny.test", action: "block" },
              { matchKind: "cidr", matchValue: "192.0.2.0/24", action: "block" },
              { matchKind: "cidr", matchValue: "198.51.100.0/24", action: "direct" },
            ],
          },
        },
        { ruHubSocksPort: 10881 },
      ),
    });
    const doc = JSON.parse(json) as {
      route: { final: string; rules: Record<string, unknown>[] };
    };
    expect(doc.route.final).toBe("direct");
    expect(
      doc.route.rules.some(
        (r) =>
          Array.isArray(r.ip_cidr) &&
          (r.ip_cidr as string[]).includes("198.51.100.0/24") &&
          r.outbound === "direct",
      ),
    ).toBe(true);
    expect(doc.route.rules[0]).toEqual({ action: "sniff" });
    expect(
      doc.route.rules.some(
        (r) =>
          Array.isArray(r.domain_suffix) &&
          (r.domain_suffix as string[]).includes("deny.test") &&
          r.action === "reject",
      ),
    ).toBe(true);
    expect(
      doc.route.rules.some(
        (r) =>
          Array.isArray(r.ip_cidr) &&
          (r.ip_cidr as string[]).includes("192.0.2.0/24") &&
          r.action === "reject",
      ),
    ).toBe(true);
    expect(doc.route.rules.some((r) => r.action === "reject" && !("domain_suffix" in r))).toBe(true);
  });

  test("exit sing-box VLESS Vision without exit routing keeps default route final only", () => {
    const json = renderVlessVisionSingboxConfig({
      listenPort: 9443,
      sni: "yahoo.com",
      privateKeyB64: "a".repeat(43),
      shortIds: ["abcd1234"],
      subscribers: [{ token: "f".repeat(32), disabled: false }],
    });
    const doc = JSON.parse(json) as { route: { final?: string; rules?: unknown[] } };
    expect(doc.route).toEqual({ final: "direct" });
  });

  test("renderExitSidecarAuthFiles applies exit routing to vless-vision config.json", async () => {
    const config = withDefaultRelayConfig({
      name: "t",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "exit.test" },
    });
    const secrets = await generateRelayPairSecrets();
    const exitRoutingProfile = {
      defaultAction: "block" as const,
      terminationMode: "exit_only" as const,
      rules: [{ matchKind: "domain" as const, matchValue: ".deny.test", action: "block" as const }],
    };
    const files = renderExitSidecarAuthFiles({
      config,
      secrets,
      subscribers: [{ token: "g".repeat(32), disabled: false }],
      exitRouting: exitRoutingProfile,
    });
    const visionCfg = files["/opt/vpn-manager/test-vless-vision/config.json"];
    expect(visionCfg).toBeDefined();
    const doc = JSON.parse(visionCfg!) as {
      route: { rules: { domain_suffix?: string[]; action?: string }[] };
    };
    expect(doc.route.rules[0]).toEqual({ action: "sniff" });
    expect(
      doc.route.rules.some(
        (r) => Array.isArray(r.domain_suffix) && r.domain_suffix.includes("deny.test") && r.action === "reject",
      ),
    ).toBe(true);
  });

  const ruExitDefaultOnly: EffectiveExitRouting = { rules: [], defaultAction: "ru_exit" };

  test("defaultAction ru_exit with zero rules enables Hy2 ruexit(all)", () => {
    const yaml = renderHy2ServerYaml({
      listenPort: 443,
      obfsPassword: "obfs",
      subscribers: [{ token: "h".repeat(32), disabled: false }],
      ruSocksPort: 10881,
      exitRouting: ruExitDefaultOnly,
    });
    expect(yaml).toContain("ruexit(all)");
  });

  test("defaultAction ru_exit with zero rules enables Xray ru-exit catch-all", async () => {
    const config = withDefaultRelayConfig({
      name: "t",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "exit.test" },
    });
    const secrets = await minimalExitXraySecrets();
    const raw = renderExitXraySidecarConfig({
      config,
      secrets,
      certPath: "/tmp/cert.crt",
      keyPath: "/tmp/key.key",
      tlsName: "exit.test",
      subscribers: [{ token: "i".repeat(32), disabled: false }],
      lockSeed: "seed",
      exitRouting: ruExitDefaultOnly,
      ruSocksPort: 10881,
    });
    const doc = JSON.parse(raw) as {
      routing: { rules: { network?: string; outboundTag?: string }[] };
      outbounds: { tag: string }[];
    };
    expect(doc.outbounds.map((o) => o.tag)).toContain("ru-exit");
    expect(
      doc.routing.rules.some((r) => r.network === "tcp,udp" && r.outboundTag === "ru-exit"),
    ).toBe(true);
  });

  test("defaultAction ru_exit with zero rules sets sing-box TUIC final to ru-exit", () => {
    const json = renderTuicSingboxConfig({
      listenPort: 15831,
      tlsName: "exit.test",
      certPath: "/tmp/cert.crt",
      keyPath: "/tmp/key.key",
      subscribers: [{ token: "j".repeat(32), disabled: false }],
      exitRouting: ruExitDefaultOnly,
      ruSocksPort: 10881,
    });
    const doc = JSON.parse(json) as {
      route: { final: string };
      outbounds: { tag: string }[];
    };
    expect(doc.route.final).toBe("ru-exit");
    expect(doc.outbounds.some((o) => o.tag === "ru-exit")).toBe(true);
  });

  test("defaultAction ru_exit with zero rules sets VLESS Vision sing-box final to ru-exit", () => {
    const json = renderVlessVisionSingboxConfig({
      listenPort: 9443,
      sni: "yahoo.com",
      privateKeyB64: "a".repeat(43),
      shortIds: ["abcd1234"],
      subscribers: [{ token: "k".repeat(32), disabled: false }],
      exitRouting: ruExitDefaultOnly,
      ruSocksPort: 10881,
    });
    const doc = JSON.parse(json) as {
      route: { final: string };
      outbounds: { tag: string }[];
    };
    expect(doc.route.final).toBe("ru-exit");
    expect(doc.outbounds.some((o) => o.tag === "ru-exit")).toBe(true);
  });

  test("entry-hop direct compiles to ruexit acl on hysteria2", () => {
    const yaml = renderHy2ServerYaml({
      listenPort: 443,
      obfsPassword: "obfs",
      subscribers: [{ token: "d".repeat(32), disabled: false }],
      ruSocksPort: 10881,
      exitRouting: compileEffectiveExitRouting(
        {
          entry: {
            defaultAction: "use_chain",
            terminationMode: "exit_only",
            rules: [{ matchKind: "domain", matchValue: ".ru.direct", action: "direct" }],
          },
          exit: { defaultAction: "use_chain", terminationMode: "exit_only", rules: [] },
        },
        { ruHubSocksPort: 10881 },
      ),
    });
    expect(yaml).toContain("ruexit(suffix:ru.direct)");
  });

  test("exit Hysteria2 prepends acl.inline routing lines", () => {
    const yaml = renderHy2ServerYaml({
      listenPort: 443,
      obfsPassword: "obfs",
      subscribers: [{ token: "c".repeat(32), disabled: false }],
      ruSocksPort: 10881,
      exitRouting,
    });
    expect(yaml).toContain("direct(suffix:exit.test)");
    expect(yaml).not.toContain("direct(suffix:.exit.test)");
    expect(yaml).toContain("reject(192.0.2.0/24)");
    expect(yaml.indexOf("direct(suffix:exit.test)")).toBeLessThan(yaml.indexOf("ruexit(suffix:ru)"));
  });

  test("entry sing-box configs omit route.domain_strategy so sing-box 1.11 can load them", () => {
    const entryRouting = compileEffectiveEntryRouting({
      entry: {
        terminationMode: "early_terminate",
        defaultAction: "use_chain",
        rules: [{ matchKind: "domain", matchValue: ".direct.test", action: "direct" }],
      },
      exit: null,
    });
    const tuic = JSON.parse(
      renderTuicSingboxConfig({
        listenPort: 15831,
        tlsName: "entry.test",
        certPath: "/tmp/cert.crt",
        keyPath: "/tmp/key.key",
        subscribers: [{ token: "e".repeat(32), disabled: false }],
        entryRouting,
        chainSocksPort: 11080,
      }),
    ) as { route: { domain_strategy?: string } };
    const vision = JSON.parse(
      renderVlessVisionSingboxConfig({
        listenPort: 9443,
        sni: "yahoo.com",
        privateKeyB64: "a".repeat(43),
        shortIds: ["abcd1234"],
        subscribers: [{ token: "f".repeat(32), disabled: false }],
        entryRouting,
        chainSocksPort: 11080,
      }),
    ) as { route: { domain_strategy?: string } };
    expect(tuic.route.domain_strategy).toBeUndefined();
    expect(vision.route.domain_strategy).toBeUndefined();
  });
});