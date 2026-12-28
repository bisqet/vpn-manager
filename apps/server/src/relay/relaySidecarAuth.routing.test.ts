import { describe, expect, test } from "bun:test";
import { execSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import {
  renderExitXraySidecarConfig,
  renderHy2ServerYaml,
  renderTuicSingboxConfig,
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
  const exitRouting = {
    defaultAction: "direct" as const,
    rules: [
      { matchKind: "domain" as const, matchValue: ".exit.test", action: "direct" as const },
      { matchKind: "cidr" as const, matchValue: "192.0.2.0/24", action: "block" as const },
    ],
  };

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
      exitRouting: {
        defaultAction: "block",
        rules: [{ matchKind: "domain", matchValue: ".deny.test", action: "block" }],
      },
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
});