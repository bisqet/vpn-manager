import type { Database } from "bun:sqlite";
import { listUserChainRelayArtifactSources } from "../db/relaySubscriberSecrets";
import { getVpnUserWithTokenBySubscriptionToken } from "../db/vpnUserTokens";
import { decryptRelaySecrets } from "../relay/relaySecretsCrypto";
import { buildRelaySubscriberArtifacts, buildXrayLeastLoadBalancer } from "../relay/relayExitSubscriptionBuild";
import { enrichRelaySubscriberArtifacts } from "../relay/relaySubscriberRealityEnrich";
import {
  applyChainRoutingToClash,
  applyChainRoutingToSingbox,
  applyChainRoutingToXray,
  hopRoutingHasSubscriptionEffect,
  loadChainRouting,
  type HopRoutingProfile,
} from "../relay/chainRoutingCompile";
import { patchClashRuDirect, patchSingboxRuDirect, patchXrayRuDirect } from "../relay/routingPatch";
import { encodeSubTxtBody } from "../relay/subscriptionBuild";
import {
  pickSubscriptionFormat,
  SUBSCRIPTION_FORMAT_FILES,
  type SubscriptionFormat,
} from "../relay/subscriptionUa";
import {
  applyThroneSubscriptionRoutingHeader,
  buildThroneRouteProfile,
} from "../relay/throneSubscriptionRouting";
import {
  loadChainEnabledRelayProfileKinds,
  resolveEffectiveRelayProfileKinds,
} from "../relay/chainEnabledRelayProfiles";
import { relayPairConfigSchema, type RelayPairConfig } from "../relay/types";
import { userLimitBlockReason } from "./userLimitEnforcement";

export type UnifiedSubscriptionFormat = SubscriptionFormat | "raw" | "throne-routing";

export type RenderedUnifiedSubscription = {
  format: UnifiedSubscriptionFormat;
  contentType: string;
  body: string;
  headers: Record<string, string>;
  profileCount: number;
  chainCount: number;
};

export function resolveUnifiedFormat(
  userAgent: string | null | undefined,
  formatParam: string | null | undefined,
): UnifiedSubscriptionFormat {
  const normalized = (formatParam ?? "").trim().toLowerCase();
  if (normalized === "raw") return "raw";
  if (normalized === "base64" || normalized === "b64" || normalized === "sub" || normalized === "links" || normalized === "v2rayn") {
    return "b64";
  }
  if (normalized === "clash" || normalized === "yaml") return "clash";
  if (normalized === "singbox" || normalized === "sing-box") return "singbox";
  if (normalized === "hiddify") return "hiddify";
  if (normalized === "xray" || normalized === "json") return "json";
  if (normalized === "throne-routing") return "throne-routing";
  return pickSubscriptionFormat(userAgent);
}

function uniqueChainPrefix(baseName: string, used: Set<string>): string {
  const trimmed = baseName.trim() || "Chain";
  if (!used.has(trimmed)) {
    used.add(trimmed);
    return trimmed;
  }
  let n = 2;
  while (used.has(`${trimmed} #${n}`)) {
    n += 1;
  }
  const candidate = `${trimmed} #${n}`;
  used.add(candidate);
  return candidate;
}

function chainTagSlug(chainId: number, idx: number): string {
  return `c${chainId}_${idx + 1}`;
}

function decodePlainShareLines(b64: string): string[] {
  if (!b64.trim()) return [];
  try {
    const plain = Buffer.from(b64.trim(), "base64").toString("utf8");
    return plain
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && l.includes("://"));
  } catch {
    return [];
  }
}

function ensureUniqueProxyName(name: string, used: Set<string>): string {
  const base = name.trim() || "Proxy";
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let n = 2;
  while (used.has(`${base} (${n})`)) {
    n += 1;
  }
  const unique = `${base} (${n})`;
  used.add(unique);
  return unique;
}

