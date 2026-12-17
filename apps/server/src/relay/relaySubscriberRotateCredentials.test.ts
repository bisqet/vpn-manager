import { describe, expect, test } from "bun:test";
import { encodeSubTxtBody } from "./subscriptionBuild";
import {
  collectRotateCredentialPairs,
  v3PanelEmailForFlowGroup,
} from "./relaySubscriberRotateCredentials";
import {
  substituteCredentialsInJsonValue,
  substituteLinksB64Field,
} from "./relaySubscriberCredentialSubstitute";
import { rotateSubsUsersEntryCredentials } from "./relaySubsUsersLivePatch";
import { refreshRelaySubscriberArtifactsInDb } from "./relaySubscriberSync";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { withDefaultRelayConfig } from "./defaults";

const masterKey = crypto.getRandomValues(new Uint8Array(32));

describe("v3PanelEmailForFlowGroup", () => {
  test("allocates distinct emails per flow group", () => {
    const base = "vpnmgr-sub-aaaa@relay.local";
    expect(v3PanelEmailForFlowGroup(base, "xtls-rprx-vision", 0)).toBe(base);
    expect(v3PanelEmailForFlowGroup(base, "xtls-rprx-vision", 1)).toBe(
      "vpnmgr-sub-aaaa-xtls-rprx-vision@relay.local",
    );
    expect(v3PanelEmailForFlowGroup(base, "", 1)).toBe("vpnmgr-sub-aaaa-g1@relay.local");
  });
});

