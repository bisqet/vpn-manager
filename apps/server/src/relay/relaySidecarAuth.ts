import { createHash } from "node:crypto";
import {
  compileEffectiveExitRouting,
  normalizeDomainSuffix,
  type EffectiveExitRouting,
  type HopRoutingProfile,
} from "./chainRoutingCompile";
import { normalizeVlessUuid } from "./relayPanelClientMerge";
import { requireHy2ObfsSecrets, requireTuicTlsPaths } from "./relayRenderGuards";
import { portOnSide, portOnSideOptional, statsPort, type RelayRenderContext } from "./relayRenderContext";
import { deriveRelayStatsSecret, RELAY_STATS_PORTS } from "./relayStatsConfig";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import { RU_HUB_SOCKS_PORT } from "./xrayTieredBackbone/constants";
import { mergeSingboxOnChainObservabilityLog } from "../observability/onChainLogConfig";
import {
  allocatedRealitySniOptional,
  legacyDirectRealitySni,
} from "./sni443/resolveSni";
import { singboxSni443AlternateRenderInput, sni443TcpPurposeKey } from "./sni443/sni443ListenPorts";

export type ExitSidecarSlot = "hy2" | "hy2b" | "tuic" | "vision" | "selfsteal" | "xrayExit";

const LEGACY_EXIT_SIDECAR_DIRS: Record<ExitSidecarSlot, string> = {
  hy2: "/opt/vpn-manager/test-hy2",
  hy2b: "/opt/vpn-manager/test-hy2-b",
  tuic: "/opt/vpn-manager/test-tuic",
  vision: "/opt/vpn-manager/test-vless-vision",
  selfsteal: "/opt/vpn-manager/test-selfsteal",
  xrayExit: "/opt/vpn-manager/test-xray-exit",
};

const ISOLATED_EXIT_SIDECAR_SUBDIR: Record<ExitSidecarSlot, string> = {
  hy2: "hy2",
  hy2b: "hy2-b",
  tuic: "tuic",
  vision: "vless-vision",
  selfsteal: "selfsteal",
  xrayExit: "xray-exit",
};

export function exitSidecarDir(ctx: RelayRenderContext | undefined, slot: ExitSidecarSlot): string {
  if (!ctx) return LEGACY_EXIT_SIDECAR_DIRS[slot];
  return `${ctx.exit.exitSidecarsDir}/${ISOLATED_EXIT_SIDECAR_SUBDIR[slot]}`;
}

export function exitSidecarConfigPath(
  ctx: RelayRenderContext | undefined,
  slot: ExitSidecarSlot,
  ext: "yaml" | "json",
): string {
  return `${exitSidecarDir(ctx, slot)}/config.${ext}`;
}

function exitClientPort(ctx: RelayRenderContext | undefined, purpose: string, legacyPort: number): number {
  return ctx ? portOnSide(ctx, "exit", purpose) : legacyPort;
}

function ruHubSocksPort(ctx: RelayRenderContext | undefined): number {
  return ctx ? portOnSide(ctx, "exit", "bb_ru_hub_socks") : RU_HUB_SOCKS_PORT;
}

function statsListen(ctx: RelayRenderContext | undefined, key: Parameters<typeof statsPort>[1], legacy: number): number {
  return ctx ? statsPort(ctx, key) : legacy;
}

/** Deterministic per pair; derived from encrypted sync key, not shipped in the public repo. */
export function sidecarLockCredentials(syncKey: string): {
  hy2User: string;
  hy2Pass: string;
  tuicUuid: string;
  tuicPass: string;
} {
  const hy2Pass = createHash("sha256").update(`${syncKey}:hy2-lock-v1`).digest("base64url").slice(0, 32);
  const tuicPass = createHash("sha256").update(`${syncKey}:tuic-lock-v1`).digest("base64url").slice(0, 32);
  const raw = createHash("sha256").update(`${syncKey}:tuic-uuid-v1`).digest().subarray(0, 16);
  raw[6] = (raw[6]! & 0x0f) | 0x40;
  raw[8] = (raw[8]! & 0x3f) | 0x80;
  const hex = Buffer.from(raw).toString("hex");
  const tuicUuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  return { hy2User: "_vpnmgr_locked", hy2Pass, tuicUuid, tuicPass };
}

export type SidecarSubscriber = {
  token: string;
  disabled: boolean;
};

function exitRoutingActive(exitRouting?: EffectiveExitRouting | null): boolean {
  if (!exitRouting) return false;
  return (
    exitRouting.rules.length > 0 ||
    exitRouting.defaultAction === "block" ||
    exitRouting.defaultAction === "ru_exit"
  );
}

function effectiveRoutingNeedsRuExitOutbound(exitRouting?: EffectiveExitRouting | null): boolean {
  if (!exitRouting) return false;
  return (
    exitRouting.defaultAction === "ru_exit" ||
    exitRouting.rules.some((r) => r.action === "ru_exit")
  );
}

