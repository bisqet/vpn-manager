import { describe, expect, test } from "bun:test";
import { encryptVpnPassword } from "../../crypto/vpnSecret";
import { openTestDatabase, testMasterKey } from "../../db/testDatabase";
import { withDefaultRelayConfig } from "../defaults";
import { ensureVisionRealityMaterial, generateRelayPairSecrets } from "../keys";
import { buildRelayRenderContext } from "../relayRenderContext";
import { enrichRelaySubscriberArtifacts } from "../relaySubscriberRealityEnrich";
import { buildRelaySubscriberArtifacts } from "../relayExitSubscriptionBuild";
import { relayPairConfigSchema } from "../types";
import { buildRelayPanelInboundBody } from "../relayPanelInboundBuild";
import {
  buildStreamFrontRoutesFromHost,
  renderStreamFrontConf,
} from "./renderStreamFront";
import { upsertPairSniAllocation } from "./hostSni443Db";
import {
  resolveSni443PurposeSnis,
  sni443PurposeForPanelInboundKind,
  streamUpstreamNameForPurpose,
} from "./sni443PurposeSnis";

function decodeLinks(b64: string): string[] {
  return Buffer.from(b64, "base64").toString("utf8").trim().split("\n").filter(Boolean);
}

function vlessQueryParam(link: string, key: string): string | null {
  const q = link.split("?")[1]?.split("#")[0];
  if (!q) return null;
  return new URLSearchParams(q).get(key);
}

describe("sni443 :443 subscriber SNIs", () => {
  test("match stream map per purpose when allocations live in DB only", async () => {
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
    const config = relayPairConfigSchema.parse({
      ...base,
      sni443: { enabled: true },
      allocatedPorts: {
        backboneLinkKey: `bb-${pairId}`,
        shareBackbone: false,
        entry: {
          vision: portRef("vision", 9443),
          yahoo: portRef("yahoo", 51_468),
          xreality: portRef("xreality", 2053),
          selfsteal: portRef("selfsteal", 8443),
        },
        exit: {},
      },
    });
    db.query("UPDATE relay_pairs SET config_json = ? WHERE id = ?").run(JSON.stringify(config), pairId);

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

    db.query("UPDATE relay_pairs SET apply_status = 'applied' WHERE id = ?").run(pairId);

    const ctx = buildRelayRenderContext({
      pairId,
      entryProfileId,
      exitProfileId,
      config,
    });
    const purposeSnis = resolveSni443PurposeSnis(config, { ctx, db, pairId });
    expect(purposeSnis).toEqual(snis);

    const routes = buildStreamFrontRoutesFromHost(
      [
        {
          pairId,
          config,
          allocations: {},
          includeInFront: true,
          ctx,
        },
      ],
      db,
    );
    const byUpstream = new Map(routes.map((r) => [r.upstreamName, r.sni]));
    for (const purpose of ["vision", "yahoo", "xreality", "selfsteal"] as const) {
      expect(byUpstream.get(streamUpstreamNameForPurpose(pairId, purpose))).toBe(snis[purpose]);
    }

    const streamConf = renderStreamFrontConf({ websiteSnis: ["site.example.test"], routes });
    for (const purpose of ["vision", "yahoo", "xreality", "selfsteal"] as const) {
      expect(streamConf).toContain(`${snis[purpose]}                 p${pairId}_${purpose}`);
    }

    let secrets = await generateRelayPairSecrets();
    secrets = await ensureVisionRealityMaterial(secrets);
    const input = { displayName: "user", token: "11111111-2222-4333-8444-555555555555" };
    const built = buildRelaySubscriberArtifacts(config, secrets, input);
    const enriched = enrichRelaySubscriberArtifacts(config, secrets, input, built, {
      db,
      pairId,
    });
    const links443 = decodeLinks(enriched.linksB64Lines).filter((l) => l.includes(":443?"));
    const sniOn443 = (sni: string) =>
      links443.find((l) => vlessQueryParam(l, "sni") === sni);
    expect(sniOn443(snis.vision)).toBeDefined();
    expect(sniOn443(snis.yahoo)).toBeDefined();
    expect(sniOn443(snis.xreality)).toBeDefined();
    expect(sniOn443(snis.selfsteal)).toBeDefined();

    for (const kind of [
      "vision-reality-tcp",
      "yahoo-reality-tcp",
      "xreality-reality-tcp",
      "selfsteal-reality-tcp",
    ] as const) {
      const purpose = sni443PurposeForPanelInboundKind(kind)!;
      const body = buildRelayPanelInboundBody({
        tag: "relay-test",
        port: 1,
        remark: "t",
        kind,
        tlsName: config.exitAddresses.tlsName!,
        material:
          (kind === "yahoo-reality-tcp"
            ? secrets.panelRealityByTag?.["relay-tcp-reality"]
            : kind === "xreality-reality-tcp"
              ? secrets.panelRealityByTag?.["relay-xhttp-reality"]
              : kind === "selfsteal-reality-tcp"
                ? secrets.panelRealityByTag?.["relay-selfsteal"]
                : secrets.panelRealityByTag?.["relay-vision"])!,
        clients: [],
        realitySniHost: purposeSnis[purpose],
      });
      const stream = JSON.parse(String(body.streamSettings)) as {
        realitySettings?: { serverNames?: string[]; dest?: string };
      };
      expect(stream.realitySettings?.serverNames).toEqual([purposeSnis[purpose]]);
    }
    } finally {
      if (prevE2eXray !== undefined) process.env.RELAY_E2E_LOCAL_XRAY = prevE2eXray;
    }
  });
});