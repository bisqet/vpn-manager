import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import {
  applyChainRoutingToClash,
  applyChainRoutingToSingbox,
  applyChainRoutingToXray,
  loadChainRouting,
} from "./chainRoutingCompile";
import { patchClashRuDirect, patchSingboxRuDirect, patchXrayRuDirect as patchRu } from "./routingPatch";

describe("chainRoutingCompile", () => {
  test("loadChainRouting maps entry and exit hops", () => {
    const db = new Database(":memory:");
    migrate(db);
    const vp1 = Number(
      db
        .query(
          `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
           VALUES ('a', 'a.test', 22, 'root', ?, ?)`,
        )
        .run(new Uint8Array([1]), new Uint8Array([2])).lastInsertRowid,
    );
    const vp2 = Number(
      db
        .query(
          `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
           VALUES ('b', 'b.test', 22, 'root', ?, ?)`,
        )
        .run(new Uint8Array([3]), new Uint8Array([4])).lastInsertRowid,
    );
    const chainId = Number(db.query("INSERT INTO chains (name) VALUES ('c')").run().lastInsertRowid);
    const hop0 = Number(
      db.query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 0, ?)").run(chainId, vp1)
        .lastInsertRowid,
    );
    const hop1 = Number(
      db.query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 1, ?)").run(chainId, vp2)
        .lastInsertRowid,
    );
    const entryProfileId = Number(
      db
        .query("INSERT INTO routing_profiles (name, chain_hop_id, default_action) VALUES (?, ?, ?)")
        .run("e", hop0, "use_chain").lastInsertRowid,
    );
    const exitProfileId = Number(
      db
        .query("INSERT INTO routing_profiles (name, chain_hop_id, default_action) VALUES (?, ?, ?)")
        .run("x", hop1, "direct").lastInsertRowid,
    );
    db.query(
      "INSERT INTO rules (routing_profile_id, position, match_kind, match_value, action) VALUES (?, 0, 'domain', '.entry.test', 'use_chain')",
    ).run(entryProfileId);
    db.query(
      "INSERT INTO rules (routing_profile_id, position, match_kind, match_value, action) VALUES (?, 0, 'cidr', '192.0.2.0/24', 'block')",
    ).run(exitProfileId);

    const compiled = loadChainRouting(db, chainId);
    expect(compiled.entry?.defaultAction).toBe("use_chain");
    expect(compiled.entry?.rules[0]?.matchValue).toBe(".entry.test");
    expect(compiled.exit?.defaultAction).toBe("direct");
    expect(compiled.exit?.rules[0]?.action).toBe("block");
  });

  test("applyChainRoutingToXray inserts use_chain before RU-direct and overrides .ru", () => {
    const base = patchRu({
      routing: {
        rules: [{ type: "field", balancerTag: "auto" }],
      },
      outbounds: [{ tag: "hy2", protocol: "hysteria2" }],
      dns: { servers: ["1.1.1.1"] },
    });
    const out = applyChainRoutingToXray(base as Record<string, unknown>, {
      defaultAction: "use_chain",
      rules: [{ matchKind: "domain", matchValue: ".ru", action: "use_chain" }],
    }) as { routing: { rules: Record<string, unknown>[] } };
    const ruIdx = out.routing.rules.findIndex(
      (r) =>
        r.outboundTag === "direct" &&
        Array.isArray(r.domain) &&
        (r.domain as string[]).some((d) => d.includes("domain:ru")),
    );
    const customIdx = out.routing.rules.findIndex(
      (r) => Array.isArray(r.domain) && (r.domain as string[]).includes("domain:ru"),
    );
    expect(customIdx).toBeGreaterThanOrEqual(0);
    expect(customIdx).toBeLessThan(ruIdx);
    expect(out.routing.rules[customIdx]).toMatchObject({ balancerTag: "auto" });
  });

  test("applyChainRoutingToXray defaultAction direct replaces catch-all", () => {
    const base = patchRu({
      routing: { rules: [{ type: "field", balancerTag: "auto" }] },
      outbounds: [{ tag: "p", protocol: "vless" }],
      dns: { servers: ["1.1.1.1"] },
    });
    const out = applyChainRoutingToXray(base as Record<string, unknown>, {
      defaultAction: "direct",
      rules: [],
    }) as { routing: { rules: Record<string, unknown>[] } };
    const last = out.routing.rules[out.routing.rules.length - 1];
    expect(last).toEqual({ type: "field", network: "tcp,udp", outboundTag: "direct" });
  });

  test("applyChainRoutingToSingbox and Clash honor block and custom domain placement", () => {
    const sing = patchSingboxRuDirect({
      dns: {},
      outbounds: [{ tag: "select", type: "selector" }],
      route: { rules: [{ ip_is_private: true }], final: "select" },
    });
    const singOut = applyChainRoutingToSingbox(sing as Record<string, unknown>, {
      defaultAction: "block",
      rules: [{ matchKind: "domain", matchValue: ".blocked.test", action: "block" }],
    }) as { route: { rules: Record<string, unknown>[]; final?: string } };
    const ruIdx = singOut.route.rules.findIndex(
      (r) => Array.isArray(r.rule_set) && (r.rule_set as string[]).includes("ru-domains"),
    );
    const customIdx = singOut.route.rules.findIndex((r) =>
      Array.isArray(r.domain_suffix) ? (r.domain_suffix as string[]).includes("blocked.test") : false,
    );
    expect(customIdx).toBeGreaterThanOrEqual(0);
    expect(customIdx).toBeLessThan(ruIdx);
    expect(singOut.route.rules[singOut.route.rules.length - 1]).toEqual({ action: "reject" });

    const clash = patchClashRuDirect({ rules: ["MATCH,select"], dns: {} });
    const clashOut = applyChainRoutingToClash(clash as Record<string, unknown>, {
      defaultAction: "direct",
      rules: [{ matchKind: "cidr", matchValue: "10.0.0.0/8", action: "direct" }],
    }) as { rules: string[] };
    expect(clashOut.rules.some((r) => r.startsWith("IP-CIDR,10.0.0.0/8,DIRECT"))).toBe(true);
    expect(clashOut.rules[clashOut.rules.length - 1]).toBe("MATCH,DIRECT");
  });

  test("applyChainRoutingToClash inserts custom .ru override before built-in RU-direct rules", () => {
    const clash = patchClashRuDirect({ rules: ["MATCH,PROXY"], dns: {} });
    const clashOut = applyChainRoutingToClash(clash as Record<string, unknown>, {
      defaultAction: "use_chain",
      rules: [{ matchKind: "domain", matchValue: ".example.ru", action: "use_chain" }],
    }) as { rules: string[] };
    const customIdx = clashOut.rules.findIndex((r) => r === "DOMAIN-SUFFIX,example.ru,PROXY");
    const ruTldIdx = clashOut.rules.indexOf("DOMAIN-SUFFIX,ru,DIRECT");
    const geositeIdx = clashOut.rules.indexOf("GEOSITE,category-ru,DIRECT");
    const geoipIdx = clashOut.rules.indexOf("GEOIP,RU,DIRECT");
    expect(customIdx).toBeGreaterThanOrEqual(0);
    expect(customIdx).toBeLessThan(ruTldIdx);
    expect(customIdx).toBeLessThan(geositeIdx);
    expect(customIdx).toBeLessThan(geoipIdx);
  });

  test("normalizeDomainSuffix strips leading dot in Xray, sing-box, and Clash compilations", () => {
    const xrayBase = patchRu({
      routing: { rules: [{ type: "field", balancerTag: "auto" }] },
      outbounds: [{ tag: "p", protocol: "vless" }],
      dns: { servers: ["1.1.1.1"] },
    });
    const xrayOut = applyChainRoutingToXray(xrayBase as Record<string, unknown>, {
      defaultAction: "use_chain",
      rules: [{ matchKind: "domain", matchValue: ".example.com", action: "direct" }],
    }) as { routing: { rules: Record<string, unknown>[] } };
    const xrayRule = xrayOut.routing.rules.find(
      (r) => Array.isArray(r.domain) && (r.domain as string[]).includes("domain:example.com"),
    );
    expect(xrayRule).toBeDefined();
    expect(
      xrayOut.routing.rules.some(
        (r) => Array.isArray(r.domain) && (r.domain as string[]).some((d) => d.includes(".example.com")),
      ),
    ).toBe(false);

    const singBase = patchSingboxRuDirect({
      dns: {},
      outbounds: [{ tag: "select", type: "selector" }],
      route: { rules: [{ ip_is_private: true }], final: "select" },
    });
    const singOut = applyChainRoutingToSingbox(singBase as Record<string, unknown>, {
      defaultAction: "use_chain",
      rules: [{ matchKind: "domain", matchValue: ".example.com", action: "block" }],
    }) as { route: { rules: Record<string, unknown>[] } };
    const singRule = singOut.route.rules.find(
      (r) =>
        Array.isArray(r.domain_suffix) && (r.domain_suffix as string[]).includes("example.com"),
    );
    expect(singRule).toBeDefined();

    const clashBase = patchClashRuDirect({ rules: ["MATCH,PROXY"], dns: {} });
    const clashOut = applyChainRoutingToClash(clashBase as Record<string, unknown>, {
      defaultAction: "use_chain",
      rules: [{ matchKind: "domain", matchValue: ".example.com", action: "direct" }],
    }) as { rules: string[] };
    expect(clashOut.rules.some((r) => r === "DOMAIN-SUFFIX,example.com,DIRECT")).toBe(true);
    expect(clashOut.rules.some((r) => r.includes(".example.com"))).toBe(false);
  });
});