function singboxOutboundForEffectiveAction(action: EffectiveExitRouting["rules"][number]["action"]): string {
  if (action === "block") return "block";
  if (action === "ru_exit") return "ru-exit";
  return "direct";
}

function exitHy2AclLines(exitRouting?: EffectiveExitRouting | null): string[] {
  if (!exitRouting) return [];
  const lines: string[] = [];
  for (const rule of exitRouting.rules) {
    if (rule.matchKind === "domain") {
      const suffix = normalizeDomainSuffix(rule.matchValue);
      if (rule.action === "block") {
        lines.push(`reject(suffix:${suffix})`);
      } else if (rule.action === "ru_exit") {
        lines.push(`ruexit(suffix:${suffix})`);
      } else {
        lines.push(`direct(suffix:${suffix})`);
      }
    } else if (rule.action === "block") {
      lines.push(`reject(${rule.matchValue})`);
    } else if (rule.action === "ru_exit") {
      lines.push(`ruexit(${rule.matchValue})`);
    } else {
      lines.push(`direct(${rule.matchValue})`);
    }
  }
  if (exitRouting.defaultAction === "block") {
    lines.push("reject(all)");
  } else if (exitRouting.defaultAction === "ru_exit") {
    lines.push("ruexit(all)");
  }
  return lines;
}

function exitSingboxRouteRules(exitRouting?: EffectiveExitRouting | null): Record<string, unknown>[] {
  if (!exitRoutingActive(exitRouting)) return [];
  const rules: Record<string, unknown>[] = [{ action: "sniff" }];
  for (const rule of exitRouting!.rules) {
    if (rule.matchKind === "domain") {
      const suffix = normalizeDomainSuffix(rule.matchValue);
      if (rule.action === "block") {
        rules.push({ domain_suffix: [suffix], action: "reject" });
      } else {
        rules.push({
          domain_suffix: [suffix],
          outbound: singboxOutboundForEffectiveAction(rule.action),
        });
      }
    } else if (rule.action === "block") {
      rules.push({ ip_cidr: [rule.matchValue], action: "reject" });
    } else {
      rules.push({
        ip_cidr: [rule.matchValue],
        outbound: singboxOutboundForEffectiveAction(rule.action),
      });
    }
  }
  if (exitRouting!.defaultAction === "block") {
    rules.push({ action: "reject" });
  }
  return rules;
}

function exitSingboxRouteFinal(exitRouting?: EffectiveExitRouting | null): string {
  if (!exitRouting) return "direct";
  if (exitRouting.defaultAction === "ru_exit") return "ru-exit";
  if (exitRouting.defaultAction === "block") return "direct";
  return "direct";
}

function singboxOutboundsForEffective(
  exitRouting?: EffectiveExitRouting | null,
  ruSocksPort?: number,
): { type: string; tag: string; server?: string; server_port?: number }[] {
  const outbounds: { type: string; tag: string; server?: string; server_port?: number }[] = [
    { type: "direct", tag: "direct" },
  ];
  if (effectiveRoutingNeedsRuExitOutbound(exitRouting) && ruSocksPort) {
    outbounds.push({
      type: "socks",
      tag: "ru-exit",
      server: "127.0.0.1",
      server_port: ruSocksPort,
    });
  }
  return outbounds;
}

function exitXrayRoutingRules(exitRouting?: EffectiveExitRouting | null): Record<string, unknown>[] {
  const extra: Record<string, unknown>[] = [];
  if (!exitRouting) return extra;
  for (const rule of exitRouting.rules) {
    const outboundTag =
      rule.action === "block" ? "blocked" : rule.action === "ru_exit" ? "ru-exit" : "direct";
    if (rule.matchKind === "domain") {
      extra.push({
        type: "field",
        domain: [`domain:${normalizeDomainSuffix(rule.matchValue)}`],
        outboundTag,
      });
    } else {
      extra.push({ type: "field", ip: [rule.matchValue], outboundTag });
    }
  }
  if (exitRouting.defaultAction === "block") {
    extra.push({ type: "field", network: "tcp,udp", outboundTag: "blocked" });
  } else if (exitRouting.defaultAction === "ru_exit") {
    extra.push({ type: "field", network: "tcp,udp", outboundTag: "ru-exit" });
  }
  return extra;
}

export function hy2UserpassMap(subscribers: SidecarSubscriber[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const s of subscribers) {
    if (s.disabled) continue;
    map[s.token] = s.token;
  }
  return map;
}

/** Docker e2e has no xray socks on 10881 — hysteria must not depend on ruexit outbound. */
function hy2YamlForDockerE2e(yaml: string): string {
  const directOnly = yaml.replace(
    /outbounds:[\s\S]*$/m,
    `outbounds:
  - name: direct
    type: direct
acl:
  inline:
    - direct(all)
`,
  );
  if (directOnly.includes("\ntls:")) return directOnly;
  return `${directOnly}tls:
  cert: /opt/vpn-manager/test-hy2/tls.crt
  key: /opt/vpn-manager/test-hy2/tls.key
`;
}

