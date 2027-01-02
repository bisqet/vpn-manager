import type { Database } from "bun:sqlite";

export type ChainRoutingRule = {
  matchKind: "domain" | "cidr";
  matchValue: string;
  action: "direct" | "use_chain" | "block";
};

/** Strip leading dots from stored domain suffix rules (`.example.com` → `example.com`). */
export function normalizeDomainSuffix(value: string): string {
  return value.trim().replace(/^\.+/, "");
}

export type TerminationMode = "exit_only" | "early_terminate";

export type HopRoutingProfile = {
  defaultAction: "use_chain" | "direct" | "block";
  terminationMode: TerminationMode;
  rules: ChainRoutingRule[];
};

export type EffectiveExitRuleAction = "block" | "direct" | "ru_exit";

export type EffectiveExitRouting = {
  rules: { matchKind: "domain" | "cidr"; matchValue: string; action: EffectiveExitRuleAction }[];
  defaultAction: EffectiveExitRuleAction;
};

export type EntryLocalAction = "block" | "direct" | "chain";

export type EffectiveEntryRouting = {
  rules: { matchKind: "domain" | "cidr"; matchValue: string; action: EntryLocalAction }[];
  defaultAction: EntryLocalAction;
};

export type EffectiveGatewayRouting = {
  rules: { matchKind: "domain" | "cidr"; matchValue: string; action: "block" | "direct" }[];
  defaultAction: "block" | "direct";
};

export type CompiledChainRouting = {
  entry: HopRoutingProfile | null;
  exit: HopRoutingProfile | null;
};

type HopRow = {
  hop_id: number;
  position: number;
  default_action: "use_chain" | "direct" | "block" | null;
  termination_mode: TerminationMode | null;
  match_kind: "domain" | "cidr" | null;
  match_value: string | null;
  rule_action: "direct" | "use_chain" | "block" | null;
  rule_position: number | null;
};

function normalizeTerminationMode(value: TerminationMode | null | undefined): TerminationMode {
  return value === "early_terminate" ? "early_terminate" : "exit_only";
}

function mapEntryRuleActionToExit(
  action: ChainRoutingRule["action"],
  ruHubSocksPort?: number,
  entryTerminatesLocally?: boolean,
): EffectiveExitRuleAction | null {
  if (action === "use_chain") return null;
  if (action === "block") return "block";
  if (entryTerminatesLocally) return "direct";
  if (ruHubSocksPort != null && ruHubSocksPort > 0) return "ru_exit";
  return "direct";
}

function mapExitRuleActionToExit(action: ChainRoutingRule["action"]): EffectiveExitRuleAction | null {
  if (action === "use_chain") return null;
  if (action === "block") return "block";
  return "direct";
}

function mapEntryDefaultToExit(
  action: HopRoutingProfile["defaultAction"],
  ruHubSocksPort?: number,
  entryTerminatesLocally?: boolean,
): EffectiveExitRuleAction {
  if (action === "block") return "block";
  if (action === "direct") {
    if (entryTerminatesLocally) return "direct";
    if (ruHubSocksPort != null && ruHubSocksPort > 0) return "ru_exit";
    return "direct";
  }
  return "direct";
}

function mapExitDefaultToExit(action: HopRoutingProfile["defaultAction"]): EffectiveExitRuleAction {
  if (action === "block") return "block";
  return "direct";
}

function mapHopProfile(
  rows: HopRow[],
  defaultWhenMissing: HopRoutingProfile["defaultAction"] = "use_chain",
): HopRoutingProfile | null {
  if (rows.length === 0) return null;
  const defaultAction = rows[0]!.default_action ?? defaultWhenMissing;
  const rules: ChainRoutingRule[] = [];
  for (const row of rows) {
    if (
      row.match_kind === null ||
      row.match_value === null ||
      row.rule_action === null ||
      row.rule_position === null
    ) {
      continue;
    }
    rules.push({
      matchKind: row.match_kind,
      matchValue: row.match_value,
      action: row.rule_action,
    });
  }
  return { defaultAction, terminationMode: normalizeTerminationMode(rows[0]?.termination_mode), rules };
}

