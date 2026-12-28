import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  DEFAULT_TEST_MASTER_KEY,
  prepareProtectedDb,
  seedRelaySubscriber,
  seedVpnUser,
} from "../testHelpers/protectedSeed";
import { renderUnifiedUserSubscription } from "../users/unifiedSubscription";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { ALL_RELAY_PROFILE_KINDS } from "./relayProfileCatalog";
import { buildRelaySubscriberArtifacts } from "./relayExitSubscriptionBuild";
import { enrichRelaySubscriberArtifacts } from "./relaySubscriberRealityEnrich";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import type { RelayProfileKind } from "./relayProfileNames";

const masterKey = DEFAULT_TEST_MASTER_KEY;

async function verifiedEnrichFixture() {
  const config = withDefaultRelayConfig({
    name: "t",
    entryAddresses: { ipv4: "203.0.113.1" },
    exitAddresses: { ipv4: "203.0.113.2", tlsName: "exit.test" },
    profileNamePrefix: "De-frankfurt",
    sidecarTls: {
      verified: true,
      domain: "sub.example.test",
      certPath: "/etc/vpn-relay/certs/sub.example.test/fullchain.pem",
      keyPath: "/etc/vpn-relay/certs/sub.example.test/privkey.pem",
    },
  });
  const secrets = await generateRelayPairSecrets();
  const token = "d".repeat(32);
  const displayName = "alice";
  return { config, secrets, token, displayName };
}

function artifactPayload(art: ReturnType<typeof enrichRelaySubscriberArtifacts>): string {
  return JSON.stringify({
    xray: art.xray,
    singbox: art.singbox,
    clash: art.clash,
    links: art.linksB64Lines,
  });
}

function xrayProxyTags(xray: Record<string, unknown>): string[] {
  const outbounds = (xray.outbounds ?? []) as { tag?: string; protocol?: string }[];
  return outbounds
    .filter((o) => o.protocol !== "freedom" && o.protocol !== "blackhole" && o.tag !== "direct")
    .map((o) => String(o.tag));
}

function enrichWithFilter(
  fixture: Awaited<ReturnType<typeof verifiedEnrichFixture>>,
  kinds: Iterable<RelayProfileKind>,
) {
  const profileKindFilter = new Set(kinds);
  const input = {
    displayName: fixture.displayName,
    token: fixture.token,
    profileKindFilter,
  };
  const built = buildRelaySubscriberArtifacts(fixture.config, fixture.secrets, input);
  return enrichRelaySubscriberArtifacts(fixture.config, fixture.secrets, input, built);
}

