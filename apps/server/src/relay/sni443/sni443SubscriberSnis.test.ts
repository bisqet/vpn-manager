import { describe, expect, test } from "bun:test";
import { encryptVpnPassword } from "../../crypto/vpnSecret";
import { openTestDatabase, testMasterKey } from "../../db/testDatabase";
import { withDefaultRelayConfig } from "../defaults";
import { ensureVisionRealityMaterial, generateRelayPairSecrets } from "../keys";
import { buildRelayRenderContext } from "../relayRenderContext";
import { enrichRelaySubscriberArtifacts } from "../relaySubscriberRealityEnrich";
import { buildRelaySubscriberArtifacts } from "../relayExitSubscriptionBuild";
import { relayPairConfigSchema } from "../types";
import { buildRelayPanelInboundBody, panelInboundLegacyRealityHosts } from "../relayPanelInboundBuild";
import {
  buildStreamFrontRoutesFromHost,
  renderStreamFrontConf,
} from "./renderStreamFront";
import { upsertPairSniAllocation } from "./hostSni443Db";
import {
  resolveSni443PurposeSnis,
  sni443PurposeForPanelInboundKind,
  sni443PurposeForSubscriberProfile,
  streamUpstreamNameForPurpose,
  type Sni443SubscriberProfilePurpose,
} from "./sni443PurposeSnis";
import { legacyDirectRealitySni } from "./resolveSni";
import {
  ensureSni443SingboxListenPorts,
  singboxSni443AlternateRenderInput,
  sni443AllocationPurposeKey,
} from "./sni443ListenPorts";
import { syncConfigAllocatedFromDb } from "./sniAllocator";
import { renderVlessVisionSingboxConfig } from "../relaySidecarAuth";
import { PROFILE_LABELS, type RelayProfileKind } from "../relayProfileNames";
import type { Sni443TcpProtocol } from "./constants";
import {
  assertRealityParamsMatch,
  realityClientParamsFromSingboxInbound,
  realityClientParamsFromVlessLink,
  realityClientParamsFromXrayOutbound,
} from "./subscriptionInboundParity";

function decodeLinks(b64: string): string[] {
  return Buffer.from(b64, "base64").toString("utf8").trim().split("\n").filter(Boolean);
}

function vlessQueryParam(link: string, key: string): string | null {
  const q = link.split("?")[1]?.split("#")[0];
  if (!q) return null;
  return new URLSearchParams(q).get(key);
}

function linkDisplayName(link: string): string {
  const hash = link.split("#")[1];
  return hash ? decodeURIComponent(hash) : "";
}

function vlessPort(link: string): number {
  const m = /^vless:\/\/[^@]+@[^:]+:(\d+)\?/.exec(link);
  return m ? Number(m[1]) : 0;
}

const PROFILE_TO_SNI443: Partial<Record<RelayProfileKind, Sni443SubscriberProfilePurpose>> = {
  vision: "vision",
  tcpReality: "tcpReality",
  xhttpReality: "xhttpReality",
  xhttpSelfsteal: "xhttpSelfsteal",
  xhttp: "vision",
};

function profileKindFromLinkName(name: string): RelayProfileKind | null {
  const trimmed = name.replace(/ 443$/, "").trim();
  for (const [kind, label] of Object.entries(PROFILE_LABELS) as [RelayProfileKind, string][]) {
    if (trimmed.endsWith(label)) return kind;
  }
  return null;
}

