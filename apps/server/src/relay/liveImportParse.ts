import type { ParsedSubsUser } from "./liveImportMerge";
import type { EntryRoutingLists } from "./singboxFast";
import type { RelayAdoptionState, RelayPairSecrets } from "./types";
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
  const m = yaml.match(/salamander:\s*\n\s*password:\s*(\S+)/);
  return m?.[1] ?? null;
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
      adoption.entryHy2FastInbound = hy2;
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
    if (j.route?.final) adoption.entryRouteFinal = j.route.final;
    if (j.dns?.default_domain_resolver) adoption.defaultDomainResolver = j.dns.default_domain_resolver;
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
  if (entryFiles["/etc/nginx/conf.d/vpn-subs.conf"] && !entryFiles["/etc/nginx/conf.d/vpn-manager-subs.conf"]) {
    adoption.entryNginxSubsConfPath = "/etc/nginx/conf.d/vpn-subs.conf";
  }
  const nft = exitFiles["/etc/vpn-relay/ruexit-awg.nft"];
  if (nft) Object.assign(adoption, parseRuexitNftForAdoption(nft));
  const fw = exitFiles["/usr/local/sbin/vpn-ruexit-fw.sh"];
  if (fw) {
    const iface = parseRuexitFwIface(fw);
    if (iface) adoption.awgIfaceName = iface;
  }
  const subsRaw = exitFiles["/root/vpn-subs/subs-users.json"];
  if (subsRaw?.trim().startsWith("[")) adoption.subsUsersArrayFormat = true;
  const panel = exitFiles["__xui_inbounds_json__"];
  const panelAdopt = parsePanelInboundsJson(panel);
  if (panelAdopt?.length) adoption.panelInboundAdoptions = panelAdopt;
  return adoption;
}

export function mergeImportedSecrets(a: Partial<RelayPairSecrets>, b: Partial<RelayPairSecrets>): RelayPairSecrets {
  const m = { ...a, ...b };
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
  };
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
          linksB64Lines: Array.isArray(u.links) ? (u.links as string[]).join("\n") : "",
          emails: Array.isArray(u.emails) ? (u.emails as string[]) : [],
          xrayJson: JSON.stringify(u.xray ?? {}),
          singboxJson: JSON.stringify(u.singbox ?? {}),
          clashJson: u.clash != null ? JSON.stringify(u.clash) : null,
        }));
    }
    const wrapped = doc as { users?: Record<string, unknown>[] };
    return (wrapped.users ?? [])
      .filter((u) => typeof u.token === "string" && (u.token as string).length >= 16)
      .map((u) => ({
        displayName: String(u.name ?? "user"),
        token: u.token as string,
        linksB64Lines: Array.isArray(u.links) ? (u.links as string[]).join("\n") : "",
        emails: Array.isArray(u.emails) ? (u.emails as string[]) : [],
        xrayJson: JSON.stringify(u.xray ?? {}),
        singboxJson: JSON.stringify(u.singbox ?? {}),
        clashJson: u.clash != null ? JSON.stringify(u.clash) : null,
      }));
  } catch {
    return [];
  }
}