describe("collectRotateCredentialPairs", () => {
  test("includes panel uuid, tuic, hy2 yaml, and fast.json passwords", () => {
    const prev = "aaaa1111-1111-4111-8111-111111111111";
    const next = "bbbb2222-2222-4222-8222-222222222222";
    const pairs = collectRotateCredentialPairs({
      previousToken: prev,
      newToken: next,
      displayName: "user-alpha",
      secrets: {
        panelImportedClients: [
          {
            email: "sub@relay.local",
            inboundId: 2,
            enable: true,
            uuid: "panel-old-id-1111",
            subscriberToken: prev,
          },
        ],
        hy2EntryUserPasswords: { "user-alpha": "fast-old-pass" },
      },
      config: {
        adoption: {
          sidecarAdoptions: [
            { slot: "hy2", hostConfigPath: "/opt/vpn-manager/test-hy2/config.yaml" },
            { slot: "tuic", hostConfigPath: "/opt/vpn-manager/test-tuic/config.json" },
          ],
        },
      } as import("./types").RelayPairConfig,
      onHostFiles: {
        "/opt/vpn-manager/test-hy2/config.yaml": `auth:\n  type: userpass\n  userpass:\n  user-alpha: "yaml-old-pass"\n`,
        "/etc/vpn-relay/fast.json": JSON.stringify({
          inbounds: [{ tag: "hy2-fast", users: [{ name: "user-alpha", password: "fast-old-pass" }] }],
        }),
        "/opt/vpn-manager/test-tuic/config.json": JSON.stringify({
          inbounds: [
            {
              users: [
                {
                  name: "user-alpha",
                  uuid: "tuic-old-uuid",
                  password: "tuic-old-pass",
                },
              ],
            },
          ],
        }),
      },
    });
    const fromSet = new Set(pairs.map((p) => p.from));
    expect(fromSet.has(prev)).toBe(true);
    expect(fromSet.has("panel-old-id-1111")).toBe(true);
    expect(fromSet.has("yaml-old-pass")).toBe(true);
    expect(fromSet.has("tuic-old-uuid")).toBe(true);
    expect(fromSet.has("tuic-old-pass")).toBe(true);
    for (const p of pairs) expect(p.to).toBe(next);
  });

  test("preRotatePanelClientIds substitutes VLESS uuids after secrets were rewritten", () => {
    const prev = "aaaa1111-1111-4111-8111-111111111111";
    const next = "bbbb2222-2222-4222-8222-222222222222";
    const pairs = collectRotateCredentialPairs({
      previousToken: prev,
      newToken: next,
      displayName: "user-alpha",
      secrets: {
        panelImportedClients: [
          {
            email: "sub@relay.local",
            inboundId: 2,
            enable: true,
            uuid: next,
            subscriberToken: next,
          },
        ],
      },
      preRotatePanelClientIds: ["panel-old-id-1111", "old-uuid-aaaa"],
    });
    const fromSet = new Set(pairs.map((p) => p.from));
    expect(fromSet.has("panel-old-id-1111")).toBe(true);
    expect(fromSet.has("old-uuid-aaaa")).toBe(true);
    expect(fromSet.has(next)).toBe(false);
  });

  test("hy2 yaml username:password value keeps user prefix in subs-users and DB artifacts", async () => {
    const prev = "aaaa1111-1111-4111-8111-111111111111";
    const next = "bbbb2222-2222-4222-8222-222222222222";
    const hy2User = "user-alpha";
    const hy2Pass = "yaml-old-pass";
    const hy2Link = `hysteria2://${hy2User}:${hy2Pass}@203.0.113.20:443/?insecure=1`;
    const config = {
      adoption: {
        sidecarAdoptions: [{ slot: "hy2", hostConfigPath: "/opt/vpn-manager/test-hy2/config.yaml" }],
      },
    } as import("./types").RelayPairConfig;
    const yaml = `auth:\n  type: userpass\n  userpass:\n  ${hy2User}: "${hy2User}:${hy2Pass}"\n`;
    const pairs = collectRotateCredentialPairs({
      previousToken: prev,
      newToken: next,
      displayName: hy2User,
      secrets: { hy2EntryUserPasswords: { [hy2User]: hy2Pass } },
      config,
      onHostFiles: { "/opt/vpn-manager/test-hy2/config.yaml": yaml },
    });
    expect(pairs.some((p) => p.from === `${hy2User}:${hy2Pass}`)).toBe(false);
    expect(pairs.some((p) => p.from === hy2Pass && p.to === next)).toBe(true);

    const subsBefore = `[{
  "name": "Sub",
  "token": "${prev}",
  "links": ["${hy2Link}"],
  "xray": { "hy2": "${hy2User}:${hy2Pass}" },
  "singbox": { "credentials": "${hy2User}:${hy2Pass}" },
  "clash": { "proxies": [{ "password": "${hy2User}:${hy2Pass}" }] }
}]`;
    const subsAfter = rotateSubsUsersEntryCredentials(subsBefore, prev, next, [], pairs);
    expect(subsAfter).not.toBeNull();
    const subsDoc = JSON.parse(subsAfter!) as {
      links: string[];
      xray: { hy2: string };
      singbox: { credentials: string };
      clash: { proxies: { password: string }[] };
    }[];
    const expectedHy2Link = `hysteria2://${hy2User}:${next}@203.0.113.20:443/?insecure=1`;
    expect(subsDoc[0]!.links[0]).toBe(expectedHy2Link);
    expect(subsDoc[0]!.xray.hy2).toBe(`${hy2User}:${next}`);
    expect(subsDoc[0]!.singbox.credentials).toBe(`${hy2User}:${next}`);

    const linksB64Before = encodeSubTxtBody(`${hy2Link}\n`);
    const linksB64After = substituteLinksB64Field(linksB64Before, pairs);
    const decodedLinks = Buffer.from(linksB64After, "base64").toString("utf8");
    expect(decodedLinks.trim()).toBe(`${expectedHy2Link}`);

    const db = new Database(":memory:");
    migrate(db);
    const sshEnc = await encryptVpnPassword(masterKey, "pw");
    for (const label of ["entry", "exit"]) {
      db.query(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
         VALUES (?, ?, 22, 'root', ?, ?, 'working')`,
      ).run(label, `${label}.test`, sshEnc.ciphertext, sshEnc.nonce);
    }
    const relayConfig = withDefaultRelayConfig({
      name: "p",
      entryAddresses: { publicIp: "203.0.113.10", tlsName: "entry.example" },
      exitAddresses: { publicIp: "203.0.113.20", tlsName: "exit.example" },
      adoption: config.adoption,
    });
    db.query(`INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, apply_status)
              VALUES ('p', 1, 2, ?, 'draft')`).run(JSON.stringify(relayConfig));
    db.query(
      `INSERT INTO relay_subscribers (relay_pair_id, display_name, token, links_b64_lines, xray_json, singbox_json, clash_json)
       VALUES (1, ?, ?, ?, ?, ?, ?)`,
    ).run(
      hy2User,
      next,
      linksB64Before,
      JSON.stringify({ hy2: `${hy2User}:${hy2Pass}` }),
      JSON.stringify({ credentials: `${hy2User}:${hy2Pass}` }),
      JSON.stringify({ proxies: [{ password: `${hy2User}:${hy2Pass}` }] }),
    );
    refreshRelaySubscriberArtifactsInDb({
      db,
      relayPairId: 1,
      subId: 1,
      config: relayConfig,
      secrets: { hy2EntryUserPasswords: { [hy2User]: hy2Pass } },
      previousToken: prev,
      rotateCredentialPairs: pairs,
    });
    const dbRow = db
      .query<
        { links_b64_lines: string; xray_json: string; singbox_json: string; clash_json: string },
        [number]
      >(`SELECT links_b64_lines, xray_json, singbox_json, clash_json FROM relay_subscribers WHERE id = ?`)
      .get(1)!;
    const dbDecoded = Buffer.from(dbRow.links_b64_lines, "base64").toString("utf8").trim();
    expect(dbDecoded).toBe(expectedHy2Link);
    expect(JSON.parse(dbRow.xray_json).hy2).toBe(`${hy2User}:${next}`);
    expect(JSON.parse(dbRow.singbox_json).credentials).toBe(`${hy2User}:${next}`);
    expect(JSON.parse(dbRow.clash_json).proxies[0].password).toBe(`${hy2User}:${next}`);

    const subsLinkSet = new Set(subsDoc[0]!.links);
    const dbLinkSet = new Set(dbDecoded.split("\n").filter(Boolean));
    expect(dbLinkSet).toEqual(subsLinkSet);
  });

  test("compound hy2EntryUserPasswords and entryHy2FastInbound keep username in artifacts", async () => {
    const prev = "aaaa1111-1111-4111-8111-111111111111";
    const next = "cccc3333-3333-4333-8333-333333333333";
    const hy2User = "alice";
    const hy2Pass = "oldpass123";
    const compound = `${hy2User}:${hy2Pass}`;
    const hy2Link = `hy2://${compound}@entry.example:443/?insecure=1`;
    const config = {
      adoption: {
        sidecarAdoptions: [{ slot: "hy2", hostConfigPath: "/opt/vpn-manager/test-hy2/config.yaml" }],
      },
    } as import("./types").RelayPairConfig;
    const yaml = `auth:\n  type: userpass\n  userpass:\n  ${hy2User}: "${hy2Pass}"\n`;
    const fastJson = JSON.stringify({
      inbounds: [{ tag: "hy2-fast", users: [{ name: hy2User, password: compound }] }],
    });
    const pairs = collectRotateCredentialPairs({
      previousToken: prev,
      newToken: next,
      displayName: hy2User,
      secrets: {
        hy2EntryUserPasswords: { [hy2User]: compound },
        entryHy2FastInbound: { users: [{ name: hy2User, password: compound }] },
      },
      config,
      onHostFiles: {
        "/opt/vpn-manager/test-hy2/config.yaml": yaml,
        "/etc/vpn-relay/fast.json": fastJson,
      },
    });
    expect(pairs.some((p) => p.from === compound)).toBe(false);
    expect(pairs.some((p) => p.from === hy2Pass && p.to === next)).toBe(true);

    const subsBefore = `[{
  "name": "Sub",
  "token": "${prev}",
  "links": ["${hy2Link}"],
  "xray": { "hy2": "${compound}" },
  "singbox": { "credentials": "${compound}" },
  "clash": { "proxies": [{ "password": "${compound}" }] }
}]`;
    const subsAfter = rotateSubsUsersEntryCredentials(subsBefore, prev, next, [], pairs);
    expect(subsAfter).not.toBeNull();
    const subsDoc = JSON.parse(subsAfter!) as { links: string[] }[];
    const expectedHy2Link = `hy2://${hy2User}:${next}@entry.example:443/?insecure=1`;
    expect(subsDoc[0]!.links[0]).toBe(expectedHy2Link);

    const linksB64Before = encodeSubTxtBody(`${hy2Link}\n`);
    const linksB64After = substituteLinksB64Field(linksB64Before, pairs);
    const decodedLinks = Buffer.from(linksB64After, "base64").toString("utf8").trim();
    expect(decodedLinks).toBe(expectedHy2Link);

    const db = new Database(":memory:");
    migrate(db);
    const sshEnc = await encryptVpnPassword(masterKey, "pw");
    for (const label of ["entry", "exit"]) {
      db.query(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
         VALUES (?, ?, 22, 'root', ?, ?, 'working')`,
      ).run(label, `${label}.test`, sshEnc.ciphertext, sshEnc.nonce);
    }
    const relayConfig = withDefaultRelayConfig({
      name: "p",
      entryAddresses: { publicIp: "203.0.113.10", tlsName: "entry.example" },
      exitAddresses: { publicIp: "203.0.113.20", tlsName: "exit.example" },
      adoption: config.adoption,
    });
    db.query(`INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, apply_status)
              VALUES ('p', 1, 2, ?, 'draft')`).run(JSON.stringify(relayConfig));
    db.query(
      `INSERT INTO relay_subscribers (relay_pair_id, display_name, token, links_b64_lines, xray_json, singbox_json, clash_json)
       VALUES (1, ?, ?, ?, ?, ?, ?)`,
    ).run(
      hy2User,
      next,
      linksB64Before,
      JSON.stringify({ hy2: compound }),
      JSON.stringify({ credentials: compound }),
      JSON.stringify({ proxies: [{ password: compound }] }),
    );
    refreshRelaySubscriberArtifactsInDb({
      db,
      relayPairId: 1,
      subId: 1,
      config: relayConfig,
      secrets: {
        hy2EntryUserPasswords: { [hy2User]: compound },
        entryHy2FastInbound: { users: [{ name: hy2User, password: compound }] },
      },
      previousToken: prev,
      rotateCredentialPairs: pairs,
    });
    const dbRow = db
      .query<
        { links_b64_lines: string; xray_json: string; singbox_json: string; clash_json: string },
        [number]
      >(`SELECT links_b64_lines, xray_json, singbox_json, clash_json FROM relay_subscribers WHERE id = ?`)
      .get(1)!;
    const dbDecoded = Buffer.from(dbRow.links_b64_lines, "base64").toString("utf8").trim();
    expect(dbDecoded).toBe(expectedHy2Link);
    expect(JSON.parse(dbRow.xray_json).hy2).toBe(`${hy2User}:${next}`);
    expect(JSON.parse(dbRow.singbox_json).credentials).toBe(`${hy2User}:${next}`);
    expect(JSON.parse(dbRow.clash_json).proxies[0].password).toBe(`${hy2User}:${next}`);
    expect(new Set(dbDecoded.split("\n").filter(Boolean))).toEqual(new Set(subsDoc[0]!.links));
  });
});

describe("substituteLinksB64Field", () => {
  test("substitutes inside base64-encoded subscription body", () => {
    const b64 = encodeSubTxtBody("vless://aaaa1111-1111-4111-8111-111111111111@203.0.113.20:443");
    const next = substituteLinksB64Field(b64, [
      { from: "aaaa1111-1111-4111-8111-111111111111", to: "bbbb2222-2222-4222-8222-222222222222" },
    ]);
    const decoded = Buffer.from(next, "base64").toString("utf8");
    expect(decoded).toContain("bbbb2222-2222-4222-8222-222222222222");
    expect(decoded).not.toContain("aaaa1111-1111-4111-8111-111111111111");
  });
});