function mapHopRuleToEntryLocal(action: ChainRoutingRule["action"]): EntryLocalAction | null {
  if (action === "use_chain") return "chain";
  if (action === "block") return "block";
  if (action === "direct") return "direct";
  return null;
}

function mapHopDefaultToEntryLocal(action: HopRoutingProfile["defaultAction"]): EntryLocalAction {
  if (action === "block") return "block";
  if (action === "direct") return "direct";
  return "chain";
}

/** Entry-hop rules for local termination (early_terminate on entry sidecars). */
export function compileEffectiveEntryRouting(compiled: CompiledChainRouting): EffectiveEntryRouting | null {
  const entry = compiled.entry;
  if (!entry) return null;
  const rules: EffectiveEntryRouting["rules"] = [];
  for (const rule of entry.rules) {
    const mapped = mapHopRuleToEntryLocal(rule.action);
    if (mapped) {
      rules.push({ matchKind: rule.matchKind, matchValue: rule.matchValue, action: mapped });
    }
  }
  const defaultAction = mapHopDefaultToEntryLocal(entry.defaultAction);
  if (rules.length === 0 && defaultAction === "chain" && entry.defaultAction === "use_chain") {
    return null;
  }
  return { rules, defaultAction };
}

/** True when entry hop is early_terminate and has at least one local direct/block rule or default. */
export function entryHopWantsEarlyTermination(compiled: CompiledChainRouting): boolean {
  if (compiled.entry?.terminationMode !== "early_terminate") return false;
  return compileEffectiveEntryRouting(compiled) != null;
}

export function loadEntryHopWantsEarlyTermination(db: Database, relayPairId: number): boolean {
  return entryHopWantsEarlyTermination(loadChainRoutingForRelayPair(db, relayPairId));
}

/** Exit-hop rules only for the loopback chain gateway (use_chain → direct). */
export function compileExitGatewayRouting(compiled: CompiledChainRouting): EffectiveGatewayRouting | null {
  const exit = compiled.exit;
  if (!exit) return null;
  const rules: EffectiveGatewayRouting["rules"] = [];
  for (const rule of exit.rules) {
    const mapped = mapExitRuleActionToExit(rule.action);
    if (mapped && mapped !== "ru_exit") {
      rules.push({ matchKind: rule.matchKind, matchValue: rule.matchValue, action: mapped });
    }
  }
  let defaultAction: EffectiveGatewayRouting["defaultAction"] = "direct";
  if (exit.defaultAction === "block") {
    defaultAction = "block";
  }
  if (rules.length === 0 && defaultAction === "direct" && exit.defaultAction === "use_chain") {
    return null;
  }
  return { rules, defaultAction };
}

/**
 * Merges entry-hop routing with exit-hop routing for server-side enforcement on exit relay
 * sidecars. Entry rules are evaluated before exit rules.
 */
export function compileEffectiveExitRouting(
  compiled: CompiledChainRouting,
  opts?: {
    ruHubSocksPort?: number;
    /** When true, entry `direct` on exit sidecars is local freedom, not ru_exit (unused for passthrough). */
    entryTerminatesLocally?: boolean;
    /** When false, omit entry-hop rules (terminated protocols no longer arrive on exit sidecars). */
    passthroughEntryRules?: boolean;
  },
): EffectiveExitRouting | null {
  const exit = compiled.exit;
  const entry = compiled.entry;
  const ruPort = opts?.ruHubSocksPort;
  const includeEntry = entry != null && opts?.passthroughEntryRules !== false;

  const rules: EffectiveExitRouting["rules"] = [];

  const entryLocal = opts?.entryTerminatesLocally === true;
  if (includeEntry) {
    for (const rule of entry.rules) {
      const mapped = mapEntryRuleActionToExit(rule.action, ruPort, entryLocal);
      if (mapped) {
        rules.push({ matchKind: rule.matchKind, matchValue: rule.matchValue, action: mapped });
      }
    }
  }

  if (exit) {
    for (const rule of exit.rules) {
      const mapped = mapExitRuleActionToExit(rule.action);
      if (mapped) {
        rules.push({ matchKind: rule.matchKind, matchValue: rule.matchValue, action: mapped });
      }
    }
  }

  let defaultAction: EffectiveExitRuleAction = "direct";
  if (includeEntry && entry.defaultAction !== "use_chain") {
    defaultAction = mapEntryDefaultToExit(entry.defaultAction, ruPort, entryLocal);
  }
  if (exit && exit.defaultAction !== "use_chain") {
    defaultAction = mapExitDefaultToExit(exit.defaultAction);
  }

  if (rules.length === 0 && defaultAction === "direct") {
    return null;
  }

  return { rules, defaultAction };
}

