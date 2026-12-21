import { ipToSslipIo } from "../chainLink";
import type { RelayPairConfig } from "../types";
import { RELAY_ETC_DIR } from "../defaults";

export type Tier2TlsPlan = {
  domain: string;
  certDir: string;
  certPath: string;
  keyPath: string;
  source: "custom-domain" | "custom-cert" | "sslip-auto";
  exitIpPinned: string;
};

export function defaultSslipDomainForExit(exitIpv4: string): string {
  return ipToSslipIo(exitIpv4);
}

export function resolveTier2TlsPlan(config: RelayPairConfig): Tier2TlsPlan | null {
  const exitIp = config.exitAddresses.ipv4.trim();
  const sidecar = config.sidecarTls;
  const tlsName = config.exitAddresses.tlsName?.trim();
  const customDomain = sidecar?.verified && sidecar.domain?.trim() ? sidecar.domain.trim() : tlsName;

  if (customDomain && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(customDomain)) {
    const certPath =
      sidecar?.certPath?.trim() ??
      `${RELAY_ETC_DIR}/certs/${customDomain}/fullchain.pem`;
    const keyPath =
      sidecar?.keyPath?.trim() ?? `${RELAY_ETC_DIR}/certs/${customDomain}/privkey.pem`;
    return {
      domain: customDomain,
      certDir: `${RELAY_ETC_DIR}/certs/${customDomain}`,
      certPath,
      keyPath,
      source: sidecar?.certPath ? "custom-cert" : "custom-domain",
      exitIpPinned: exitIp,
    };
  }

  const sslip = defaultSslipDomainForExit(exitIp);
  return {
    domain: sslip,
    certDir: `${RELAY_ETC_DIR}/certs/${sslip}`,
    certPath: `${RELAY_ETC_DIR}/certs/${sslip}/fullchain.pem`,
    keyPath: `${RELAY_ETC_DIR}/certs/${sslip}/privkey.pem`,
    source: "sslip-auto",
    exitIpPinned: exitIp,
  };
}

export function userSuppliedCustomTier2Domain(config: RelayPairConfig): boolean {
  const sidecar = config.sidecarTls;
  if (sidecar?.verified && sidecar.domain?.trim()) return true;
  const tlsName = config.exitAddresses.tlsName?.trim();
  if (tlsName && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(tlsName)) return true;
  return Boolean(sidecar?.certPath?.trim());
}