describe("enrichRelaySubscriberArtifacts profileKindFilter", () => {
  test("omitting profileKindFilter matches enabling every catalog kind", async () => {
    const fixture = await verifiedEnrichFixture();
    const baseInput = { displayName: fixture.displayName, token: fixture.token };
    const built = buildRelaySubscriberArtifacts(fixture.config, fixture.secrets, baseInput);
    const withoutFilter = enrichRelaySubscriberArtifacts(
      fixture.config,
      fixture.secrets,
      baseInput,
      built,
    );
    const withAll = enrichWithFilter(fixture, ALL_RELAY_PROFILE_KINDS);
    expect(artifactPayload(withoutFilter)).toBe(artifactPayload(withAll));
  });

  const enrichOutboundCases: { kind: RelayProfileKind; xrayTag: string; singboxTag?: string }[] = [
    { kind: "xhttpSelfsteal", xrayTag: "xhttp-selfsteal" },
    { kind: "xhttpReality", xrayTag: "xhttp-reality" },
    { kind: "tcpReality", xrayTag: "tcp-reality", singboxTag: "tcp-reality" },
    { kind: "xhttp", xrayTag: "xhttp" },
    { kind: "vision", xrayTag: "vision", singboxTag: "vision" },
  ];

  for (const { kind, xrayTag, singboxTag } of enrichOutboundCases) {
    test(`disabling ${kind} drops ${xrayTag} from xray balancer and observatory`, async () => {
      const fixture = await verifiedEnrichFixture();
      const kinds = ALL_RELAY_PROFILE_KINDS.filter((k) => k !== kind);
      const art = enrichWithFilter(fixture, kinds);
      expect(xrayProxyTags(art.xray as Record<string, unknown>)).not.toContain(xrayTag);
      const obs = (art.xray as { observatory?: { subjectSelector?: string[] } }).observatory;
      expect(obs?.subjectSelector ?? []).not.toContain(xrayTag);
      const balancerSelector = (
        (art.xray as { routing?: { balancers?: { selector?: string[] }[] } }).routing?.balancers?.[0]
          ?.selector ?? []
      );
      expect(balancerSelector).not.toContain(xrayTag);

      if (singboxTag) {
        const sb = JSON.parse(art.bundle["singbox.json"]!) as {
          outbounds: { tag: string; type?: string; outbounds?: string[] }[];
        };
        expect(sb.outbounds.some((o) => o.tag === singboxTag)).toBe(false);
        for (const grp of sb.outbounds) {
          if (grp.type === "selector" || grp.type === "urltest") {
            expect(grp.outbounds ?? []).not.toContain(singboxTag);
          }
        }
      }
    });
  }

  test('disabling hysteria2b omits backup clash proxy while hy2 remains', async () => {
    const fixture = await verifiedEnrichFixture();
    const kinds = ALL_RELAY_PROFILE_KINDS.filter((k) => k !== "hysteria2b");
    const art = enrichWithFilter(fixture, kinds);
    const clash = art.clash as { proxies: { name: string; port: number }[] };
    expect(clash.proxies.some((p) => p.name.includes("Backup"))).toBe(false);
    expect(clash.proxies.some((p) => p.name.includes("Hysteria2") && !p.name.includes("Backup"))).toBe(true);
  });

  test("tuic-only enrichment does not throw", async () => {
    const fixture = await verifiedEnrichFixture();
    const art = enrichWithFilter(fixture, ["tuic"]);
    expect(xrayProxyTags(art.xray as Record<string, unknown>)).not.toContain("tcp-reality");
    const plain = Buffer.from(art.linksB64Lines, "base64").toString("utf8");
    expect(plain).toContain("tuic://");
    expect(plain).not.toContain("vless://");
  });

  test("cdn-only enrichment does not throw", async () => {
    const fixture = await verifiedEnrichFixture();
    const config = {
      ...fixture.config,
      cdnFallback: {
        enabled: true,
        deliveryDomain: "cdn.example.test",
        xhttpPath: "/assets/v2/feed",
        vlessencEnabled: true,
        uplinkHTTPMethod: "GET",
        uplinkDataPlacement: "header",
        scMaxEachPostBytes: 2048,
        scMinPostsIntervalMs: 30,
        originLocalPort: 20444,
        serviceName: "xray-cdn-test",
        quotaGuardEnabled: false,
        quotaLimitGb: 1000,
        hcDelayEnabled: false,
        healthcheckDelayMs: 500,
        skipXrayService: false,
        skipNginxOrigin: true,
      },
    };
    const secrets = {
      ...fixture.secrets,
      cdnEdgeTokenHex: "0123456789abcdef0123456789abcdef",
      cdnVlessencServerDecryption: "mlkem768x25519plus.native.600s.TESTDEC",
      cdnVlessencClientEncryption: "mlkem768x25519plus.native.0rtt.TESTENC",
    };
    const input = {
      displayName: fixture.displayName,
      token: fixture.token,
      profileKindFilter: new Set<RelayProfileKind>(["cdn"]),
    };
    const built = buildRelaySubscriberArtifacts(config, secrets, input);
    const art = enrichRelaySubscriberArtifacts(config, secrets, input, built);
    const hd = JSON.parse(art.bundle["hiddify.json"]!) as { outbounds: { tag: string }[] };
    expect(hd.outbounds.some((o) => o.tag === "whitelist bypass")).toBe(true);
    const xrayTags = xrayProxyTags(art.xray as Record<string, unknown>);
    expect(xrayTags).not.toContain("tcp-reality");
    expect(xrayTags).not.toContain("xhttp-selfsteal");
    expect(xrayTags.every((t) => t === "cdn" || t === "cdn-hc-delay")).toBe(true);
    const routing = (art.xray as Record<string, unknown>).routing as {
      balancers?: { tag: string; selector?: string[]; fallbackTag?: string }[];
      rules?: Record<string, unknown>[];
    };
    const auto = routing.balancers?.find((b) => b.tag === "auto");
    expect(auto?.selector).toEqual(["cdn"]);
    expect(auto?.fallbackTag).toBe("cdn");
    expect(routing.rules?.some((r) => r.balancerTag === "auto")).toBe(true);
  });

  test("tuic-only filter removes dangling Xray balancer rule", async () => {
    const fixture = await verifiedEnrichFixture();
    const config = withDefaultRelayConfig({
      ...fixture.config,
      name: "tuic-only",
    });
    const input = {
      displayName: fixture.displayName,
      token: fixture.token,
      profileKindFilter: new Set<RelayProfileKind>(["tuic"]),
    };
    const built = buildRelaySubscriberArtifacts(config, fixture.secrets, input);
    const art = enrichRelaySubscriberArtifacts(config, fixture.secrets, input, built);
    const xray = art.xray as Record<string, unknown>;
    const routing = xray.routing as { balancers?: unknown[]; rules?: Record<string, unknown>[] };
    expect(routing.balancers).toBeUndefined();
    expect(routing.rules?.some((r) => "balancerTag" in r)).toBe(false);
  });

  test("unified Xray subscription omits disabled tcpReality", async () => {
    const fixture = await verifiedEnrichFixture();
    const db = new Database(":memory:");
    prepareProtectedDb(db, masterKey);
    db.query(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (1, 'entry', 'entry.test', 22, 'root', x'00', x'00'), (2, 'exit', 'exit.test', 22, 'root', x'00', x'00')`,
    ).run();
    const enc = await encryptRelaySecrets(masterKey, fixture.secrets);
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES (1, 'pair', 1, 2, ?, ?, ?)`,
    ).run(JSON.stringify(fixture.config), enc.ciphertext, enc.nonce);
    const token = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const subId = seedRelaySubscriber(db, { relayPairId: 1, displayName: "User", token });
    seedVpnUser(db, { id: "u1", name: "User", subscriptionToken: token });
    db.query(`INSERT INTO chains (id, name, enabled_relay_profile_kinds) VALUES (1, 'c1', ?)`).run(
      JSON.stringify(ALL_RELAY_PROFILE_KINDS.filter((k) => k !== "tcpReality")),
    );
    db.query(
      `INSERT INTO vpn_user_chains (user_id, chain_id, relay_subscriber_id) VALUES ('u1', 1, ?)`,
    ).run(subId);

    const unified = await renderUnifiedUserSubscription({
      db,
      masterKey,
      token,
      formatParam: "json",
    });
    expect(unified).not.toBeNull();
    const docs = JSON.parse(unified!.body) as { outbounds: { tag: string }[] }[];
    const tags = docs[0]!.outbounds.map((o) => o.tag);
    expect(tags.some((t) => t.endsWith("-tcp-reality"))).toBe(false);
    expect(tags.some((t) => t.includes("tcp-reality"))).toBe(false);
  });
});