export function loadChainRoutingForRelayPair(db: Database, relayPairId: number): CompiledChainRouting {
  const row = db
    .query<{ chain_id: number }, [number]>(
      `SELECT h0.chain_id
       FROM relay_pairs rp
       JOIN chain_hops h0 ON h0.position = 0 AND h0.vpn_profile_id = rp.entry_profile_id
       JOIN chain_hops h1 ON h1.chain_id = h0.chain_id AND h1.position = 1 AND h1.vpn_profile_id = rp.exit_profile_id
       WHERE rp.id = ?
         AND (SELECT COUNT(*) FROM chain_hops hx WHERE hx.chain_id = h0.chain_id) = 2
       LIMIT 1`,
    )
    .get(relayPairId);
  if (!row) {
    return { entry: null, exit: null };
  }
  return loadChainRouting(db, row.chain_id);
}

export function loadChainRouting(db: Database, chainId: number): CompiledChainRouting {
  const rows = db
    .query<HopRow & { position: number }, [number]>(
      `SELECT
         ch.id AS hop_id,
         ch.position,
         rp.default_action,
         rp.termination_mode,
         r.match_kind,
         r.match_value,
         r.action AS rule_action,
         r.position AS rule_position
       FROM chain_hops ch
       LEFT JOIN routing_profiles rp ON rp.chain_hop_id = ch.id
       LEFT JOIN rules r ON r.routing_profile_id = rp.id
       WHERE ch.chain_id = ?
       ORDER BY ch.position ASC, r.position ASC, r.id ASC`,
    )
    .all(chainId);

  if (rows.length === 0) {
    return { entry: null, exit: null };
  }

  const hopPositions = [...new Set(rows.map((r) => r.position))].sort((a, b) => a - b);
  const byPosition = new Map<number, HopRow[]>();
  for (const row of rows) {
    const list = byPosition.get(row.position) ?? [];
    list.push(row);
    byPosition.set(row.position, list);
  }

  if (hopPositions.length === 1) {
    const only = mapHopProfile(byPosition.get(hopPositions[0]!) ?? []);
    return { entry: null, exit: only };
  }

  const firstPos = hopPositions[0]!;
  const lastPos = hopPositions[hopPositions.length - 1]!;
  return {
    entry: mapHopProfile(byPosition.get(firstPos) ?? []),
    exit: mapHopProfile(byPosition.get(lastPos) ?? [], "direct"),
  };
}

export function hopRoutingHasSubscriptionEffect(profile: HopRoutingProfile | null): boolean {
  if (!profile) return false;
  if (profile.defaultAction !== "use_chain") return true;
  return profile.rules.length > 0;
}

function deepClone<T>(v: T): T {
  return structuredClone(v);
}

function resolveXrayProxyTarget(xray: {
  routing: { rules: Record<string, unknown>[] };
  outbounds?: { tag?: string; protocol?: string }[];
}): { balancerTag?: string; outboundTag?: string } {
  const rules = xray.routing.rules;
  const balancerRule = rules.find((r) => "balancerTag" in r && r.balancerTag);
  if (balancerRule && typeof balancerRule.balancerTag === "string") {
    return { balancerTag: balancerRule.balancerTag };
  }
  const outbounds = xray.outbounds ?? [];
  const proxy = outbounds.find(
    (o) => o.tag && o.tag !== "direct" && o.protocol !== "freedom" && o.protocol !== "blackhole",
  );
  if (proxy?.tag) {
    return { outboundTag: proxy.tag };
  }
  return { outboundTag: "proxy" };
}

function xrayRuleTarget(
  action: ChainRoutingRule["action"],
  proxyTarget: { balancerTag?: string; outboundTag?: string },
): Record<string, unknown> {
  if (action === "direct") return { outboundTag: "direct" };
  if (action === "block") return { outboundTag: "block" };
  if (proxyTarget.balancerTag) return { balancerTag: proxyTarget.balancerTag };
  return { outboundTag: proxyTarget.outboundTag ?? "proxy" };
}