export function renderHy2ServerYaml(input: {
  listenPort: number;
  obfsPassword: string;
  subscribers: SidecarSubscriber[];
  ruSocksPort: number;
  tlsCertPath?: string;
  tlsKeyPath?: string;
  /** Optional local geoip.dat path; omitted by default so hysteria never attempts external geoip.dat downloads on startup. */
  geoipPath?: string;
  /** When no enabled subscribers, derive non-published lock userpass from this. */
  lockSeed?: string;
  /** Optional localhost-only Hysteria2 trafficStats HTTP API. */
  trafficStats?: { listen: string; secret: string };
  exitRouting?: EffectiveExitRouting | null;
}): string {
  const userpass = hy2UserpassMap(input.subscribers);
  if (Object.keys(userpass).length === 0) {
    if (!input.lockSeed) {
      throw new Error("relay render: hy2 userpass empty but lockSeed (subscriptionSyncKey) missing");
    }
    const lock = sidecarLockCredentials(input.lockSeed);
    userpass[lock.hy2User] = lock.hy2Pass;
  }
  const lines = Object.entries(userpass).map(([u, p]) => `    ${u}: ${p}`);
  const userpassBody = lines.join("\n");
  const routingAcl = exitHy2AclLines(input.exitRouting);
  const defaultAcl = [
    "ruexit(suffix:ru)",
    "ruexit(suffix:rf)",
    ...(input.geoipPath ? ["ruexit(geoip:ru)"] : []),
    "direct(all)",
  ];
  const aclInline = [...routingAcl, ...defaultAcl].map((line) => `    - ${line}`).join("\n");
  const sniffBlock = exitRoutingActive(input.exitRouting)
    ? `sniff:
  enable: true
  timeout: 2s
  rewriteDomain: false
`
    : "";
  return `listen: :${input.listenPort}
quic:
  maxIdleTimeout: 60s
  disablePathMTUDiscovery: true
obfs:
  type: salamander
  salamander:
    password: ${input.obfsPassword}
auth:
  type: userpass
  userpass:
${userpassBody}
${sniffBlock}${input.trafficStats ? `trafficStats:\n  listen: ${input.trafficStats.listen}\n  secret: ${input.trafficStats.secret}\n` : ""}
outbounds:
  - name: ruexit
    type: socks5
    socks5:
      addr: 127.0.0.1:${input.ruSocksPort}
  - name: direct
    type: direct
acl:${input.geoipPath ? `\n  geoip: ${input.geoipPath}` : ""}
  inline:
${aclInline}
${input.tlsCertPath && input.tlsKeyPath ? `tls:\n  cert: ${input.tlsCertPath}\n  key: ${input.tlsKeyPath}\n` : ""}`;
}

export function renderTuicSingboxConfig(input: {
  listenPort: number;
  tlsName: string;
  certPath: string;
  keyPath: string;
  subscribers: SidecarSubscriber[];
  lockSeed?: string;
  clashApi?: { listen: string; secret: string };
  v2rayApi?: { listen: string };
  exitRouting?: EffectiveExitRouting | null;
  ruSocksPort?: number;
}): string {
  let users = input.subscribers
    .filter((s) => !s.disabled)
    .map((s) => {
      const uuid = normalizeVlessUuid(s.token);
      return { name: s.token, uuid, password: s.token };
    });
  if (users.length === 0) {
    if (!input.lockSeed) {
      throw new Error("relay render: tuic users empty but lockSeed (subscriptionSyncKey) missing");
    }
    const lock = sidecarLockCredentials(input.lockSeed);
    users = [{ name: lock.hy2User, uuid: lock.tuicUuid, password: lock.tuicPass }];
  }
  const experimental: Record<string, unknown> = {};
  if (input.clashApi) {
    experimental.clash_api = {
      external_controller: input.clashApi.listen,
      secret: input.clashApi.secret,
    };
  }
  if (input.v2rayApi) {
    experimental.v2ray_api = {
      listen: input.v2rayApi.listen,
      stats: {
        enabled: true,
        users: users.map((u) => u.name),
      },
    };
  }
  const routeRules = exitSingboxRouteRules(input.exitRouting);
  const routeFinal = exitSingboxRouteFinal(input.exitRouting);
  const doc = mergeSingboxOnChainObservabilityLog({
    ...(Object.keys(experimental).length > 0 ? { experimental } : {}),
    inbounds: [
      {
        type: "tuic",
        tag: "tuic-in",
        listen: "::",
        listen_port: input.listenPort,
        users,
        tls: {
          enabled: true,
          server_name: input.tlsName,
          alpn: ["h3"],
          certificate_path: input.certPath,
          key_path: input.keyPath,
        },
      },
    ],
    outbounds: singboxOutboundsForEffective(input.exitRouting, input.ruSocksPort),
    route: routeRules.length > 0 ? { rules: routeRules, final: routeFinal } : { final: routeFinal },
  });
  return JSON.stringify(doc, null, 2);
}

export const DEFAULT_VISION_REALITY_SNI = "yahoo.com";

