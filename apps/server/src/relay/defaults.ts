import type { RatholeServiceDef, RelayPairConfig } from "./types";

/** Default rathole service map from production reference (ARCHITECTURE §4.1). */
export const DEFAULT_RATHOLE_SERVICES: RatholeServiceDef[] = [
  { name: "hy2", protocol: "udp", exitLocalPort: 443, entryBindPort: 25443 },
  { name: "hy2b", protocol: "udp", exitLocalPort: 16443, entryBindPort: 16443 },
  { name: "h3", protocol: "udp", exitLocalPort: 17443, entryBindPort: 17443 },
  { name: "awg", protocol: "udp", exitLocalPort: 14723, entryBindPort: 14723 },
  { name: "tuic", protocol: "udp", exitLocalPort: 15831, entryBindPort: 15831 },
  { name: "xreality", protocol: "tcp", exitLocalPort: 2053, entryBindPort: 2083 },
  { name: "vision", protocol: "tcp", exitLocalPort: 9443, entryBindPort: 9443 },
  { name: "selfsteal", protocol: "tcp", exitLocalPort: 8443, entryBindPort: 12043 },
  { name: "yahoo", protocol: "tcp", exitLocalPort: 51468, entryBindPort: 51468 },
  { name: "yahoo_slitok", protocol: "tcp", exitLocalPort: 42801, entryBindPort: 42801 },
  {
    name: "subs",
    protocol: "tcp",
    exitLocalPort: 8445,
    entryBindHost: "127.0.0.1",
    entryBindPort: 8445,
  },
];

export function withDefaultRelayConfig(partial: Partial<RelayPairConfig> & Pick<RelayPairConfig, "name" | "entryAddresses" | "exitAddresses">): RelayPairConfig {
  return {
    profileNamePrefix: "De-frankfurt",
    entryUserspaceWireguard: true,
    reserved: { entryReservedTcp: [80, 443], subscriptionHttpsPort: 8443 },
    backbone: {
      ratholeControlPort: 24680,
      wireguardPort: 24681,
      entryWgAddress: "10.67.67.1/24",
      exitWgAddress: "10.67.67.2/24",
      mtu: 1280,
      ssRuexitPort: 10880,
      ruExitListen: "127.0.0.1",
    },
    backboneTransport: "xray-tiered",
    ratholeServices: DEFAULT_RATHOLE_SERVICES,
    ...partial,
  };
}

export const RELAY_ETC_DIR = "/etc/vpn-relay";
export const RELAY_SUBS_DIR = "/var/lib/vpn-subs";