function findRuDirectInsertIndex(rules: Record<string, unknown>[]): number {
  const ruDnsIdx = rules.findIndex(
    (r) =>
      r.outboundTag === "direct" &&
      Array.isArray(r.ip) &&
      (r.ip as string[]).some((ip) => ip.startsWith("77.88.")),
  );
  if (ruDnsIdx >= 0) return ruDnsIdx;
  const balancerIdx = rules.findIndex((r) => "balancerTag" in r);
  return balancerIdx >= 0 ? balancerIdx : rules.length;
}

function findFinalCatchAllIndex(rules: Record<string, unknown>[]): number {
  const balancerIdx = rules.findIndex((r) => "balancerTag" in r);
  if (balancerIdx >= 0) return balancerIdx;
  for (let i = rules.length - 1; i >= 0; i--) {
    const r = rules[i]!;
    if (r.type === "field" && (r.network === "tcp,udp" || r.network === "tcp,udp,")) {
      return i;
    }
  }
  return rules.length - 1;
}

export function applyChainRoutingToXray(
  xray: Record<string, unknown>,
  entryRouting: HopRoutingProfile | null,
): Record<string, unknown> {
  if (!entryRouting || (entryRouting.rules.length === 0 && entryRouting.defaultAction === "use_chain")) {
    return deepClone(xray);
  }

  const x = deepClone(xray) as {
    routing: { domainStrategy?: string; rules: Record<string, unknown>[] };
    outbounds?: { tag?: string; protocol?: string }[];
  };
  x.routing ??= { rules: [] };
  x.routing.rules ??= [];
  const rules = x.routing.rules;

  const needsBlock =
    entryRouting.defaultAction === "block" || entryRouting.rules.some((r) => r.action === "block");
  if (needsBlock) {
    x.outbounds ??= [];
    if (!x.outbounds.some((o) => o.tag === "block" && o.protocol === "blackhole")) {
      x.outbounds.push({ tag: "block", protocol: "blackhole" });
    }
  }

  const proxyTarget = resolveXrayProxyTarget(x);
  const insertAt = findRuDirectInsertIndex(rules);
  const customRules = entryRouting.rules.map((rule) => {
    const target = xrayRuleTarget(rule.action, proxyTarget);
    if (rule.matchKind === "domain") {
      return {
        type: "field",
        domain: [`domain:${normalizeDomainSuffix(rule.matchValue)}`],
        ...target,
      };
    }
    return {
      type: "field",
      ip: [rule.matchValue],
      ...target,
    };
  });
  rules.splice(insertAt, 0, ...customRules);

  if (entryRouting.defaultAction === "direct" || entryRouting.defaultAction === "block") {
    const finalIdx = findFinalCatchAllIndex(rules);
    const outboundTag = entryRouting.defaultAction === "direct" ? "direct" : "block";
    rules[finalIdx] = { type: "field", network: "tcp,udp", outboundTag };
  }

  return x as Record<string, unknown>;
}

function resolveSingboxProxyTag(singbox: {
  outbounds?: { tag?: string; type?: string }[];
  route?: { final?: string };
}): string {
  const tags = new Set((singbox.outbounds ?? []).map((o) => o.tag).filter((t): t is string => Boolean(t)));
  if (tags.has("select")) return "select";
  if (tags.has("auto")) return "auto";
  const final = singbox.route?.final;
  if (final && tags.has(final) && final !== "direct") return final;
  for (const ob of singbox.outbounds ?? []) {
    const type = ob.type ?? "";
    const tag = ob.tag ?? "";
    if (tag && type !== "direct" && type !== "block" && type !== "dns") return tag;
  }
  return "select";
}

function findSingboxRuDirectInsertIndex(rules: Record<string, unknown>[]): number {
  const ruIdx = rules.findIndex(
    (r) =>
      r.outbound === "direct" &&
      Array.isArray(r.rule_set) &&
      (r.rule_set as unknown[]).includes("ru-domains"),
  );
  if (ruIdx >= 0) return ruIdx;
  const privateIdx = rules.findIndex((r) => r.ip_is_private === true);
  return privateIdx >= 0 ? privateIdx + 1 : rules.length;
}