export async function renderUnifiedUserSubscription(input: {
  db: Database;
  masterKey: Uint8Array;
  token: string;
  userAgent?: string | null;
  formatParam?: string | null;
}): Promise<RenderedUnifiedSubscription | null> {
  const { db, masterKey, token } = input;
  const user = getVpnUserWithTokenBySubscriptionToken(db, token);

  if (!user || user.enabled !== 1) {
    return null;
  }
  if (userLimitBlockReason(user) !== null) {
    return null;
  }

  const rows = listUserChainRelayArtifactSources(db, user.id);

  const usedPrefixes = new Set<string>();
  const usedClashNames = new Set<string>();

  const allShareLines: string[] = [];
  const allClashProxies: Record<string, unknown>[] = [];
  const allSingboxOutbounds: Record<string, unknown>[] = [];
  const allSingboxProxyTags: string[] = [];
  const allHiddifyOutbounds: Record<string, unknown>[] = [];
  const allHiddifyProxyTags: string[] = [];
  const allXrayOutbounds: Record<string, unknown>[] = [];
  const allXrayProxyTags: string[] = [];

  let totalUpload = 0;
  let totalDownload = 0;
  let totalTraffic = 0;
  let maxExpire = 0;
  let includedChains = 0;
  let primaryEntryRouting: HopRoutingProfile | null = null;

  for (let idx = 0; idx < rows.length; idx++) {
    const row = rows[idx]!;
    if (row.sub_disabled === 1) continue;
    if (row.pair_stopped_at) continue;

    totalUpload += row.sub_traffic_upload ?? 0;
    totalDownload += row.sub_traffic_download ?? 0;
    totalTraffic += row.sub_traffic_total ?? 0;
    if ((row.sub_traffic_expire ?? 0) > maxExpire) {
      maxExpire = row.sub_traffic_expire ?? 0;
    }

    if (
      row.pair_id &&
      row.pair_config_json &&
      row.pair_secrets_ciphertext &&
      row.pair_secrets_nonce &&
      row.sub_token
    ) {
      const parsedConfig = relayPairConfigSchema.parse(JSON.parse(row.pair_config_json));
      const secrets = await decryptRelaySecrets(
        masterKey,
        row.pair_secrets_ciphertext,
        row.pair_secrets_nonce,
      );
      const rawPrefix =
        parsedConfig.profileNamePrefix?.trim() || row.chain_name.trim() || row.pair_name?.trim() || `Chain ${row.chain_id}`;
      const chainPrefix = uniqueChainPrefix(rawPrefix, usedPrefixes);
      const configWithPrefix: RelayPairConfig = {
        ...parsedConfig,
        profileNamePrefix: chainPrefix,
      };

      const storedKinds = loadChainEnabledRelayProfileKinds(db, row.chain_id);
      const profileKindFilter = resolveEffectiveRelayProfileKinds({
        stored: storedKinds,
        config: configWithPrefix,
        secrets,
      });
      const subscriberInput = {
        displayName: user.name,
        token: row.sub_token,
        profileKindFilter,
      };
      const built = enrichRelaySubscriberArtifacts(
        configWithPrefix,
        secrets,
        subscriberInput,
        buildRelaySubscriberArtifacts(configWithPrefix, secrets, subscriberInput),
        { db, pairId: row.pair_id },
      );

      const lines = decodePlainShareLines(built.linksB64Lines);
      allShareLines.push(...lines);
      includedChains += 1;
      if (primaryEntryRouting === null) {
        const candidate = loadChainRouting(db, row.chain_id).entry;
        if (hopRoutingHasSubscriptionEffect(candidate)) {
          primaryEntryRouting = candidate;
        }
      }

      const clashProxies = (built.clash.proxies as Record<string, unknown>[] | undefined) ?? [];
      for (const proxy of clashProxies) {
        const cloned = structuredClone(proxy);
        cloned.name = ensureUniqueProxyName(String(cloned.name ?? chainPrefix), usedClashNames);
        allClashProxies.push(cloned);
      }

      const tagPrefix = chainTagSlug(row.chain_id, idx);

      const sbOutbounds = (built.singbox.outbounds as Record<string, unknown>[] | undefined) ?? [];
      for (const ob of sbOutbounds) {
        const type = String(ob.type ?? "");
        const tag = String(ob.tag ?? "");
        if (type === "direct" || type === "urltest" || type === "selector" || type === "block" || tag === "direct" || tag === "auto") {
          continue;
        }
        const cloned = structuredClone(ob);
        const newTag = `${tagPrefix}-${tag || type}`;
        cloned.tag = newTag;
        allSingboxOutbounds.push(cloned);
        allSingboxProxyTags.push(newTag);
      }

      const hdOutbounds = ((built.hiddify ?? built.singbox).outbounds as Record<string, unknown>[] | undefined) ?? [];
      for (const ob of hdOutbounds) {
        const type = String(ob.type ?? "");
        const tag = String(ob.tag ?? "");
        if (type === "direct" || type === "urltest" || type === "selector" || type === "block" || tag === "direct" || tag === "auto" || tag === "select") {
          continue;
        }
        const cloned = structuredClone(ob);
        const newTag = `${tagPrefix}-${tag || type}`;
        cloned.tag = newTag;
        allHiddifyOutbounds.push(cloned);
        allHiddifyProxyTags.push(newTag);
      }

      const xrOutbounds = (built.xray.outbounds as Record<string, unknown>[] | undefined) ?? [];
      for (const ob of xrOutbounds) {
        const protocol = String(ob.protocol ?? "");
        const tag = String(ob.tag ?? "");
        if (protocol === "freedom" || protocol === "blackhole" || tag === "direct") {
          continue;
        }
        const cloned = structuredClone(ob);
        const newTag = `${tagPrefix}-${tag || protocol}`;
        cloned.tag = newTag;
        allXrayOutbounds.push(cloned);
        allXrayProxyTags.push(newTag);
      }
    } else if (row.sub_links_b64 && !row.pair_stopped_at) {
      const lines = decodePlainShareLines(row.sub_links_b64);
      if (lines.length > 0) {
        allShareLines.push(...lines);
        includedChains += 1;
      }
    }
  }

  const effectiveUpload = Math.max(user.upload_bytes ?? 0, totalUpload);
  const effectiveDownload = Math.max(user.download_bytes ?? 0, totalDownload);
  const effectiveTotal =
    (user.traffic_limit_bytes ?? 0) > 0 ? user.traffic_limit_bytes : totalTraffic;
  const effectiveExpire = (user.expire_at ?? 0) > 0 ? user.expire_at : maxExpire;

  const format = resolveUnifiedFormat(input.userAgent, input.formatParam);
  const titleB64 = Buffer.from(user.name, "utf8").toString("base64");
  const headers: Record<string, string> = {
    "Profile-Title": `base64:${titleB64}`,
    "Subscription-Userinfo": `upload=${effectiveUpload}; download=${effectiveDownload}; total=${effectiveTotal}; expire=${effectiveExpire}`,
    "Profile-Update-Interval": "12",
    "Cache-Control": "no-store",
    Vary: "User-Agent",
  };

  applyThroneSubscriptionRoutingHeader(headers, input.userAgent, includedChains);

  if (format === "throne-routing") {
    const profile = buildThroneRouteProfile();
    return {
      format,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify(profile),
      headers,
      profileCount: allShareLines.length,
      chainCount: includedChains,
    };
  }

  if (format === "raw") {
    const body = allShareLines.length > 0 ? `${allShareLines.join("\n")}\n` : "";
    return {
      format,
      contentType: "text/plain; charset=utf-8",
      body,
      headers,
      profileCount: allShareLines.length,
      chainCount: includedChains,
    };
  }

  const b64LinkListResult = (): RenderedUnifiedSubscription => ({
    format: "b64",
    contentType: SUBSCRIPTION_FORMAT_FILES.b64.contentType,
    body: encodeSubTxtBody(allShareLines.join("\n")),
    headers,
    profileCount: allShareLines.length,
    chainCount: includedChains,
  });

  if (format === "b64") {
    return b64LinkListResult();
  }

  if (format === "clash") {
    if (allClashProxies.length === 0) {
      return b64LinkListResult();
    }
    const proxyNames = allClashProxies.map((p) => String(p.name));
    let clashDoc = patchClashRuDirect({
      dns: { enable: true, nameserver: ["1.1.1.1"] },
      rules: [proxyNames.length > 0 ? "MATCH,select" : "MATCH,DIRECT"],
      proxies: allClashProxies,
      "proxy-groups":
        proxyNames.length > 0
          ? [
              {
                name: "select",
                type: "select",
                proxies: ["auto", ...proxyNames],
              },
              {
                name: "auto",
                type: "url-test",
                proxies: proxyNames,
                url: "http://www.gstatic.com/generate_204",
                interval: 300,
                tolerance: 150,
              },
            ]
          : [],
    }) as Record<string, unknown>;
    if (primaryEntryRouting) {
      clashDoc = applyChainRoutingToClash(clashDoc, primaryEntryRouting);
    }
    return {
      format,
      contentType: SUBSCRIPTION_FORMAT_FILES.clash.contentType,
      body: JSON.stringify(clashDoc, null, 2),
      headers,
      profileCount: allClashProxies.length,
      chainCount: includedChains,
    };
  }

  if (format === "singbox" || format === "hiddify") {
    const useHiddify = format === "hiddify";
    const srcOutbounds = useHiddify ? allHiddifyOutbounds : allSingboxOutbounds;
    const srcProxyTags = useHiddify ? allHiddifyProxyTags : allSingboxProxyTags;
    if (srcProxyTags.length === 0) {
      return b64LinkListResult();
    }
    const outbounds: Record<string, unknown>[] = [];
    if (srcProxyTags.length > 0) {
      outbounds.push(
        {
          type: "selector",
          tag: "select",
          outbounds: ["auto", ...srcProxyTags],
          default: "auto",
        },
        {
          type: "urltest",
          tag: "auto",
          outbounds: srcProxyTags,
          url: "https://www.google.com/generate_204",
          interval: "3m",
          tolerance: 150,
          interrupt_exist_connections: false,
        },
      );
    }
    outbounds.push(...srcOutbounds, { type: "direct", tag: "direct" });
    let singboxDoc = patchSingboxRuDirect({
      dns: { servers: [{ tag: "local", address: "1.1.1.1" }], rules: [] },
      outbounds,
      route: { rules: [], final: srcProxyTags.length > 0 ? "select" : "direct" },
    }) as Record<string, unknown>;
    if (primaryEntryRouting) {
      singboxDoc = applyChainRoutingToSingbox(singboxDoc, primaryEntryRouting);
    }
    return {
      format,
      contentType: SUBSCRIPTION_FORMAT_FILES[format].contentType,
      body: JSON.stringify(singboxDoc, null, 2),
      headers,
      profileCount: srcProxyTags.length,
      chainCount: includedChains,
    };
  }


  // format === "json" (Xray)
  if (allXrayProxyTags.length === 0) {
    return b64LinkListResult();
  }

  const xrayOutbounds: Record<string, unknown>[] = [
    ...allXrayOutbounds,
    { tag: "direct", protocol: "freedom" },
  ];
  let xrayDoc = patchXrayRuDirect({
    log: {},
    dns: { servers: [{ address: "1.1.1.1" }] },
    inbounds: [{ tag: "socks-in", port: 10808, listen: "127.0.0.1", protocol: "socks" }],
    outbounds: xrayOutbounds,
    routing:
      allXrayProxyTags.length > 0
        ? {
            balancers: [buildXrayLeastLoadBalancer(allXrayProxyTags)],
            rules: [{ type: "field", network: "tcp,udp", balancerTag: "auto" }],
          }
        : { rules: [] },
    observatory:
      allXrayProxyTags.length > 0
        ? {
            subjectSelector: allXrayProxyTags,
            probeUrl: "https://www.google.com/generate_204",
            probeInterval: "30s",
          }
        : undefined,
  }) as Record<string, unknown>;
  if (primaryEntryRouting) {
    xrayDoc = applyChainRoutingToXray(xrayDoc, primaryEntryRouting);
  }

  return {
    format,
    contentType: SUBSCRIPTION_FORMAT_FILES.json.contentType,
    body: JSON.stringify([xrayDoc], null, 2),
    headers,
    profileCount: allXrayProxyTags.length,
    chainCount: includedChains,
  };
}