export function shouldRenderVisionSidecar(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  opts?: { skipVisionSidecar?: boolean },
): boolean {
  if (opts?.skipVisionSidecar) return false;
  if (process.env.RELAY_E2E_LOCAL_XRAY === "1") return false;
  if (config.relayE2eDockerMode === true && process.env.RELAY_E2E_DOCKER_VISION !== "1") return false;
  if (config.adoption) return false;
  const vision = secrets.panelRealityByTag?.["relay-vision"];
  return Boolean(vision?.privateKeyB64 && vision.publicKeyB64 && vision.shortIds[0]);
}

function singboxVlessRealityInbound(input: {
  tag: string;
  listenPort: number;
  serverName: string;
  handshakeServer: string;
  privateKeyB64: string;
  shortIds: string[];
  users: { name: string; uuid: string; flow?: string }[];
}): Record<string, unknown> {
  return {
    type: "vless",
    tag: input.tag,
    listen: "127.0.0.1",
    listen_port: input.listenPort,
    users: input.users.map((u) =>
      u.flow ? { name: u.name, uuid: u.uuid, flow: u.flow } : { name: u.name, uuid: u.uuid },
    ),
    tls: {
      enabled: true,
      server_name: input.serverName,
      reality: {
        enabled: true,
        handshake: {
          server: input.handshakeServer,
          server_port: 443,
        },
        private_key: input.privateKeyB64,
        short_id: input.shortIds,
      },
    },
  };
}

export function renderVlessVisionSingboxConfig(input: {
  listenPort: number;
  serverName: string;
  handshakeServer?: string;
  privateKeyB64: string;
  shortIds: string[];
  subscribers: SidecarSubscriber[];
  lockSeed?: string;
  tcpReality?: {
    listenPort: number;
    serverName: string;
    handshakeServer?: string;
    privateKeyB64: string;
    shortIds: string[];
  };
  sni443Alternate?: {
    vision?: { listenPort: number; serverName: string };
    tcpReality?: { listenPort: number; serverName: string };
  };
  clashApi?: { listen: string; secret: string };
  v2rayApi?: { listen: string };
  exitRouting?: EffectiveExitRouting | null;
  ruSocksPort?: number;
}): string {
  let users = input.subscribers
    .filter((s) => !s.disabled)
    .map((s) => ({
      name: s.token,
      uuid: normalizeVlessUuid(s.token),
      flow: "xtls-rprx-vision",
    }));
  if (users.length === 0) {
    if (!input.lockSeed) {
      throw new Error("relay render: vision users empty but lockSeed (subscriptionSyncKey) missing");
    }
    const lock = sidecarLockCredentials(input.lockSeed);
    users = [{ name: lock.hy2User, uuid: lock.tuicUuid, flow: "xtls-rprx-vision" }];
  }
  const visionHandshake = input.handshakeServer ?? input.serverName;
  const inbounds: Record<string, unknown>[] = [
    singboxVlessRealityInbound({
      tag: "vless-vision-in",
      listenPort: input.listenPort,
      serverName: input.serverName,
      handshakeServer: visionHandshake,
      privateKeyB64: input.privateKeyB64,
      shortIds: input.shortIds,
      users,
    }),
  ];
  if (input.sni443Alternate?.vision) {
    const alt = input.sni443Alternate.vision;
    inbounds.push(
      singboxVlessRealityInbound({
        tag: "vless-vision-sni443-in",
        listenPort: alt.listenPort,
        serverName: alt.serverName,
        handshakeServer: alt.serverName,
        privateKeyB64: input.privateKeyB64,
        shortIds: input.shortIds,
        users,
      }),
    );
  }
  if (input.tcpReality) {
    const tcpHandshake = input.tcpReality.handshakeServer ?? input.tcpReality.serverName;
    const plainUsers = users.map((u) => ({ name: u.name, uuid: u.uuid }));
    inbounds.push(
      singboxVlessRealityInbound({
        tag: "tcp-reality-in",
        listenPort: input.tcpReality.listenPort,
        serverName: input.tcpReality.serverName,
        handshakeServer: tcpHandshake,
        privateKeyB64: input.tcpReality.privateKeyB64,
        shortIds: input.tcpReality.shortIds,
        users: plainUsers,
      }),
    );
    if (input.sni443Alternate?.tcpReality) {
      const alt = input.sni443Alternate.tcpReality;
      inbounds.push(
        singboxVlessRealityInbound({
          tag: "tcp-reality-sni443-in",
          listenPort: alt.listenPort,
          serverName: alt.serverName,
          handshakeServer: alt.serverName,
          privateKeyB64: input.tcpReality.privateKeyB64,
          shortIds: input.tcpReality.shortIds,
          users: plainUsers,
        }),
      );
    }
  }
  const experimental: Record<string, unknown> = {};
  if (input.clashApi) {
    experimental.clash_api = {
      external_controller: input.clashApi.listen,
      secret: input.clashApi.secret,
    };
  }
  if (input.v2rayApi) {
    experimental.v2ray_api = {
      listen: input.v2rayApi.listen,
      stats: {
        enabled: true,
        users: users.map((u) => u.name),
      },
    };
  }
  const routeRules = exitSingboxRouteRules(input.exitRouting);
  const routeFinal = exitSingboxRouteFinal(input.exitRouting);
  const doc = mergeSingboxOnChainObservabilityLog({
    ...(Object.keys(experimental).length > 0 ? { experimental } : {}),
    inbounds,
    outbounds: singboxOutboundsForEffective(input.exitRouting, input.ruSocksPort),
    route: routeRules.length > 0 ? { rules: routeRules, final: routeFinal } : { final: routeFinal },
  });
  return JSON.stringify(doc, null, 2);
}

