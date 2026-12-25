import type { DockerProbeResult } from "./liveImportDockerProbe";
import type { ParsedSubsUser } from "./liveImportMerge";
import type { EntryRoutingLists } from "./liveImportMerge";
import type { RelayAdoptionState, RelayPairSecrets } from "./types";
import { encodeSubTxtBody } from "./subscriptionBuild";
import { randomToken } from "./keys";

function tomlQuoted(text: string, key: string): string | null {
  const m = text.match(new RegExp(`^${key}\\s*=\\s*"([^"]+)"`, "m"));
  return m?.[1] ?? null;
}

type FastJsonDoc = {
  endpoints?: { private_key?: string; peers?: { public_key?: string; pre_shared_key?: string }[] }[];
  inbounds?: Record<string, unknown>[];
  route?: { final?: string; rules?: { domain_suffix?: string[]; ip_cidr?: string[]; outbound?: string }[] };
  dns?: { default_domain_resolver?: string };
};

function parseEntryFastWgSecrets(j: FastJsonDoc, out: Partial<RelayPairSecrets>): void {
  if (j.endpoints?.[0]?.private_key) out.wgEntryPrivateKeyB64 = j.endpoints[0].private_key;
  const peer = j.endpoints?.[0]?.peers?.[0];
  if (peer?.public_key) out.wgExitPublicKeyB64 = peer.public_key;
  if (peer?.pre_shared_key) out.wgPresharedKeyB64 = peer.pre_shared_key;
}

function parseHy2ObfsFromYaml(yaml: string): string | null {
  const direct = yaml.match(/salamander:\s*\n\s*password:\s*(\S+)/);
  if (direct?.[1]) return direct[1];
  const nested = yaml.match(
    /obfs:\s*\n\s*type:\s*salamander\s*\n\s*password:\s*(\S+)/,
  );
  return nested?.[1] ?? null;
}

function parseHy2UserPasswordsFromYaml(yaml: string): Record<string, string> {
  const out: Record<string, string> = {};
  const block = yaml.match(/userpass:\s*\n([\s\S]*?)(?:\n\S|\noutbounds|$)/)?.[1] ?? "";
  for (const line of block.split("\n")) {
    const m = line.match(/^\s+([^:]+):\s*(\S+)\s*$/);
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}

export function parseEntryFastJsonForAdoption(fast: string): {
  lists: EntryRoutingLists;
  adoption: RelayAdoptionState;
  secrets: Partial<RelayPairSecrets>;
} {
  const adoption: RelayAdoptionState = {};
  const secrets: Partial<RelayPairSecrets> = {};
  const lists: EntryRoutingLists = { domainSuffixes: [], geoipCidrs: [] };
  try {
    const j = JSON.parse(fast) as FastJsonDoc;
    parseEntryFastWgSecrets(j, secrets);
    const ss = j.inbounds?.find((i) => typeof i.password === "string") as { password?: string } | undefined;
    if (ss?.password) secrets.ssRuexitPassword = ss.password;

    const hy2 = j.inbounds?.find((i) => i.tag === "hy2-fast" || i.type === "hysteria2");
    if (hy2) {
      secrets.entryHy2FastInbound = hy2 as Record<string, unknown>;
      const users = (hy2 as { users?: { name?: string; password?: string }[] }).users ?? [];
      const map: Record<string, string> = {};
      for (const u of users) {
        if (u.name && u.password) map[u.name] = u.password;
      }
      if (Object.keys(map).length > 0) secrets.hy2EntryUserPasswords = map;
    }

    for (const rule of j.route?.rules ?? []) {
      if (rule.outbound === "ru-exit-direct") {
        if (rule.domain_suffix?.length) lists.domainSuffixes = rule.domain_suffix;
        if (rule.ip_cidr?.length) lists.geoipCidrs = rule.ip_cidr;
      }
    }
    if (j.route) {
      const routeObj = j.route as Record<string, unknown>;
      const { rules, ...routeMeta } = routeObj;
      if (Array.isArray(rules) && rules.length > 0) {
        adoption.entryFastRouteRules = rules as Record<string, unknown>[];
      }
      const meta = { ...routeMeta };
      delete meta.rules;
      if (Object.keys(meta).length > 0) adoption.entryFastRouteMeta = meta;
      if (typeof routeObj.final === "string") adoption.entryRouteFinal = routeObj.final;
    }
    if (j.dns) adoption.entryFastDns = j.dns as Record<string, unknown>;
    if (j.dns?.default_domain_resolver) adoption.defaultDomainResolver = j.dns.default_domain_resolver;
    const outbounds = (j as { outbounds?: Record<string, unknown>[] }).outbounds;
    if (outbounds?.length) adoption.entryFastOutbounds = outbounds;
  } catch {
    /* ignore */
  }
  if (lists.domainSuffixes.length > 0 || lists.geoipCidrs.length > 0) {
    adoption.entryRoutingLists = lists;
  }
  return { lists, adoption, secrets };
}

export function parseExitHy2Secrets(files: Record<string, string>): Partial<RelayPairSecrets> {
  const out: Partial<RelayPairSecrets> = {};
  const hy2 = files["/opt/vpn-manager/test-hy2/config.yaml"];
  const hy2b = files["/opt/vpn-manager/test-hy2-b/config.yaml"];
  if (hy2) {
    const ob = parseHy2ObfsFromYaml(hy2);
    if (ob) out.hy2ObfsPassword = ob;
  }
  if (hy2b) {
    const ob = parseHy2ObfsFromYaml(hy2b);
    if (ob) out.hy2ObfsPasswordB = ob;
  }
  return out;
}

export function parseRuexitNftForAdoption(nft: string): Pick<RelayAdoptionState, "awgIfaceName" | "ruNftIpv4Prefixes"> {
  const iface = nft.match(/iifname\s+"([^"]+)"/)?.[1];
  const elements = nft.match(/elements\s*\{\s*([^}]+)\}/)?.[1];
  const prefixes = elements
    ?.split(/,\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    awgIfaceName: iface,
    ruNftIpv4Prefixes: prefixes?.length ? prefixes : undefined,
  };
}