export function applyChainRoutingToSingbox(
  singbox: Record<string, unknown>,
  entryRouting: HopRoutingProfile | null,
): Record<string, unknown> {
  if (!entryRouting || (entryRouting.rules.length === 0 && entryRouting.defaultAction === "use_chain")) {
    return deepClone(singbox);
  }

  const s = deepClone(singbox) as {
    route: { rules: Record<string, unknown>[]; final?: string };
    outbounds?: { tag?: string; type?: string }[];
  };
  s.route ??= { rules: [] };
  s.route.rules ??= [];
  const proxyTag = resolveSingboxProxyTag(s);
  const insertAt = findSingboxRuDirectInsertIndex(s.route.rules);

  const custom = entryRouting.rules.map((rule) => {
    if (rule.action === "block") {
      if (rule.matchKind === "domain") {
        return { domain_suffix: [normalizeDomainSuffix(rule.matchValue)], action: "reject" };
      }
      return { ip_cidr: [rule.matchValue], action: "reject" };
    }
    const outbound = rule.action === "direct" ? "direct" : proxyTag;
    if (rule.matchKind === "domain") {
      return {
        domain_suffix: [normalizeDomainSuffix(rule.matchValue)],
        action: "route",
        outbound,
      };
    }
    return { ip_cidr: [rule.matchValue], action: "route", outbound };
  });
  s.route.rules.splice(insertAt, 0, ...custom);

  if (entryRouting.defaultAction === "direct") {
    s.route.final = "direct";
  } else if (entryRouting.defaultAction === "block") {
    s.route.rules.push({ action: "reject" });
  }

  return s as Record<string, unknown>;
}

function clashMatchTarget(action: ChainRoutingRule["action"], matchTarget: string): string {
  if (action === "direct") return "DIRECT";
  if (action === "block") return "REJECT";
  return matchTarget;
}

function findClashMatchIndex(rules: string[]): number {
  return rules.findIndex((r) => r.startsWith("MATCH,"));
}

function findClashRuDirectInsertIndex(rules: string[]): number {
  const ruDirectMarkers = [
    "DOMAIN-SUFFIX,ru,DIRECT",
    "GEOSITE,category-ru,DIRECT",
    "GEOIP,RU,DIRECT",
  ];
  for (const marker of ruDirectMarkers) {
    const idx = rules.findIndex((r) => r === marker);
    if (idx >= 0) return idx;
  }
  const matchIdx = findClashMatchIndex(rules);
  return matchIdx >= 0 ? matchIdx : rules.length;
}

function resolveClashMatchTarget(rules: string[]): string {
  const match = rules.find((r) => r.startsWith("MATCH,"));
  if (!match) return "PROXY";
  const parts = match.split(",");
  return parts[1]?.trim() || "PROXY";
}

export function applyChainRoutingToClash(
  clash: Record<string, unknown>,
  entryRouting: HopRoutingProfile | null,
): Record<string, unknown> {
  if (!entryRouting || (entryRouting.rules.length === 0 && entryRouting.defaultAction === "use_chain")) {
    return deepClone(clash);
  }

  const c = deepClone(clash) as { rules: string[] };
  c.rules ??= [];
  const matchTarget = resolveClashMatchTarget(c.rules);
  const at = findClashRuDirectInsertIndex(c.rules);

  const custom = entryRouting.rules.map((rule) => {
    const target = clashMatchTarget(rule.action, matchTarget);
    if (rule.matchKind === "domain") {
      return `DOMAIN-SUFFIX,${normalizeDomainSuffix(rule.matchValue)},${target}`;
    }
    return `IP-CIDR,${rule.matchValue},${target},no-resolve`;
  });
  c.rules.splice(at, 0, ...custom);

  const matchIdx = findClashMatchIndex(c.rules);
  if (matchIdx >= 0 && entryRouting.defaultAction !== "use_chain") {
    const finalTarget = entryRouting.defaultAction === "direct" ? "DIRECT" : "REJECT";
    c.rules[matchIdx] = `MATCH,${finalTarget}`;
  }

  return c as Record<string, unknown>;
}