export const DEFAULT_XHTTP_REALITY_SNI = "de.mirror.debcached.net";
export const DEFAULT_TCP_REALITY_SNI = "de.mirror.debcached.net";
export const EXIT_XRAY_CONFIG_PATH = "/opt/vpn-manager/test-xray-exit/config.json";

export function shouldRenderExitXraySidecar(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  opts?: { skipVisionSidecar?: boolean },
): boolean {
  if (opts?.skipVisionSidecar) return false;
  if (process.env.RELAY_E2E_LOCAL_XRAY === "1" || config.relayE2eDockerMode === true) return false;
  if (config.adoption) return false;
  const selfsteal = secrets.panelRealityByTag?.["relay-selfsteal"];
  const xhttpRel = secrets.panelRealityByTag?.["relay-xhttp-reality"];
  const tcpRel = secrets.panelRealityByTag?.["relay-tcp-reality"];
  return Boolean(
    selfsteal?.privateKeyB64 &&
      selfsteal.publicKeyB64 &&
      selfsteal.shortIds[0] &&
      xhttpRel?.privateKeyB64 &&
      xhttpRel.publicKeyB64 &&
      xhttpRel.shortIds[0] &&
      tcpRel?.privateKeyB64 &&
      tcpRel.publicKeyB64 &&
      tcpRel.shortIds[0] &&
      secrets.exitXrayVlessencDecryption?.trim() &&
      secrets.exitXrayVlessencEncryption?.trim(),
  );
}

