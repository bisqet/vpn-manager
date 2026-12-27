import type { CdnFallbackEndpoint } from "./schema";

export function cdnProbeScriptPath(serviceName: string, cf: Pick<CdnFallbackEndpoint, "scopedHostFiles">): string {
  if (cf.scopedHostFiles !== true && serviceName === "xray-cdn") {
    return "/usr/local/sbin/vpn-cdn-probe.sh";
  }
  return `/usr/local/sbin/vpn-cdn-probe-${serviceName}.sh`;
}

export function cdnQuotaGuardScriptPath(
  serviceName: string,
  cf: Pick<CdnFallbackEndpoint, "scopedHostFiles">,
): string {
  if (cf.scopedHostFiles !== true && serviceName === "xray-cdn") {
    return "/usr/local/lib/cdn-quota-guard/guard.py";
  }
  return `/usr/local/lib/cdn-quota-guard/guard-${serviceName}.py`;
}

export function cdnQuotaGuardUnitBase(serviceName: string, cf: Pick<CdnFallbackEndpoint, "scopedHostFiles">): string {
  if (cf.scopedHostFiles !== true && serviceName === "xray-cdn") {
    return "cdn-quota-guard";
  }
  return `cdn-quota-guard-${serviceName}`;
}