export function parseRuexitFwIface(script: string): string | undefined {
  return script.match(/! -i\s+(\S+)\s+-j DROP/)?.[1];
}

export function parseTuicTlsPaths(tuicJson: string): Pick<RelayPairSecrets, "tuicTlsCertPath" | "tuicTlsKeyPath"> {
  try {
    const j = JSON.parse(tuicJson) as {
      inbounds?: { tls?: { certificate_path?: string; key_path?: string } }[];
    };
    const tls = j.inbounds?.[0]?.tls;
    return {
      tuicTlsCertPath: tls?.certificate_path,
      tuicTlsKeyPath: tls?.key_path,
    };
  } catch {
    return {};
  }
}

const CATALOG_BY_REMARK: Record<string, { tag: string; kind: string }> = {
  "vpnmgr-vision": { tag: "relay-vision", kind: "vision-reality-tcp" },
  "vpnmgr-xreality": { tag: "relay-xreality", kind: "xreality-reality-tcp" },
  "vpnmgr-yahoo": { tag: "relay-yahoo", kind: "yahoo-reality-tcp" },
  "vpnmgr-selfsteal": { tag: "relay-selfsteal", kind: "selfsteal-reality-tcp" },
  "vpnmgr-xhttp": { tag: "relay-xhttp", kind: "vision-reality-xhttp" },
  "vpnmgr-h3": { tag: "relay-h3", kind: "yahoo-reality-h3" },
};

function inferPanelKindFromRow(row: Record<string, unknown>): string | undefined {
  const protocol = String(row.protocol ?? "").toLowerCase();
  let stream: Record<string, unknown> = {};
  try {
    stream = JSON.parse(String(row.stream_settings ?? "{}")) as Record<string, unknown>;
  } catch {
    /* ignore */
  }
  const network = String(stream.network ?? "tcp").toLowerCase();
  const security = String(stream.security ?? "").toLowerCase();
  if (network === "xhttp") {
    if (security === "tls") return "xhttp-tls";
    if (security === "reality") return "vision-reality-xhttp";
    return "vision-reality-xhttp";
  }
  if (network === "h3") return "yahoo-reality-h3";
  if (protocol === "vless" && security === "reality" && network === "tcp") return "vision-reality-tcp";
  return undefined;
}

export function subscriberPanelEmailsByTokenFromSubsRaw(
  subsUsersRaw: string | undefined,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const u of parseSubsUsersJson(subsUsersRaw)) {
    const emails = u.emails.length > 0 ? u.emails : [`${u.displayName}@relay.local`];
    out[u.token.toLowerCase()] = emails;
  }
  return out;
}

export function subscriberEmailSetFromSubsRaw(subsUsersRaw: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const emails of Object.values(subscriberPanelEmailsByTokenFromSubsRaw(subsUsersRaw))) {
    for (const e of emails) out.add(e.toLowerCase());
  }
  return out;
}

