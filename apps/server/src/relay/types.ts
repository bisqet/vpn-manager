import { z } from "zod";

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

export const relayPairConfigSchema = z.object({
  name: z.string().min(1),
  entryAddresses: relayNodeAddressesSchema,
  exitAddresses: relayNodeAddressesSchema,
  reserved: relayReservedPortsSchema.optional(),
  backbone: relayBackboneParamsSchema.optional(),
  /** Rathole service forwarding table */
  ratholeServices: z.array(ratholeServiceDefSchema).optional(),
  /** Entry uses userspace WireGuard (OpenVZ) */
  entryUserspaceWireguard: z.boolean().default(true),
  profileNamePrefix: z.string().default("De-frankfurt"),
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