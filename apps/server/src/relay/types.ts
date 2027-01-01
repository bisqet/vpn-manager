import { z } from "zod";
import { cdnFallbackEndpointSchema } from "./cdnFallback/schema";
import { legacyConversionSchema } from "./legacyConversion/schema";
import {
  pairAllocatedPortRefSchema,
  pairAllocatedPortsSchema,
  type PairAllocatedPortRef,
  type PairAllocatedPorts,
} from "./pairAllocatedPortsSchema";

export {
  pairAllocatedPortRefSchema,
  pairAllocatedPortsSchema,
  type PairAllocatedPortRef,
  type PairAllocatedPorts,
};

/** Public addressing for one relay side (entry or exit). */
export const relayNodeAddressesSchema = z.object({
  ipv4: z.string().min(1),
  ipv6: z.string().optional(),
  /** WAN interface name on exit (for NAT script), e.g. ens3 */
  wanInterface: z.string().optional(),
  /** Hostname used in TLS/SNI when applicable */
  tlsName: z.string().optional(),
});

export type RelayNodeAddresses = z.infer<typeof relayNodeAddressesSchema>;

export const relayReservedPortsSchema = z.object({
  /** TCP ports that must not be bound by relay on entry (e.g. 80, 443) */
  entryReservedTcp: z.array(z.number().int().positive()).default([80, 443]),
  /** Public subscription HTTPS port on entry (nginx), default 8443 */
  subscriptionHttpsPort: z.number().int().positive().default(8443),
});

export type RelayReservedPorts = z.infer<typeof relayReservedPortsSchema>;

export const ratholeServiceDefSchema = z.object({
  name: z.string().min(1),
  protocol: z.enum(["tcp", "udp"]),
  exitLocalHost: z.string().default("127.0.0.1"),
  exitLocalPort: z.number().int().positive(),
  entryBindHost: z.string().default("0.0.0.0"),
  entryBindPort: z.number().int().positive(),
});

export type RatholeServiceDef = z.infer<typeof ratholeServiceDefSchema>;

export const relayBackboneParamsSchema = z.object({
  ratholeControlPort: z.number().int().positive().default(24680),
  wireguardPort: z.number().int().positive().default(24681),
  entryWgAddress: z.string().default("10.67.67.1/24"),
  exitWgAddress: z.string().default("10.67.67.2/24"),
  mtu: z.number().int().positive().default(1280),
  ssRuexitPort: z.number().int().positive().default(10880),
  ruExitListen: z.string().default("127.0.0.1"),
});

export type RelayBackboneParams = z.infer<typeof relayBackboneParamsSchema>;

export const relayBackboneTransportSchema = z.enum(["xray-tiered", "rathole"]).default("xray-tiered");
export type RelayBackboneTransport = z.infer<typeof relayBackboneTransportSchema>;

export const relaySidecarSlotSchema = z.enum(["hy2", "hy2b", "tuic", "selfsteal", "awg", "xray-exit"]);

export const relaySidecarAdoptionSchema = z.object({
  slot: relaySidecarSlotSchema,
  mode: z.enum(["docker", "systemd", "external"]),
  /** Live config path referenced by systemd/docker (import probe). */
  hostConfigPath: z.string().min(1).optional(),
});

export const relayPanelInboundAdoptionSchema = z.object({
  catalogTag: z.string().min(1),
  existingInboundId: z.number().int().positive(),
  existingInboundTag: z.string().min(1),
  port: z.number().int().positive(),
  kind: z.string().optional(),
});

export const relayPanelCatalogEntrySchema = z.object({
  tag: z.string().min(1),
  port: z.number().int().positive(),
  remark: z.string().min(1),
  kind: z.string().min(1),
  adoptInboundId: z.number().int().positive().optional(),
  adoptInboundTag: z.string().optional(),
});