describe("sni443 :443 subscriber SNIs", () => {
  test("yahoo-reality-tcp panel default is yahoo.com when sni443 off", () => {
    const hosts = panelInboundLegacyRealityHosts("yahoo-reality-tcp", "exit.sslip.test");
    expect(hosts.sniHost).toBe("yahoo.com");
    expect(hosts.destHost).toBe("yahoo.com");
  });

  test("match stream map per purpose; high-port links use legacy SNIs; sing-box alternate inbound for :443", async () => {
    const prevE2eXray = process.env.RELAY_E2E_LOCAL_XRAY;
    delete process.env.RELAY_E2E_LOCAL_XRAY;
    try {
      const db = openTestDatabase();
      const masterKey = testMasterKey();
      const sshEnc = await encryptVpnPassword(masterKey, "pw");
      const entryProfileId = db
        .query<{ id: number }, [Uint8Array, Uint8Array]>(
          `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('entry', '203.0.113.5', 22, 'root', ?, ?) RETURNING id`,
        )
        .get(sshEnc.ciphertext, sshEnc.nonce)!.id;
      const exitProfileId = db
        .query<{ id: number }, [Uint8Array, Uint8Array]>(
          `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('exit', '203.0.113.6', 22, 'root', ?, ?) RETURNING id`,
        )
        .get(sshEnc.ciphertext, sshEnc.nonce)!.id;

      const pairId = 42;
      db.query(
        `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, apply_status, secrets_ciphertext, secrets_nonce)
       VALUES (?, 'p', ?, ?, '{}', 'draft', x'00', x'00')`,
      ).run(pairId, entryProfileId, exitProfileId);

      const portRef = (purpose: string, port: number) => ({
        port,
        protocol: "tcp" as const,
        bindScope: "public" as const,
        purpose,
      });
      const base = withDefaultRelayConfig({
        name: "lab",
        entryAddresses: { ipv4: "203.0.113.10" },
        exitAddresses: { ipv4: "203.0.113.20", tlsName: "exit.sslip.test" },
      });
      const configOn = relayPairConfigSchema.parse({
        ...base,
        sni443: {
          enabled: true,
          allocated: {
            vision: "stale-should-not-win.test",
          },
        },
        allocatedPorts: {
          backboneLinkKey: `bb-${pairId}`,
          shareBackbone: false,
          entry: {
            vision: portRef("vision", 9443),
            yahoo: portRef("yahoo", 51_468),
            xreality: portRef("xreality", 2053),
            selfsteal: portRef("selfsteal", 8443),
          },
          exit: {
            vision: portRef("vision", 9443),
            yahoo: portRef("yahoo", 51468),
          },
        },
      });
      db.query("UPDATE relay_pairs SET config_json = ? WHERE id = ?").run(JSON.stringify(configOn), pairId);

      const snis = {
        vision: "www.samsung.com",
        yahoo: "yahoo.com",
        xreality: "de.mirror.debcached.net",
        selfsteal: "203-0-113-20.sslip.io",
      } as const;
      for (const purpose of ["vision", "yahoo", "xreality", "selfsteal"] as const) {
        upsertPairSniAllocation(db, {
          entryProfileId,
          pairId,
          purpose,
          sni: snis[purpose],
        });
      }

      let configOnWithPorts = syncConfigAllocatedFromDb(db, pairId, configOn);
      configOnWithPorts = ensureSni443SingboxListenPorts(db, {
        pairId,
        entryProfileId,
        exitProfileId,
        config: configOnWithPorts,
        allocatedSnis: snis,
      });
      db.query("UPDATE relay_pairs SET config_json = ? WHERE id = ?").run(
        JSON.stringify(configOnWithPorts),
        pairId,
      );

      const configOff = relayPairConfigSchema.parse({
        ...configOn,
        sni443: { enabled: false },
      });

      let secrets = await generateRelayPairSecrets();
      secrets = await ensureVisionRealityMaterial(secrets);
      const input = { displayName: "user", token: "11111111-2222-4333-8444-555555555555" };

      const enrichedOff = enrichRelaySubscriberArtifacts(
        configOff,
        secrets,
        input,
        buildRelaySubscriberArtifacts(configOff, secrets, input),
      );
      const enrichedOn = enrichRelaySubscriberArtifacts(
        configOnWithPorts,
        secrets,
        input,
        buildRelaySubscriberArtifacts(configOnWithPorts, secrets, input),
        { db, pairId },
      );

      const linksOff = decodeLinks(enrichedOff.linksB64Lines).filter((l) => l.startsWith("vless://"));
      const linksOnHigh = decodeLinks(enrichedOn.linksB64Lines).filter(
        (l) => l.startsWith("vless://") && vlessPort(l) !== 443,
      );
      expect(linksOnHigh).toEqual(linksOff);

      for (const link of linksOnHigh) {
        const kind = profileKindFromLinkName(linkDisplayName(link));
        const profile = kind ? PROFILE_TO_SNI443[kind] : undefined;
        if (!profile || profile === "xhttpSelfsteal") continue;
        const purpose = sni443PurposeForSubscriberProfile(profile);
        const legacy = legacyDirectRealitySni(configOn, purpose);
        expect(vlessQueryParam(link, "sni")).toBe(legacy);
      }

      const ctx = buildRelayRenderContext({
        pairId,
        entryProfileId,
        exitProfileId,
        config: configOnWithPorts,
      });
      const purposeSnis = resolveSni443PurposeSnis(configOnWithPorts, { ctx, db, pairId });
      expect(purposeSnis.vision).toBe(snis.vision);

      const routes = buildStreamFrontRoutesFromHost(
        [{ pairId, config: configOnWithPorts, allocations: {}, includeInFront: true, ctx }],
        db,
      );
      const visionAltEntry = ctx.allocatedPorts.entry[sni443AllocationPurposeKey("vision")]!.port;
      expect(routes.find((r) => r.purpose === "vision")?.entryPort).toBe(visionAltEntry);
      expect(visionAltEntry).not.toBe(configOnWithPorts.allocatedPorts!.entry.vision!.port);

      const visionJson = renderVlessVisionSingboxConfig({
        listenPort: configOnWithPorts.allocatedPorts!.exit.vision!.port,
        serverName: legacyDirectRealitySni(configOnWithPorts, "vision"),
        privateKeyB64: secrets.panelRealityByTag!["relay-vision"]!.privateKeyB64,
        shortIds: secrets.panelRealityByTag!["relay-vision"]!.shortIds,
        subscribers: [{ token: input.token, disabled: false }],
        lockSeed: secrets.subscriptionSyncKey,
        sni443Alternate: singboxSni443AlternateRenderInput(configOnWithPorts, ctx),
        tcpReality: {
          listenPort: configOnWithPorts.allocatedPorts!.exit.yahoo!.port,
          serverName: legacyDirectRealitySni(configOnWithPorts, "yahoo"),
          privateKeyB64: secrets.panelRealityByTag!["relay-tcp-reality"]!.privateKeyB64,
          shortIds: secrets.panelRealityByTag!["relay-tcp-reality"]!.shortIds,
        },
      });
      const visionDoc = JSON.parse(visionJson) as {
        inbounds: { tag?: string; tls?: { server_name?: unknown } }[];
      };
      expect(
        visionDoc.inbounds.find((i) => i.tag === "vless-vision-in")?.tls?.server_name,
      ).toBe(legacyDirectRealitySni(configOnWithPorts, "vision"));
      expect(
        visionDoc.inbounds.find((i) => i.tag === "vless-vision-sni443-in")?.tls?.server_name,
      ).toBe(snis.vision);
      const visionAltIb = visionDoc.inbounds.find((i) => i.tag === "vless-vision-sni443-in") as
        | {
            tls?: {
              server_name?: string;
              reality?: { handshake?: { server?: string; server_port?: number } };
            };
          }
        | undefined;
      expect(visionAltIb?.tls?.server_name).toBe(snis.vision);
      expect(visionAltIb?.tls?.reality?.handshake?.server).toBe(snis.vision);
      expect(visionAltIb?.tls?.reality?.handshake?.server_port).toBe(443);
      const byUpstream = new Map(routes.map((r) => [r.upstreamName, r.sni]));
      for (const purpose of ["vision", "yahoo", "xreality", "selfsteal"] as const) {
        expect(byUpstream.get(streamUpstreamNameForPurpose(pairId, purpose))).toBe(snis[purpose]);
      }

      const links443 = decodeLinks(enrichedOn.linksB64Lines).filter((l) => vlessPort(l) === 443);
      expect(links443.length).toBeGreaterThan(0);
      const xrayOutbounds = (enrichedOn.xray as { outbounds?: Record<string, unknown>[] }).outbounds ?? [];
      const visionMaterial = secrets.panelRealityByTag!["relay-vision"]!;
      const tcpMaterial = secrets.panelRealityByTag!["relay-tcp-reality"]!;

      for (const link of links443) {
        const kind = profileKindFromLinkName(linkDisplayName(link));
        const profile = kind ? PROFILE_TO_SNI443[kind] : undefined;
        expect(profile).toBeDefined();
        const purpose = sni443PurposeForSubscriberProfile(profile!);
        const expectedSni = purposeSnis[purpose];
        expect(vlessQueryParam(link, "sni")).toBe(expectedSni);
        expect(byUpstream.get(streamUpstreamNameForPurpose(pairId, purpose))).toBe(expectedSni);
      }

      const visionInbound = visionDoc.inbounds.find((i) => i.tag === "vless-vision-sni443-in");
      expect(visionInbound).toBeDefined();
      const visionInboundParams = realityClientParamsFromSingboxInbound(
        visionInbound as Record<string, unknown>,
        visionMaterial.publicKeyB64,
        { flow: "xtls-rprx-vision" },
      );
      const vision443Link = links443.find((l) => linkDisplayName(l).includes(PROFILE_LABELS.vision));
      expect(vision443Link).toBeDefined();
      assertRealityParamsMatch(
        "vision :443 share link",
        realityClientParamsFromVlessLink(vision443Link!),
        { ...visionInboundParams, port: 443 },
        { expectFlow: true },
      );
      const vision443Ob = xrayOutbounds.find((o) => o.tag === "vision-443");
      expect(vision443Ob).toBeDefined();
      assertRealityParamsMatch(
        "vision-443 xray outbound",
        realityClientParamsFromXrayOutbound(vision443Ob!),
        { ...visionInboundParams, port: 443 },
        { expectFlow: true },
      );

      const tcpInbound = visionDoc.inbounds.find((i) => i.tag === "tcp-reality-sni443-in");
      expect(tcpInbound).toBeDefined();
      const tcpInboundParams = realityClientParamsFromSingboxInbound(
        tcpInbound as Record<string, unknown>,
        tcpMaterial.publicKeyB64,
      );
      const tcp443Link = links443.find((l) => linkDisplayName(l).includes(PROFILE_LABELS.tcpReality));
      expect(tcp443Link).toBeDefined();
      assertRealityParamsMatch(
        "tcp-reality :443 share link",
        realityClientParamsFromVlessLink(tcp443Link!),
        { ...tcpInboundParams, port: 443 },
      );
      const tcp443Ob = xrayOutbounds.find((o) => o.tag === "tcp-reality-443");
      expect(tcp443Ob).toBeDefined();
      assertRealityParamsMatch(
        "tcp-reality-443 xray outbound",
        realityClientParamsFromXrayOutbound(tcp443Ob!),
        { ...tcpInboundParams, port: 443 },
      );

      // Swapped detection: vision :443 must not use yahoo's stream-map SNI.
      const vision443 = links443.find(
        (l) =>
          linkDisplayName(l).includes(PROFILE_LABELS.vision) &&
          vlessQueryParam(l, "sni") === snis.vision,
      );
      const tcp443 = links443.find(
        (l) =>
          linkDisplayName(l).includes(PROFILE_LABELS.tcpReality) &&
          vlessQueryParam(l, "sni") === snis.yahoo,
      );
      expect(vision443).toBeDefined();
      expect(tcp443).toBeDefined();
      expect(vlessQueryParam(vision443!, "sni")).not.toBe(snis.yahoo);

      const streamConf = renderStreamFrontConf({ websiteSnis: ["site.example.test"], routes });
      for (const purpose of ["vision", "yahoo", "xreality", "selfsteal"] as const) {
        expect(streamConf).toContain(`${snis[purpose]}                 p${pairId}_${purpose}`);
      }

      for (const kind of [
        "vision-reality-tcp",
        "yahoo-reality-tcp",
        "xreality-reality-tcp",
        "selfsteal-reality-tcp",
      ] as const) {
        const purpose = sni443PurposeForPanelInboundKind(kind)!;
        const { sniHost: panelLegacySni, destHost: panelLegacyDest } = panelInboundLegacyRealityHosts(
          kind,
          configOnWithPorts.exitAddresses.tlsName!,
        );
        const body = buildRelayPanelInboundBody({
          tag: "relay-test",
          port: 1,
          remark: "t",
          kind,
          tlsName: configOnWithPorts.exitAddresses.tlsName!,
          material:
            (kind === "yahoo-reality-tcp"
              ? secrets.panelRealityByTag?.["relay-tcp-reality"]
              : kind === "xreality-reality-tcp"
                ? secrets.panelRealityByTag?.["relay-xhttp-reality"]
                : kind === "selfsteal-reality-tcp"
                  ? secrets.panelRealityByTag?.["relay-selfsteal"]
                  : secrets.panelRealityByTag?.["relay-vision"])!,
          clients: [],
          realityExtraSni: purposeSnis[purpose],
        });
        const stream = JSON.parse(String(body.streamSettings)) as {
          realitySettings?: { serverNames?: string[]; target?: string };
        };
        expect(stream.realitySettings?.serverNames).toEqual([panelLegacySni]);
        if (kind === "vision-reality-tcp" || kind === "xreality-reality-tcp") {
          expect(stream.realitySettings?.target).toBe(`${panelLegacyDest}:443`);
        }
      }
    } finally {
      if (prevE2eXray !== undefined) process.env.RELAY_E2E_LOCAL_XRAY = prevE2eXray;
    }
  });
});