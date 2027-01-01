import { ipToSslipIo } from "../chainLink";
import { backboneExitEtc, entryPairEtc, type RelayRenderContext } from "../relayRenderContext";
import { isTieredIsolatedPair } from "../isolatedRelay";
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

function certsRoot(ctx?: RelayRenderContext, config?: RelayPairConfig): string {
  if (ctx && config && isTieredIsolatedPair(config)) {
    return `${backboneExitEtc(ctx)}/certs`;
  }
  return ctx ? `${entryPairEtc(ctx)}/certs` : `${RELAY_ETC_DIR}/certs`;
}

export function resolveTier2TlsPlan(
  config: RelayPairConfig,
  ctx?: RelayRenderContext,
): Tier2TlsPlan | null {
  const exitIp = config.exitAddresses.ipv4.trim();
  const sidecar = config.sidecarTls;
  const bt = config.backboneTls;
  const tlsName = config.exitAddresses.tlsName?.trim();
  const isolated = ctx && config && isTieredIsolatedPair(config);
  const backboneCertOverride =
    isolated &&
    Boolean(bt?.certPath?.trim()) &&
    Boolean(bt?.keyPath?.trim());
  const sidecarCertOverride =
    isolated &&
    !backboneCertOverride &&
    Boolean(sidecar?.certPath?.trim()) &&
    Boolean(sidecar?.keyPath?.trim());
  const customDomain = sidecar?.verified && sidecar.domain?.trim() ? sidecar.domain.trim() : tlsName;
  const certsBase = certsRoot(ctx, config);

  if (customDomain && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(customDomain)) {
    let certPath: string;
    let keyPath: string;
    if (isolated) {
      if (backboneCertOverride) {
        certPath = bt!.certPath!.trim();
        keyPath = bt!.keyPath!.trim();
      } else if (sidecarCertOverride) {
        certPath = sidecar!.certPath!.trim();
        keyPath = sidecar!.keyPath!.trim();
      } else {
        certPath = `${certsBase}/${customDomain}/fullchain.pem`;
        keyPath = `${certsBase}/${customDomain}/privkey.pem`;
      }
    } else {
      certPath = sidecar?.certPath?.trim() ?? `${certsBase}/${customDomain}/fullchain.pem`;
      keyPath = sidecar?.keyPath?.trim() ?? `${certsBase}/${customDomain}/privkey.pem`;
    }
    const source =
      isolated && (backboneCertOverride || sidecarCertOverride)
        ? "custom-cert"
        : !isolated && sidecar?.certPath?.trim()
          ? "custom-cert"
          : "custom-domain";
    return {
      domain: customDomain,
      certDir: `${certsBase}/${customDomain}`,
      certPath,
      keyPath,
      source,
      exitIpPinned: exitIp,
    };
  }

  const sslip = defaultSslipDomainForExit(exitIp);
  if (isolated && (backboneCertOverride || sidecarCertOverride)) {
    return {
      domain: sslip,
      certDir: `${certsBase}/${sslip}`,
      certPath: (backboneCertOverride ? bt!.certPath! : sidecar!.certPath!).trim(),
      keyPath: (backboneCertOverride ? bt!.keyPath! : sidecar!.keyPath!).trim(),
      source: "custom-cert",
      exitIpPinned: exitIp,
    };
  }
  return {
    domain: sslip,
    certDir: `${certsBase}/${sslip}`,
    certPath: `${certsBase}/${sslip}/fullchain.pem`,
    keyPath: `${certsBase}/${sslip}/privkey.pem`,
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