/** Captured from a live pair during import so first apply is a no-op. */
export const relayAdoptionStateSchema = z.object({
  entryRoutingLists: z
    .object({
      domainSuffixes: z.array(z.string()),
      geoipCidrs: z.array(z.string()),
    })
    .optional(),
  /** Verbatim sing-box route.rules from imported entry fast.json */
  entryFastRouteRules: z.array(z.record(z.string(), z.unknown())).optional(),
  /** route keys other than rules (default_domain_resolver, auto_detect_interface, …) */
  entryFastRouteMeta: z.record(z.string(), z.unknown()).optional(),
  /** Verbatim dns block from imported entry fast.json */
  entryFastDns: z.record(z.string(), z.unknown()).optional(),
  /** Verbatim outbounds from imported entry fast.json */
  entryFastOutbounds: z.array(z.record(z.string(), z.unknown())).optional(),
  entryRouteFinal: z.string().optional(),
  defaultDomainResolver: z.string().optional(),
  /** Do not render geo-refresh systemd units (live hand-built has none) */
  skipGeoRefreshTimers: z.boolean().optional(),
  /** Do not run sidecar binary install script on apply */
  skipSidecarInstallScript: z.boolean().optional(),
  awgIfaceName: z.string().optional(),
  ruNftIpv4Prefixes: z.array(z.string()).optional(),
  /** Live /etc/vpn-relay/ruexit-awg.nft captured at import */
  ruexitAwgNftSnapshot: z.string().optional(),
  /** Live vpn-ruexit-fw.service unit captured at import */
  vpnRuexitFwServiceSnapshot: z.string().optional(),
  /** Live entry vpn-subs-promote script */
  entryVpnSubsPromoteSnapshot: z.string().optional(),
  /** Live entry vpn-subs-sync script */
  entryVpnSubsSyncSnapshot: z.string().optional(),
  /** Live entry vpn-subs-http.service unit */
  entryVpnSubsHttpServiceSnapshot: z.string().optional(),
  entryVpnSubsSyncServiceSnapshot: z.string().optional(),
  entryVpnSubsSyncTimerSnapshot: z.string().optional(),
  /** Live /usr/local/sbin/vpn-fast-check.sh */
  entryVpnFastCheckScriptSnapshot: z.string().optional(),
  /** Live /usr/local/sbin/vpn-relay-fw.sh */
  entryVpnRelayFwScriptSnapshot: z.string().optional(),
  /** Live entry nginx subs vhost (e.g. vpn-subs.conf) */
  entryNginxSubsConfSnapshot: z.string().optional(),
  /** Live /usr/local/lib/vpn-subs/server.py */
  entryVpnSubsServerPySnapshot: z.string().optional(),
  exitVpnBackboneWatchScriptSnapshot: z.string().optional(),
  exitVpnFastNatScriptSnapshot: z.string().optional(),
  exitVpnRuexitFwScriptSnapshot: z.string().optional(),
  /** Live exit stack files captured at import for verbatim apply until re-render */
  exitRatholeClientV4TomlSnapshot: z.string().optional(),
  exitRatholeClientV6TomlSnapshot: z.string().optional(),
  exitFastV4JsonSnapshot: z.string().optional(),
  exitFastV6JsonSnapshot: z.string().optional(),
  /** Do not render exit subs build / bundle HTTP (live pair uses external tooling). */
  skipExitSubsPipeline: z.boolean().optional(),
  /** Adopt existing nginx subs vhost path instead of adding vpn-manager-subs.conf */
  entryNginxSubsConfPath: z.string().optional(),
  subsUsersArrayFormat: z.boolean().optional(),
  /** Live subs-users.json captured at import for no-op render until DB sync */
  subsUsersJsonSnapshot: z.string().optional(),
  sidecarAdoptions: z.array(relaySidecarAdoptionSchema).optional(),
  panelInboundAdoptions: z.array(relayPanelInboundAdoptionSchema).optional(),
  /** Inbounds to add new subscribers on when they have no imported panel client rows. */
  subscriberDefaultPanelInboundTags: z.array(z.string()).optional(),
  panelCatalog: z.array(relayPanelCatalogEntrySchema).optional(),
  /** Live entry rathole-server.toml captured at import */
  entryRatholeServerTomlSnapshot: z.string().optional(),
  /** Preserves live rathole `[server.services.*]` block order */
  ratholeServiceNames: z.array(z.string()).optional(),
  /** When set, entry subs sync fetches bundle from exit IP (docker e2e labs only) */
  subsSyncE2eBundleHost: z.string().optional(),
  skipRenderedPaths: z.array(z.string()).optional(),
});