export function panelClientsFromDockerProbe(
  probe: DockerProbeResult,
  subsUsersRaw?: string,
): NonNullable<RelayPairSecrets["panelImportedClients"]> {
  const emailToToken = new Map<string, string>();
  for (const [token, emails] of Object.entries(subscriberPanelEmailsByTokenFromSubsRaw(subsUsersRaw))) {
    for (const email of emails) emailToToken.set(email.toLowerCase(), token);
  }
  const subscriberEmailSet = subscriberEmailSetFromSubsRaw(subsUsersRaw);
  const subscriberUuids = new Set(
    Object.keys(subscriberPanelEmailsByTokenFromSubsRaw(subsUsersRaw)).map((t) => t.toLowerCase()),
  );
  const inboundByClientId = new Map<number, number>();
  for (const link of probe.panel.clientInbounds) {
    const clientId = Number(link.clientId ?? link.client_id);
    const inboundId = Number(link.inboundId ?? link.inbound_id);
    if (clientId && inboundId) inboundByClientId.set(clientId, inboundId);
  }
  const out: NonNullable<RelayPairSecrets["panelImportedClients"]> = [];
  const seen = new Set<string>();

  const pushRow = (input: {
    email: string;
    inboundId: number;
    enable: boolean;
    uuid?: string;
    clientId?: string;
    subscriberToken?: string;
    password?: string;
    subId?: string;
  }) => {
    const email = input.email.trim();
    if (!email || !input.inboundId) return;
    const key = `${input.inboundId}:${email.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      email,
      inboundId: input.inboundId,
      enable: input.enable,
      uuid: input.uuid,
      clientId: input.clientId,
      subscriberToken: input.subscriberToken,
      password: input.password,
      subId: input.subId,
    });
  };

  for (const inbound of probe.panel.inbounds) {
    const inboundId = Number(inbound.id);
    if (!inboundId) continue;
    let clients: { id?: string; email?: string; enable?: boolean | number | string; subId?: string; password?: string }[] =
      [];
    try {
      const settings = JSON.parse(String(inbound.settings ?? "{}")) as { clients?: unknown };
      clients = Array.isArray(settings.clients) ? (settings.clients as typeof clients) : [];
    } catch {
      continue;
    }
    for (const c of clients) {
      const email = String(c.email ?? "").trim();
      if (!email) continue;
      const emailLc = email.toLowerCase();
      if (subscriberEmailSet.size > 0 && !subscriberEmailSet.has(emailLc)) continue;
      const clientId = String(c.id ?? "").trim();
      const subscriberToken = emailToToken.get(emailLc);
      const uuid = subscriberToken ?? clientId;
      if (subscriberEmailSet.size === 0 && subscriberUuids.size > 0 && !subscriberUuids.has(uuid.toLowerCase())) {
        continue;
      }
      const enableRaw = c.enable ?? true;
      pushRow({
        email,
        inboundId,
        enable: enableRaw === true || enableRaw === 1 || enableRaw === "true",
        uuid,
        clientId,
        subscriberToken,
        password: c.password ? String(c.password) : undefined,
        subId: c.subId ? String(c.subId) : undefined,
      });
    }
  }

  for (const row of probe.panel.clients) {
    const id = Number(row.id);
    const email = String(row.email ?? row.Email ?? "").trim();
    const emailLc = email.toLowerCase();
    if (subscriberEmailSet.size > 0 && !subscriberEmailSet.has(emailLc)) continue;
    const subscriberToken = emailToToken.get(emailLc);
    const uuid = (subscriberToken ?? String(row.uuid ?? row.id ?? "")).toLowerCase();
    if (!email || (subscriberEmailSet.size === 0 && !subscriberUuids.has(uuid))) continue;
    const enableRaw = row.enable ?? row.Enable ?? true;
    pushRow({
      email,
      inboundId: inboundByClientId.get(id) ?? Math.max(1, Number(row.inboundId ?? row.inbound_id ?? 1)),
      enable: enableRaw === true || enableRaw === 1 || enableRaw === "true",
      uuid: uuid || undefined,
      clientId: row.id ? String(row.id) : undefined,
      subscriberToken: emailToToken.get(emailLc),
      password: row.password ? String(row.password) : undefined,
      subId: row.subId ? String(row.subId) : row.sub_id ? String(row.sub_id) : undefined,
    });
  }
  return out;
}

export function subTxtBodyFromUserLinks(links: string[]): string {
  const lines = links.map((l) => {
    if (/^(vless|hysteria2|tuic):/i.test(l)) return l;
    try {
      const decoded = Buffer.from(l, "base64").toString("utf8");
      if (/^(vless|hysteria2|tuic):/i.test(decoded)) return decoded;
    } catch {
      /* keep */
    }
    return l;
  });
  return encodeSubTxtBody(lines.join("\n"));
}

export function secretsFromDockerProbe(probe: DockerProbeResult): Partial<RelayPairSecrets> {
  const out: Partial<RelayPairSecrets> = {};
  const hy2 = probe.sidecar.hy2?.config;
  const hy2b = probe.sidecar.hy2b?.config;
  if (hy2) {
    const ob = parseHy2ObfsFromYaml(hy2);
    if (ob) out.hy2ObfsPassword = ob;
  }
  if (hy2b) {
    const ob = parseHy2ObfsFromYaml(hy2b);
    if (ob) out.hy2ObfsPasswordB = ob;
  }
  const tuicCfg = probe.sidecar.tuic?.config;
  if (tuicCfg) Object.assign(out, parseTuicTlsPaths(tuicCfg));
  return out;
}

export function panelAdoptionFromDockerProbe(
  probe: DockerProbeResult,
  subsUsersRaw?: string,
): {
  panelInboundAdoptions: NonNullable<RelayAdoptionState["panelInboundAdoptions"]>;
  panelCatalog: NonNullable<RelayAdoptionState["panelCatalog"]>;
  subscriberDefaultPanelInboundTags: string[];
} {
  if (probe.panel.error && probe.panel.inbounds.length === 0) {
    throw new Error(`3x-ui panel: ${probe.panel.error}`);
  }
  const inbounds = probe.panel.inbounds;
  const panelInboundAdoptions: NonNullable<RelayAdoptionState["panelInboundAdoptions"]> = [];
  const panelCatalog: NonNullable<RelayAdoptionState["panelCatalog"]> = [];
  for (const row of inbounds) {
    const id = Number(row.id);
    const port = Number(row.port);
    const remark = String(row.remark ?? row.Remark ?? "");
    const inboundTag = String(row.tag ?? remark);
    const mapped = CATALOG_BY_REMARK[remark];
    const kind = mapped?.kind ?? inferPanelKindFromRow(row) ?? "vision-reality-tcp";
    const catalogTag = mapped?.tag ?? inboundTag;
    if (!id || !port) continue;
    panelInboundAdoptions.push({
      catalogTag,
      existingInboundId: id,
      existingInboundTag: inboundTag,
      port,
      kind,
    });
    panelCatalog.push({
      tag: catalogTag,
      port,
      remark: remark || catalogTag,
      kind,
      adoptInboundId: id,
      adoptInboundTag: inboundTag,
    });
  }
  const subscriberDefaultPanelInboundTags = inferSubscriberDefaultPanelInboundTags(
    probe,
    panelInboundAdoptions,
    subsUsersRaw,
  );
  return { panelInboundAdoptions, panelCatalog, subscriberDefaultPanelInboundTags };
}

const VPNMGR_SUB_PREFIX = "vpnmgr-sub-";

export function inferSubscriberDefaultPanelInboundTags(
  probe: DockerProbeResult,
  adoptions: NonNullable<RelayAdoptionState["panelInboundAdoptions"]>,
  subsUsersRaw?: string,
): string[] {
  const subsByToken = subscriberPanelEmailsByTokenFromSubsRaw(subsUsersRaw);
  const subscriberTokens = Object.keys(subsByToken);
  const subscriberEmailSet = subscriberEmailSetFromSubsRaw(subsUsersRaw);
  const subscriberCount = Math.max(1, subscriberTokens.length);
  const threshold = Math.ceil(subscriberCount * 0.5);

  const tags: string[] = [];
  for (const adopt of adoptions) {
    const row = probe.panel.inbounds.find((i) => Number(i.id) === adopt.existingInboundId);
    if (!row) continue;
    let clients: { email?: string; id?: string }[] = [];
    try {
      const settings = JSON.parse(String(row.settings ?? "{}")) as { clients?: unknown };
      clients = Array.isArray(settings.clients) ? (settings.clients as typeof clients) : [];
    } catch {
      continue;
    }
    if (clients.length === 0) continue;
    if (clients.length === 1) continue;

    if (subscriberEmailSet.size > 0) {
      const hasForeign = clients.some((c) => {
        const email = String(c.email ?? "").toLowerCase();
        return email.length > 0 && !subscriberEmailSet.has(email);
      });
      if (hasForeign) continue;
    }

    const matchedTokens = new Set<string>();
    for (const c of clients) {
      const email = String(c.email ?? "").toLowerCase();
      if (!email) continue;
      for (const [token, emails] of Object.entries(subsByToken)) {
        if (emails.some((e) => e.toLowerCase() === email)) matchedTokens.add(token);
      }
    }
    if (matchedTokens.size < threshold) continue;

    tags.push(adopt.catalogTag);
  }
  return tags;
}

export function parsePanelInboundsJson(raw: string | undefined): RelayAdoptionState["panelInboundAdoptions"] {
  if (!raw?.trim()) return undefined;
  try {
    const rows = JSON.parse(raw) as {
      id?: number;
      tag?: string;
      port?: number;
      remark?: string;
    }[];
    if (!Array.isArray(rows)) return undefined;
    return rows
      .filter((r) => r.id && r.tag && r.port)
      .map((r) => ({
        catalogTag: r.tag!,
        existingInboundId: r.id!,
        existingInboundTag: r.tag!,
        port: r.port!,
        kind: r.remark,
      }));
  } catch {
    return undefined;
  }
}

export function parseSecretsFromEntryFiles(files: Record<string, string>): Partial<RelayPairSecrets> {
  const toml = files["/etc/vpn-relay/rathole-server.toml"] ?? "";
  const out: Partial<RelayPairSecrets> = {};
  const token = tomlQuoted(toml, "default_token");
  const noise = tomlQuoted(toml, "local_private_key");
  if (token) out.ratholeToken = token;
  if (noise) out.noisePrivateKeyB64 = noise;
  const fast = files["/etc/vpn-relay/fast.json"];
  if (fast) {
    out.entryFastJsonSnapshot = fast;
    const parsed = parseEntryFastJsonForAdoption(fast);
    Object.assign(out, parsed.secrets);
  }
  const sync = files["/etc/vpn-subs/synckey"]?.trim();
  if (sync) out.subscriptionSyncKey = sync;
  return out;
}

export function parseSecretsFromExitFiles(files: Record<string, string>): Partial<RelayPairSecrets> {
  const toml =
    files["/etc/vpn-relay/rathole-client.toml"] ??
    files["/etc/vpn-relay/rathole-client.v6.toml"] ??
    files["/etc/vpn-relay/rathole-client.v4.toml"] ??
    "";
  const out: Partial<RelayPairSecrets> = {};
  const token = tomlQuoted(toml, "default_token");
  const pub = tomlQuoted(toml, "remote_public_key");
  if (token) out.ratholeToken = token;
  if (pub) out.noisePublicKeyB64 = pub;
  const fast =
    files["/etc/vpn-relay/fast.v6.json"] ?? files["/etc/vpn-relay/fast.v4.json"] ?? "";
  if (fast) {
    try {
      const j = JSON.parse(fast) as FastJsonDoc;
      if (j.endpoints?.[0]?.private_key) out.wgExitPrivateKeyB64 = j.endpoints[0].private_key;
      if (j.endpoints?.[0]?.peers?.[0]?.public_key) out.wgEntryPublicKeyB64 = j.endpoints[0].peers[0].public_key;
      if (j.endpoints?.[0]?.peers?.[0]?.pre_shared_key) out.wgPresharedKeyB64 = j.endpoints[0].peers[0].pre_shared_key;
    } catch {
      /* ignore */
    }
  }
  Object.assign(out, parseExitHy2Secrets(files));
  const tuic = files["/opt/vpn-manager/test-tuic/config.json"];
  if (tuic) Object.assign(out, parseTuicTlsPaths(tuic));
  const sync = files["/root/vpn-subs/synckey"]?.trim();
  if (sync) out.subscriptionSyncKey = sync;
  return out;
}

export function buildAdoptionFromLiveFiles(
  entryFiles: Record<string, string>,
  exitFiles: Record<string, string>,
): RelayAdoptionState {
  const adoption: RelayAdoptionState = {};
  const fast = entryFiles["/etc/vpn-relay/fast.json"];
  if (fast) {
    const { adoption: entryAdopt } = parseEntryFastJsonForAdoption(fast);
    Object.assign(adoption, entryAdopt);
  }
  const serverToml = entryFiles["/etc/vpn-relay/rathole-server.toml"];
  if (serverToml?.trim()) adoption.entryRatholeServerTomlSnapshot = serverToml;
  const nginxManager = entryFiles["/etc/nginx/conf.d/vpn-manager-subs.conf"];
  const nginxSubs = entryFiles["/etc/nginx/conf.d/vpn-subs.conf"];
  if (nginxManager?.trim()) {
    adoption.entryNginxSubsConfPath = "/etc/nginx/conf.d/vpn-manager-subs.conf";
    adoption.entryNginxSubsConfSnapshot = nginxManager;
  } else if (nginxSubs?.trim()) {
    adoption.entryNginxSubsConfPath = "/etc/nginx/conf.d/vpn-subs.conf";
    adoption.entryNginxSubsConfSnapshot = nginxSubs;
  }
  const nft = exitFiles["/etc/vpn-relay/ruexit-awg.nft"];
  if (nft) {
    adoption.ruexitAwgNftSnapshot = nft;
    Object.assign(adoption, parseRuexitNftForAdoption(nft));
  }
  const fw = exitFiles["/usr/local/sbin/vpn-ruexit-fw.sh"];
  if (fw) {
    const iface = parseRuexitFwIface(fw);
    if (iface) adoption.awgIfaceName = iface;
  }
  const subsRaw = exitFiles["/root/vpn-subs/subs-users.json"];
  if (subsRaw?.trim().startsWith("[")) adoption.subsUsersArrayFormat = true;
  if (subsRaw?.trim()) adoption.subsUsersJsonSnapshot = subsRaw;
  const panelProbe = exitFiles["__xui_panel_probe__"];
  if (panelProbe) {
    try {
      const probe = JSON.parse(panelProbe) as DockerProbeResult["panel"];
      const wrapped: DockerProbeResult = {
        containers: [],
        sidecar: {},
        ss: "",
        awgSystemd: false,
        panel: probe,
        xuiContainer: null,
      };
      const { panelCatalog, panelInboundAdoptions } = panelAdoptionFromDockerProbe(
        wrapped,
        subsRaw,
      );
      adoption.panelInboundAdoptions = panelInboundAdoptions;
      adoption.panelCatalog = panelCatalog;
    } catch {
      /* fall back */
    }
  }
  const panel = exitFiles["__xui_inbounds_json__"];
  const panelAdopt = parsePanelInboundsJson(panel);
  if (panelAdopt?.length && !adoption.panelInboundAdoptions?.length) {
    adoption.panelInboundAdoptions = panelAdopt;
  }
  const entryPromote = entryFiles["/usr/local/bin/vpn-subs-promote"];
  if (entryPromote?.trim()) adoption.entryVpnSubsPromoteSnapshot = entryPromote;
  const entrySync = entryFiles["/usr/local/bin/vpn-subs-sync"];
  if (entrySync?.trim()) adoption.entryVpnSubsSyncSnapshot = entrySync;
  const entryHttpUnit = entryFiles["/etc/systemd/system/vpn-subs-http.service"];
  if (entryHttpUnit?.trim()) adoption.entryVpnSubsHttpServiceSnapshot = entryHttpUnit;
  const entrySyncUnit = entryFiles["/etc/systemd/system/vpn-subs-sync.service"];
  if (entrySyncUnit?.trim()) adoption.entryVpnSubsSyncServiceSnapshot = entrySyncUnit;
  const entrySyncTimer = entryFiles["/etc/systemd/system/vpn-subs-sync.timer"];
  if (entrySyncTimer?.trim()) adoption.entryVpnSubsSyncTimerSnapshot = entrySyncTimer;
  const entryFastCheck = entryFiles["/usr/local/sbin/vpn-fast-check.sh"];
  if (entryFastCheck?.trim()) adoption.entryVpnFastCheckScriptSnapshot = entryFastCheck;
  const entryFw = entryFiles["/usr/local/sbin/vpn-relay-fw.sh"];
  if (entryFw?.trim()) adoption.entryVpnRelayFwScriptSnapshot = entryFw;
  const rc4 = exitFiles["/etc/vpn-relay/rathole-client.v4.toml"];
  const rc6 = exitFiles["/etc/vpn-relay/rathole-client.v6.toml"];
  const f4 = exitFiles["/etc/vpn-relay/fast.v4.json"];
  const f6 = exitFiles["/etc/vpn-relay/fast.v6.json"];
  if (rc4?.trim()) adoption.exitRatholeClientV4TomlSnapshot = rc4;
  if (rc6?.trim()) adoption.exitRatholeClientV6TomlSnapshot = rc6;
  if (f4?.trim()) adoption.exitFastV4JsonSnapshot = f4;
  if (f6?.trim()) adoption.exitFastV6JsonSnapshot = f6;
  const subsPy = entryFiles["/usr/local/lib/vpn-subs/server.py"];
  if (subsPy?.trim()) adoption.entryVpnSubsServerPySnapshot = subsPy;
  const ruexitUnit = exitFiles["/etc/systemd/system/vpn-ruexit-fw.service"];
  if (ruexitUnit?.trim()) adoption.vpnRuexitFwServiceSnapshot = ruexitUnit;
  const exitRuexitFw = exitFiles["/usr/local/sbin/vpn-ruexit-fw.sh"];
  if (exitRuexitFw?.trim()) adoption.exitVpnRuexitFwScriptSnapshot = exitRuexitFw;
  const exitBbWatch = exitFiles["/usr/local/sbin/vpn-backbone-watch.sh"];
  if (exitBbWatch?.trim()) adoption.exitVpnBackboneWatchScriptSnapshot = exitBbWatch;
  const exitNat = exitFiles["/usr/local/sbin/vpn-fast-nat.sh"];
  if (exitNat?.trim()) adoption.exitVpnFastNatScriptSnapshot = exitNat;
  adoption.skipGeoRefreshTimers = true;
  adoption.skipSidecarInstallScript = true;
  if (adoption.subsUsersJsonSnapshot?.trim()) adoption.skipExitSubsPipeline = true;
  return adoption;
}

function mergeSecretPartials(
  a: Partial<RelayPairSecrets>,
  b: Partial<RelayPairSecrets>,
): Partial<RelayPairSecrets> {
  const out: Partial<RelayPairSecrets> = { ...a };
  for (const [key, value] of Object.entries(b) as [keyof RelayPairSecrets, unknown][]) {
    if (value !== undefined) out[key] = value as never;
  }
  return out;
}

export function mergeImportedSecrets(...partials: Partial<RelayPairSecrets>[]): RelayPairSecrets {
  let m: Partial<RelayPairSecrets> = {};
  for (const p of partials) m = mergeSecretPartials(m, p);
  return {
    ratholeToken: m.ratholeToken ?? randomToken(24),
    noisePrivateKeyB64: m.noisePrivateKeyB64 ?? "",
    noisePublicKeyB64: m.noisePublicKeyB64 ?? "",
    wgEntryPrivateKeyB64: m.wgEntryPrivateKeyB64 ?? "",
    wgEntryPublicKeyB64: m.wgEntryPublicKeyB64 ?? "",
    wgExitPrivateKeyB64: m.wgExitPrivateKeyB64 ?? "",
    wgExitPublicKeyB64: m.wgExitPublicKeyB64 ?? "",
    wgPresharedKeyB64: m.wgPresharedKeyB64,
    ssRuexitPassword: m.ssRuexitPassword ?? randomToken(16),
    subscriptionSyncKey: m.subscriptionSyncKey ?? randomToken(24),
    hy2ObfsPassword: m.hy2ObfsPassword,
    hy2ObfsPasswordB: m.hy2ObfsPasswordB,
    panelRealityByTag: m.panelRealityByTag,
    awgServerPrivateKeyB64: m.awgServerPrivateKeyB64,
    awgServerPublicKeyB64: m.awgServerPublicKeyB64,
    tuicTlsCertPath: m.tuicTlsCertPath,
    tuicTlsKeyPath: m.tuicTlsKeyPath,
    hy2EntryUserPasswords: m.hy2EntryUserPasswords,
    entryHy2FastInbound: m.entryHy2FastInbound,
    panelImportedClients: m.panelImportedClients,
    subscriberPanelEmailsByToken: m.subscriberPanelEmailsByToken,
    entryFastJsonSnapshot: m.entryFastJsonSnapshot,
  };
}

function trafficNum(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0;
}

function trafficFromSubsUserRow(u: Record<string, unknown>): {
  trafficUpload: number;
  trafficDownload: number;
  trafficTotal: number;
  trafficExpire: number;
} {
  const traffic =
    u.traffic && typeof u.traffic === "object" ? (u.traffic as Record<string, unknown>) : undefined;
  const stats = u.stats && typeof u.stats === "object" ? (u.stats as Record<string, unknown>) : undefined;
  return {
    trafficUpload: trafficNum(
      u.upload ?? u.traffic_upload ?? u.up ?? u.totalUp ?? traffic?.upload ?? traffic?.up ?? stats?.upload,
    ),
    trafficDownload: trafficNum(
      u.download ??
        u.traffic_download ??
        u.down ??
        u.totalDown ??
        traffic?.download ??
        traffic?.down ??
        stats?.download,
    ),
    trafficTotal: trafficNum(u.total ?? u.traffic_total ?? traffic?.total),
    trafficExpire: trafficNum(u.expire ?? u.traffic_expire ?? u.expiryTime ?? traffic?.expire),
  };
}

export function enrichSubsUserTrafficFromPanel(
  users: ParsedSubsUser[],
  probe: DockerProbeResult,
): ParsedSubsUser[] {
  const byEmail = new Map<string, { up: number; down: number; total: number; expire: number }>();
  for (const row of probe.panel.clientTraffics ?? []) {
    const email = String(row.email ?? row.Email ?? "")
      .trim()
      .toLowerCase();
    if (!email) continue;
    const up = trafficNum(row.up ?? row.upload ?? row.Upload);
    const down = trafficNum(row.down ?? row.download ?? row.Download);
    const total = trafficNum(row.total ?? row.totalGB ?? row.traffic_total);
    const expire = trafficNum(row.expiryTime ?? row.expire ?? row.traffic_expire);
    if (!up && !down && !total && !expire) continue;
    const prev = byEmail.get(email);
    byEmail.set(email, {
      up: (prev?.up ?? 0) + up,
      down: (prev?.down ?? 0) + down,
      total: Math.max(prev?.total ?? 0, total),
      expire: Math.max(prev?.expire ?? 0, expire),
    });
  }
  for (const row of probe.panel.clients) {
    const email = String(row.email ?? row.Email ?? "")
      .trim()
      .toLowerCase();
    if (!email || byEmail.has(email)) continue;
    const up = trafficNum(row.up ?? row.upload ?? row.totalUp ?? row.total_up);
    const down = trafficNum(row.down ?? row.download ?? row.totalDown ?? row.total_down);
    const total = trafficNum(row.total ?? row.totalGB ?? row.traffic_total);
    const expire = trafficNum(row.expiryTime ?? row.expire ?? row.traffic_expire);
    if (up || down || total || expire) {
      byEmail.set(email, { up, down, total, expire });
    }
  }
  return users.map((u) => {
    if (u.trafficUpload > 0 || u.trafficDownload > 0) return u;
    let up = 0;
    let down = 0;
    let total = u.trafficTotal;
    let expire = u.trafficExpire;
    for (const em of u.emails) {
      const hit = byEmail.get(em.toLowerCase());
      if (!hit) continue;
      up += hit.up;
      down += hit.down;
      if (total <= 0 && hit.total > 0) total = hit.total;
      if (expire <= 0 && hit.expire > 0) expire = hit.expire;
    }
    if (up === 0 && down === 0) return u;
    return {
      ...u,
      trafficUpload: up,
      trafficDownload: down,
      trafficTotal: total,
      trafficExpire: expire,
    };
  });
}

export function parseSubsUsersJson(raw: string | undefined): ParsedSubsUser[] {
  if (!raw?.trim()) return [];
  try {
    const doc = JSON.parse(raw) as unknown;
    if (Array.isArray(doc)) {
      return doc
        .map((u) => u as Record<string, unknown>)
        .filter((u) => typeof u.token === "string" && (u.token as string).length >= 16)
        .map((u) => ({
          displayName: String(u.name ?? "user"),
          token: u.token as string,
          linksB64Lines: Array.isArray(u.links) ? subTxtBodyFromUserLinks(u.links as string[]) : "",
          emails: Array.isArray(u.emails) ? (u.emails as string[]) : [],
          xrayJson: JSON.stringify(u.xray ?? {}),
          singboxJson: JSON.stringify(u.singbox ?? {}),
          clashJson: u.clash != null ? JSON.stringify(u.clash) : null,
          ...trafficFromSubsUserRow(u),
        }));
    }
    const wrapped = doc as { users?: Record<string, unknown>[] };
    return (wrapped.users ?? [])
      .filter((u) => typeof u.token === "string" && (u.token as string).length >= 16)
      .map((u) => ({
        displayName: String(u.name ?? "user"),
        token: u.token as string,
        linksB64Lines: Array.isArray(u.links) ? subTxtBodyFromUserLinks(u.links as string[]) : "",
        emails: Array.isArray(u.emails) ? (u.emails as string[]) : [],
        xrayJson: JSON.stringify(u.xray ?? {}),
        singboxJson: JSON.stringify(u.singbox ?? {}),
        clashJson: u.clash != null ? JSON.stringify(u.clash) : null,
        ...trafficFromSubsUserRow(u),
      }));
  } catch {
    return [];
  }
}