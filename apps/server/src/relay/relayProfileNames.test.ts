import { describe, expect, test } from "bun:test";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { buildRelaySubscriberArtifacts } from "./relayExitSubscriptionBuild";
import { enrichRelaySubscriberArtifacts } from "./relaySubscriberRealityEnrich";
import { clashConfigLooksLegacy, relayProfileName, shareLinksLackNames } from "./relayProfileNames";

const config = withDefaultRelayConfig({
  name: "t",
  entryAddresses: { ipv4: "203.0.113.1" },
  exitAddresses: { ipv4: "203.0.113.2", tlsName: "exit.test" },
  profileNamePrefix: "De-frankfurt",
});
const token = "0123456789abcdef0123456789abcdef";

function decodeLinks(b64: string): string[] {
  return Buffer.from(b64, "base64").toString("utf8").split("\n").filter(Boolean);
}
function fragment(link: string): string {
  return decodeURIComponent(link.slice(link.indexOf("#") + 1));
}
type ClashProxy = Record<string, unknown> & { name: string; type: string; port: number };
type ClashDoc = { proxies: ClashProxy[]; "proxy-groups": { name: string; proxies: string[] }[] };

describe("relay profile names", () => {
  test("prefix + protocol label, falls back to display name", () => {
    expect(relayProfileName(config, "alice", "hysteria2")).toBe("De-frankfurt Hysteria2");
    expect(relayProfileName({ profileNamePrefix: "" }, "alice", "tuic")).toBe("alice TUIC");
  });

  test("every share link has a distinct readable #fragment", async () => {
    const secrets = await generateRelayPairSecrets();
    const art = buildRelaySubscriberArtifacts(config, secrets, { displayName: "alice", token });
    const links = decodeLinks(art.linksB64Lines);
    expect(links.map(fragment)).toEqual([
      "De-frankfurt Hysteria2 Backup",
      "De-frankfurt VLESS XHTTP H3",
      "De-frankfurt Hysteria2",
      "De-frankfurt TUIC",
      "De-frankfurt VLESS Vision",
    ]);
    expect(links.every((l) => l.includes("#De-frankfurt%20"))).toBe(true);
    expect(shareLinksLackNames(links.join("\n"))).toBe(false);
  });

  test("clash proxies carry real protocol, port and params; all in auto group", async () => {
    const secrets = await generateRelayPairSecrets();
    const art = buildRelaySubscriberArtifacts(config, secrets, { displayName: "alice", token });
    const clash = art.clash as unknown as ClashDoc;
    expect(clash.proxies.map((p) => [p.type, p.port, p.name])).toEqual([
      ["hysteria2", 16443, "De-frankfurt Hysteria2 Backup"],
      ["hysteria2", 25443, "De-frankfurt Hysteria2"],
      ["tuic", 15831, "De-frankfurt TUIC"],
      ["vless", 9443, "De-frankfurt VLESS Vision"],
    ]);
    const [, hy2, tuic, vless] = clash.proxies;
    expect(hy2!.obfs).toBe("salamander");
    expect(hy2!["obfs-password"]).toBe(secrets.hy2ObfsPassword);
    expect(tuic!.sni).toBe("exit.test");
    expect(typeof tuic!.uuid).toBe("string");
    expect(vless!.flow).toBe("xtls-rprx-vision");
    expect(clash["proxy-groups"][0]!.name).toBe("select");
    expect(clash["proxy-groups"][0]!.proxies).toEqual(["auto", ...clash.proxies.map((p) => p.name)]);
    expect(clash["proxy-groups"][1]!.name).toBe("auto");
    expect(clash["proxy-groups"][1]!.proxies).toEqual(clash.proxies.map((p) => p.name));
    expect(clashConfigLooksLegacy(JSON.stringify(clash))).toBe(false);
    expect(art.bundle["clash.yaml"]).toContain("De-frankfurt TUIC");
  });

  test("enriched (reality) artifacts keep names and reality opts in clash", async () => {
    const secrets = await generateRelayPairSecrets();
    secrets.panelRealityByTag = {
      "relay-vision": { publicKeyB64: "PUBKEY", privateKeyB64: "PRIV", shortIds: ["ab12"] },
    } as typeof secrets.panelRealityByTag;
    const input = { displayName: "alice", token };
    const art = enrichRelaySubscriberArtifacts(config, secrets, input, buildRelaySubscriberArtifacts(config, secrets, input));
    expect(decodeLinks(art.linksB64Lines).map(fragment)).toEqual([
      "De-frankfurt Hysteria2 Backup",
      "De-frankfurt VLESS XHTTP H3",
      "De-frankfurt Hysteria2",
      "De-frankfurt TUIC",
      "De-frankfurt VLESS Vision",
    ]);
    const clash = art.clash as unknown as ClashDoc;
    const vless = clash.proxies.find((p) => p.type === "vless")!;
    expect(vless["reality-opts"]).toEqual({ "public-key": "PUBKEY", "short-id": "ab12" });
    expect(clash["proxy-groups"][1]!.proxies.length).toBe(4);
  });

  test("detects legacy stored artifacts", () => {
    expect(shareLinksLackNames("hysteria2://x@h:1/?a=b\nvless://y@h:2?x=y#n")).toBe(true);
    const legacy = {
      proxies: [1, 2, 3].map((i) => ({ name: "u-" + i, type: "hysteria2", port: 25443 })),
      "proxy-groups": [{ name: "auto", proxies: ["u-1"] }],
    };
    expect(clashConfigLooksLegacy(JSON.stringify(legacy))).toBe(true);
    expect(clashConfigLooksLegacy(null)).toBe(false);
  });
});