export function renderExitXraySidecarConfig(input: {
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  certPath: string;
  keyPath: string;
  tlsName: string;
  subscribers: SidecarSubscriber[];
  lockSeed?: string;
  ctx?: RelayRenderContext;
  exitRouting?: EffectiveExitRouting | null;
  ruSocksPort?: number;
}): string {
  const selfsteal = input.secrets.panelRealityByTag!["relay-selfsteal"]!;
  const xhttpRel = input.secrets.panelRealityByTag!["relay-xhttp-reality"]!;
  const decryption = input.secrets.exitXrayVlessencDecryption!.trim();

  let baseClients = input.subscribers
    .filter((s) => !s.disabled)
    .map((s) => ({ id: normalizeVlessUuid(s.token), email: s.token }));
  if (baseClients.length === 0) {
    if (!input.lockSeed) {
      throw new Error("relay render: exit xray clients empty but lockSeed (subscriptionSyncKey) missing");
    }
    const lock = sidecarLockCredentials(input.lockSeed);
    baseClients = [{ id: lock.tuicUuid, email: lock.hy2User }];
  }
  const visionClients = baseClients.map((c) => ({ ...c, flow: "xtls-rprx-vision" }));
  const ctx = input.ctx;
  const xrayStatsPort = statsListen(ctx, "xrayExit", RELAY_STATS_PORTS.xrayExit);
  const h3Port = exitClientPort(ctx, "h3", 17443);
  const selfstealPort = exitClientPort(ctx, "selfsteal", 8443);
  const selfstealCaddyPort = ctx ? portOnSideOptional(ctx, "exit", "selfsteal_caddy") ?? 8444 : 8444;
  const xrealityPort = exitClientPort(ctx, "xreality", 2053);
  const xhttpLegacy = legacyDirectRealitySni(input.config, "xreality");
  const xhttpAlloc = allocatedRealitySniOptional(input.config, "xreality", ctx);
  const xhttpServerNames = [xhttpLegacy];
  const selfstealLegacy = legacyDirectRealitySni(input.config, "selfsteal");
  const selfstealAlloc = allocatedRealitySniOptional(input.config, "selfsteal", ctx);
  const selfstealServerNames = [selfstealLegacy];
  const sniffing = {
    enabled: true,
    destOverride: ["http", "tls", "quic"],
    routeOnly: true,
  };
  const withExitRouting = exitRoutingActive(input.exitRouting);
  const inboundSniff = withExitRouting ? { sniffing } : {};

  const clientInbounds: Record<string, unknown>[] = [
    {
      tag: "xhttp-h3-in",
      listen: "127.0.0.1",
      port: h3Port,
      protocol: "vless",
      settings: {
        clients: baseClients,
        decryption,
      },
      streamSettings: {
        network: "xhttp",
        xhttpSettings: { path: "/live/segments", mode: "auto" },
        security: "tls",
        tlsSettings: {
          alpn: ["h3"],
          certificates: [{ certificateFile: input.certPath, keyFile: input.keyPath }],
        },
      },
      ...inboundSniff,
    },
    {
      tag: "xhttp-selfsteal-in",
      listen: "127.0.0.1",
      port: selfstealPort,
      protocol: "vless",
      settings: {
        clients: visionClients,
        decryption,
      },
      streamSettings: {
        network: "xhttp",
        xhttpSettings: { path: "/api/v2/sync", mode: "stream-one" },
        security: "reality",
        realitySettings: {
          dest: `127.0.0.1:${selfstealCaddyPort}`,
          serverNames: selfstealServerNames,
          privateKey: selfsteal.privateKeyB64,
          shortIds: selfsteal.shortIds,
        },
      },
      ...inboundSniff,
    },
    {
      tag: "xhttp-reality-in",
      listen: "127.0.0.1",
      port: xrealityPort,
      protocol: "vless",
      settings: {
        clients: baseClients,
        decryption: "none",
      },
      streamSettings: {
        network: "xhttp",
        xhttpSettings: { path: "/assets/chunk", mode: "auto" },
        security: "reality",
        realitySettings: {
          dest: `${xhttpLegacy}:443`,
          serverNames: xhttpServerNames,
          privateKey: xhttpRel.privateKeyB64,
          shortIds: xhttpRel.shortIds,
        },
      },
      ...inboundSniff,
    },
  ];

  if (xhttpAlloc && xhttpAlloc !== xhttpLegacy) {
    const altPort = ctx?.allocatedPorts.exit[sni443TcpPurposeKey("xreality")]?.port;
    if (altPort) {
      clientInbounds.push({
        tag: "xhttp-reality-sni443-in",
        listen: "127.0.0.1",
        port: altPort,
        protocol: "vless",
        settings: {
          clients: baseClients,
          decryption: "none",
        },
        streamSettings: {
          network: "xhttp",
          xhttpSettings: { path: "/assets/chunk", mode: "auto" },
          security: "reality",
          realitySettings: {
            dest: `${xhttpAlloc}:443`,
            serverNames: [xhttpAlloc],
            privateKey: xhttpRel.privateKeyB64,
            shortIds: xhttpRel.shortIds,
          },
        },
        ...inboundSniff,
      });
    }
  }
  if (selfstealAlloc && selfstealAlloc !== selfstealLegacy) {
    const altPort = ctx?.allocatedPorts.exit[sni443TcpPurposeKey("selfsteal")]?.port;
    if (altPort) {
      clientInbounds.push({
        tag: "xhttp-selfsteal-sni443-in",
        listen: "127.0.0.1",
        port: altPort,
        protocol: "vless",
        settings: {
          clients: visionClients,
          decryption,
        },
        streamSettings: {
          network: "xhttp",
          xhttpSettings: { path: "/api/v2/sync", mode: "stream-one" },
          security: "reality",
          realitySettings: {
            dest: `127.0.0.1:${selfstealCaddyPort}`,
            serverNames: [selfstealAlloc],
            privateKey: selfsteal.privateKeyB64,
            shortIds: selfsteal.shortIds,
          },
        },
        ...inboundSniff,
      });
    }
  }

  const baseDoc: Record<string, unknown> = {
    log: { loglevel: "warning" },
    stats: {},
    api: {
      tag: "api",
      listen: `127.0.0.1:${xrayStatsPort}`,
      services: ["StatsService"],
    },
    policy: {
      system: {
        statsInboundUplink: true,
        statsInboundDownlink: true,
      },
      levels: {
        "0": {
          statsUserUplink: true,
          statsUserDownlink: true,
          statsUserOnline: true,
        },
      },
    },
    inbounds: clientInbounds,
    outbounds: [
      { tag: "direct", protocol: "freedom" },
      { tag: "block", protocol: "blackhole" },
    ],
  };

  if (withExitRouting) {
    const ruPort = input.ruSocksPort;
    baseDoc.outbounds = [
      { tag: "direct", protocol: "freedom" },
      { tag: "blocked", protocol: "blackhole" },
      ...(effectiveRoutingNeedsRuExitOutbound(input.exitRouting) && ruPort
        ? [
            {
              tag: "ru-exit",
              protocol: "socks",
              settings: { servers: [{ address: "127.0.0.1", port: ruPort }] },
            },
          ]
        : []),
    ];
    baseDoc.routing = {
      domainStrategy: "IPIfNonMatch",
      rules: exitXrayRoutingRules(input.exitRouting),
    };
  }

  return JSON.stringify(baseDoc, null, 2) + "\n";
}

export type SidecarReloadTarget = {
  unit: string;
  configPath: string;
  configSha256: string;
};

function shellQuoteSingle(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function parseSidecarReloadScriptMarkers(stdout: string): {
  restartedUnits: string[];
  skippedUnits: string[];
} {
  const restartedUnits: string[] = [];
  const skippedUnits: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const restarted = /^RESTARTED (.+)$/.exec(trimmed);
    if (restarted) {
      restartedUnits.push(restarted[1]!);
      continue;
    }
    const skipped = /^SKIPPED_MISSING (.+)$/.exec(trimmed);
    if (skipped) {
      skippedUnits.push(skipped[1]!);
    }
  }
  return { restartedUnits, skippedUnits };
}