export type RelayAdoptionState = z.infer<typeof relayAdoptionStateSchema>;

/** Optional verified CA-signed TLS settings for Hysteria2 and TUIC sidecars. */
export const relaySidecarTlsSchema = z.object({
  /** When true (and domain is set), clients strictly verify the server TLS cert. */
  verified: z.boolean().default(false),
  /** Public domain matching the CA-signed certificate (used as SNI for hy2 and tuic). */
  domain: z.string().min(1).optional(),
  /** Optional certificate path override on the exit host (defaults to secrets.tuicTlsCertPath). */
  certPath: z.string().min(1).optional(),
  /** Optional private key path override on the exit host (defaults to secrets.tuicTlsKeyPath). */
  keyPath: z.string().min(1).optional(),
  /** Optional certificate path on the entry host for fast-ru Hysteria2 (defaults to certPath). */
  entryCertPath: z.string().min(1).optional(),
  /** Optional private key path on the entry host for fast-ru Hysteria2 (defaults to keyPath). */
  entryKeyPath: z.string().min(1).optional(),
});

export type RelaySidecarTls = z.infer<typeof relaySidecarTlsSchema>;

export const relayPairConfigSchema = z.object({
  name: z.string().min(1),
  entryAddresses: relayNodeAddressesSchema,
  exitAddresses: relayNodeAddressesSchema,
  reserved: relayReservedPortsSchema.optional(),
  backbone: relayBackboneParamsSchema.optional(),
  /** `xray-tiered` (default for new pairs) multiplexes entry→exit; `rathole` for adopted legacy. */
  backboneTransport: relayBackboneTransportSchema.optional(),
  /** Rathole service forwarding table */
  ratholeServices: z.array(ratholeServiceDefSchema).optional(),
  /** Entry uses userspace WireGuard (OpenVZ) */
  entryUserspaceWireguard: z.boolean().default(true),
  profileNamePrefix: z.string().default("De-frankfurt"),
  adoption: relayAdoptionStateSchema.optional(),
  /** Lab/docker e2e: enables subs sync bundle host override in rendered scripts */
  relayE2eDockerMode: z.boolean().optional(),
  /** Optional CDN fallback (off unless enabled — existing pairs stay no-op). */
  cdnFallback: cdnFallbackEndpointSchema.optional(),
  /** First-class CDN bypass endpoint; when set, overrides embedded {@link cdnFallback} at apply time. */
  cdnEndpointId: z.number().int().positive().nullable().optional(),
  /** Optional verified TLS configuration for Hysteria2/TUIC (defaults to self-signed / insecure). */
  sidecarTls: relaySidecarTlsSchema.optional(),
  /** When true (default), backbone tiers share ports across pairs with the same entry→exit hop. */
  shareBackbone: z.boolean().optional(),
  /** Chain relay override for free/censored/auto backbone tier families (default inherit from server env). */
  backboneNetworkMode: z.enum(["inherit", "auto", "free", "censored"]).default("inherit").optional(),
  /** Persisted per-pair port plan from {@link allocatePortsForPair} (PR2+ apply consumes this). */
  allocatedPorts: pairAllocatedPortsSchema.optional(),
  /** Explicit legacy→isolated conversion state machine (operator-driven; never auto-run). */
  legacyConversion: legacyConversionSchema.optional(),
  /** Last isolated backbone TLS probe on exit (tier2 / free TLS tiers). */
  backboneTls: z
    .object({
      domain: z.string().min(1),
      available: z.boolean(),
      checkedAt: z.string().min(1),
      /** Legacy tier2 vhost cert paths (conversion reuse only; does not change sidecarTls / client SNIs). */
      certPath: z.string().min(1).optional(),
      keyPath: z.string().min(1).optional(),
    })
    .optional(),
  /** Leaf SHA-256 (hex) of isolated sidecar TLS cert for Xray pinnedPeerCertSha256. */
  sidecarCertSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  /** Public TCP :443 SNI multiplexing on the entry host (off by default). */
  sni443: z
    .object({
      enabled: z.boolean().default(false),
      protocols: z
        .array(z.enum(["vision", "yahoo", "xreality", "selfsteal"]))
        .optional(),
      /** Persisted allocation: purpose → deployed SNI (echoed in API; canonical copy in DB). */
      allocated: z.record(z.string(), z.string()).optional(),
      /** Operator overrides: purpose → SNI (selfsteal must be self-owned, not a pool domain). */
      overrides: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
});

export type RelayPairConfig = z.infer<typeof relayPairConfigSchema>;

export const relayPairSecretsSchema = z.object({
  ratholeToken: z.string().min(8),
  noisePrivateKeyB64: z.string().min(1),
  noisePublicKeyB64: z.string().min(1),
  wgEntryPrivateKeyB64: z.string().min(1),
  wgEntryPublicKeyB64: z.string().min(1),
  wgExitPrivateKeyB64: z.string().min(1),
  wgExitPublicKeyB64: z.string().min(1),
  wgPresharedKeyB64: z.string().optional(),
  ssRuexitPassword: z.string().min(1),
  subscriptionSyncKey: z.string().min(16),
  hy2ObfsPassword: z.string().optional(),
  hy2ObfsPasswordB: z.string().optional(),
  /** Per-tag REALITY server material persisted across applies */
  panelRealityByTag: z
    .record(
      z.string(),
      z.object({
        privateKeyB64: z.string(),
        publicKeyB64: z.string(),
        shortIds: z.array(z.string()).min(1),
      }),
    )
    .optional(),
  awgServerPrivateKeyB64: z.string().optional(),
  awgServerPublicKeyB64: z.string().optional(),
  tuicTlsCertPath: z.string().optional(),
  tuicTlsKeyPath: z.string().optional(),
  /** hy2-fast entry inbound per-user passwords keyed by username */
  hy2EntryUserPasswords: z.record(z.string(), z.string()).optional(),
  /** Full hy2-fast inbound from live entry (credentials; not exposed in API config) */
  entryHy2FastInbound: z.record(z.string(), z.unknown()).optional(),
  /** Verbatim imported entry /etc/vpn-relay/fast.json (secrets refreshed on render). */
  entryFastJsonSnapshot: z.string().optional(),
  /** CDN origin edge token (32 hex chars). */
  cdnEdgeTokenHex: z.string().optional(),
  /** Stable tier-6 VLESS id for shared-domain CDN sharers (set when copying owner edge token). */
  cdnTier6VlessUuid: z.string().optional(),
  cdnVlessencServerDecryption: z.string().optional(),
  cdnVlessencClientEncryption: z.string().optional(),
  /** Exit Xray sidecar VLESS encryption keypair (mlkem768x25519plus.native X25519 auth). */
  exitXrayVlessencDecryption: z.string().optional(),
  exitXrayVlessencEncryption: z.string().optional(),
  /** subs-users.json token -> panel email identities for that subscriber */
  subscriberPanelEmailsByToken: z.record(z.string(), z.array(z.string())).optional(),
  panelImportedClients: z
    .array(
      z.object({
        email: z.string(),
        inboundId: z.number().int().positive(),
        enable: z.boolean(),
        uuid: z.string().optional(),
        clientId: z.string().optional(),
        subscriberToken: z.string().optional(),
        password: z.string().optional(),
        subId: z.string().optional(),
      }),
    )
    .optional(),
});

export type RelayPairSecrets = z.infer<typeof relayPairSecretsSchema>;

export type BackboneStack = "v4" | "v6";

export type RelayApplyStatus =
  | "draft"
  | "applying"
  | "applied"
  | "degraded"
  | "tearing_down"
  | "removed"
  | "error";

export type RelayHealthSnapshot = {
  backboneActive: BackboneStack | null;
  backboneV4Healthy: boolean | null;
  backboneV6Healthy: boolean | null;
  lastCheckedAt: string | null;
  detail: string | null;
};