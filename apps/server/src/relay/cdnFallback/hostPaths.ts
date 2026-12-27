export function cdnProbeScriptPath(serviceName: string, multiOnExit: boolean): string {
  if (!multiOnExit && serviceName === "xray-cdn") {
    return "/usr/local/sbin/vpn-cdn-probe.sh";
  }
  return `/usr/local/sbin/vpn-cdn-probe-${serviceName}.sh`;
}

export function cdnQuotaGuardScriptPath(serviceName: string, multiOnExit: boolean): string {
  if (!multiOnExit && serviceName === "xray-cdn") {
    return "/usr/local/lib/cdn-quota-guard/guard.py";
  }
  return `/usr/local/lib/cdn-quota-guard/guard-${serviceName}.py`;
}