export function renderSidecarReloadScript(opts?: {
  includeVision?: boolean;
  includeExitXray?: boolean;
  ctx?: RelayRenderContext;
  /** Per-unit restart with applied-sha256 stamp after a successful reload. */
  reloadTargets?: SidecarReloadTarget[];
  /** @deprecated use reloadTargets */
  unitsToRestart?: string[];
}): string {
  if (opts?.reloadTargets) {
    if (opts.reloadTargets.length === 0) {
      return `#!/bin/bash
set -euo pipefail
exit 0
`;
    }
    const restartLines = opts.reloadTargets
      .map((target) => {
        const unitQ = shellQuoteSingle(target.unit);
        const configQ = shellQuoteSingle(target.configPath);
        const stampQ = shellQuoteSingle(`${target.configPath}.applied-sha256`);
        const shaQ = shellQuoteSingle(target.configSha256);
        return `if systemctl cat ${unitQ} >/dev/null 2>&1; then
  if systemctl try-reload-or-restart ${unitQ} || systemctl restart ${unitQ}; then
    printf '%s\\n' ${shaQ} > ${stampQ}
    echo "RESTARTED ${target.unit}"
  else
    echo "systemctl reload failed for ${target.unit}" >&2
    exit 1
  fi
else
  echo "SKIPPED_MISSING ${target.unit}"
fi`;
      })
      .join("\n");
    return `#!/bin/bash
set -euo pipefail
${restartLines}
`;
  }

  const systemd = opts?.ctx?.exit.systemd;
  const defaultUnitList = systemd
    ? [systemd.sidecarHy2, systemd.sidecarHy2b, systemd.sidecarTuic]
    : ["test-hy2.service", "test-hy2-b.service", "test-tuic.service"];
  if (opts?.includeVision) {
    defaultUnitList.push(systemd?.sidecarVision ?? "test-vless-vision.service");
  }
  if (opts?.includeExitXray) {
    defaultUnitList.push(systemd?.sidecarXrayExit ?? "test-xray-exit.service");
  }
  const unitList = opts?.unitsToRestart ?? defaultUnitList;
  if (unitList.length === 0) {
    return `#!/bin/bash
set -euo pipefail
exit 0
`;
  }
  const restartLines = unitList
    .map((unit) => {
      const unitQ = shellQuoteSingle(unit);
      return `if systemctl cat ${unitQ} >/dev/null 2>&1; then
  systemctl try-reload-or-restart ${unitQ} || systemctl restart ${unitQ}
fi`;
    })
    .join("\n");
  return `#!/bin/bash
set -euo pipefail
${restartLines}
`;
}

export function renderExitSidecarAuthFiles(input: {
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  subscribers: SidecarSubscriber[];
  skipVisionSidecar?: boolean;
  ctx?: RelayRenderContext;
  entryRouting?: HopRoutingProfile | null;
  exitRouting?: HopRoutingProfile | null;
}): Record<string, string> {
  const obfs = requireHy2ObfsSecrets(input.secrets, input.config, "hy2");
  const obfsB = requireHy2ObfsSecrets(input.secrets, input.config, "hy2b");
  const tlsName = input.config.sidecarTls?.domain?.trim() || input.config.exitAddresses.tlsName || "relay.example";
  const { certPath, keyPath } = requireTuicTlsPaths(input.secrets, input.config, input.ctx);
  const lockSeed = input.secrets.subscriptionSyncKey;
  const ctx = input.ctx;
  const dockerHy2 = process.env.RELAY_E2E_LOCAL_XRAY === "1" || input.config.relayE2eDockerMode === true;
  const statsSecret = !dockerHy2 && lockSeed ? deriveRelayStatsSecret(lockSeed) : null;
  const ruPort = ruHubSocksPort(ctx);
  const effectiveExitRouting = compileEffectiveExitRouting(
    { entry: input.entryRouting ?? null, exit: input.exitRouting ?? null },
    { ruHubSocksPort: ruPort },
  );
  const hy2 = renderHy2ServerYaml({
    listenPort: exitClientPort(ctx, "hy2", 443),
    obfsPassword: obfs,
    subscribers: input.subscribers,
    ruSocksPort: ruPort,
    tlsCertPath: certPath,
    tlsKeyPath: keyPath,
    lockSeed,
    exitRouting: effectiveExitRouting,
    ...(statsSecret
      ? {
          trafficStats: {
            listen: `127.0.0.1:${statsListen(ctx, "hy2", RELAY_STATS_PORTS.hy2)}`,
            secret: statsSecret,
          },
        }
      : {}),
  });
  const hy2b = renderHy2ServerYaml({
    listenPort: exitClientPort(ctx, "hy2b", 16443),
    obfsPassword: obfsB,
    subscribers: input.subscribers,
    ruSocksPort: ruPort,
    tlsCertPath: certPath,
    tlsKeyPath: keyPath,
    lockSeed,
    exitRouting: effectiveExitRouting,
    ...(statsSecret
      ? {
          trafficStats: {
            listen: `127.0.0.1:${statsListen(ctx, "hy2b", RELAY_STATS_PORTS.hy2b)}`,
            secret: statsSecret,
          },
        }
      : {}),
  });
  const sni443SingboxAlt = singboxSni443AlternateRenderInput(input.config, input.ctx);
  const includeVision =
    shouldRenderVisionSidecar(input.config, input.secrets, {
      skipVisionSidecar: input.skipVisionSidecar,
    }) || Boolean(sni443SingboxAlt?.vision || sni443SingboxAlt?.tcpReality);
  const includeExitXray = shouldRenderExitXraySidecar(input.config, input.secrets, {
    skipVisionSidecar: input.skipVisionSidecar,
  });
  const out: Record<string, string> = {
    [exitSidecarConfigPath(ctx, "hy2", "yaml")]: dockerHy2 ? hy2YamlForDockerE2e(hy2) : hy2,
    [exitSidecarConfigPath(ctx, "hy2b", "yaml")]: dockerHy2 ? hy2YamlForDockerE2e(hy2b) : hy2b,
    [exitSidecarConfigPath(ctx, "tuic", "json")]: renderTuicSingboxConfig({
      listenPort: exitClientPort(ctx, "tuic", 15831),
      tlsName,
      certPath,
      keyPath,
      subscribers: input.subscribers,
      lockSeed,
      exitRouting: effectiveExitRouting,
      ruSocksPort: ruPort,
      ...(statsSecret
        ? {
            clashApi: {
              listen: `127.0.0.1:${statsListen(ctx, "singboxTuic", RELAY_STATS_PORTS.singboxTuic)}`,
              secret: statsSecret,
            },
            v2rayApi: {
              listen: `127.0.0.1:${statsListen(ctx, "singboxTuicV2ray", RELAY_STATS_PORTS.singboxTuicV2ray)}`,
            },
          }
        : {}),
    }),
    [ctx ? `/usr/local/sbin/vpn-relay-reload-sidecars-${ctx.pairNs}.sh` : "/usr/local/sbin/vpn-relay-reload-sidecars.sh"]:
      renderSidecarReloadScript({ includeVision, includeExitXray, ctx }),
  };
  if (includeVision) {
    const vision = input.secrets.panelRealityByTag!["relay-vision"]!;
    const tcpRel = input.secrets.panelRealityByTag?.["relay-tcp-reality"];
    const visionLegacy = legacyDirectRealitySni(input.config, "vision");
    const tcpLegacy = legacyDirectRealitySni(input.config, "yahoo");
    const legacyYahooListenPort = ctx ? portOnSideOptional(ctx, "exit", "yahoo") : null;
    const legacyVisionListenPort = ctx ? portOnSideOptional(ctx, "exit", "vision") : null;
    const skipLegacyYahooInbound = ctx != null && legacyYahooListenPort == null;
    out[exitSidecarConfigPath(ctx, "vision", "json")] = renderVlessVisionSingboxConfig({
      listenPort: legacyVisionListenPort ?? exitClientPort(ctx, "vision", 9443),
      serverName: visionLegacy,
      privateKeyB64: vision.privateKeyB64,
      shortIds: vision.shortIds,
      subscribers: input.subscribers,
      lockSeed,
      exitRouting: effectiveExitRouting,
      ruSocksPort: ruPort,
      sni443Alternate: singboxSni443AlternateRenderInput(input.config, ctx),
      tcpReality:
        !skipLegacyYahooInbound && tcpRel?.privateKeyB64 && tcpRel.shortIds[0]
          ? {
              listenPort: legacyYahooListenPort ?? exitClientPort(ctx, "yahoo", 51468),
              serverName: tcpLegacy,
              privateKeyB64: tcpRel.privateKeyB64,
              shortIds: tcpRel.shortIds,
            }
          : undefined,
      ...(statsSecret
        ? {
            clashApi: {
              listen: `127.0.0.1:${statsListen(ctx, "singboxVision", RELAY_STATS_PORTS.singboxVision)}`,
              secret: statsSecret,
            },
            v2rayApi: {
              listen: `127.0.0.1:${statsListen(ctx, "singboxVisionV2ray", RELAY_STATS_PORTS.singboxVisionV2ray)}`,
            },
          }
        : {}),
    });
  }
  if (includeExitXray) {
    const xrayPath = exitSidecarConfigPath(ctx, "xrayExit", "json");
    out[xrayPath] = renderExitXraySidecarConfig({
      config: input.config,
      secrets: input.secrets,
      certPath,
      keyPath,
      tlsName,
      subscribers: input.subscribers,
      lockSeed,
      ctx,
      exitRouting: effectiveExitRouting,
      ruSocksPort: ruPort,
    });
  }
  return out;
}