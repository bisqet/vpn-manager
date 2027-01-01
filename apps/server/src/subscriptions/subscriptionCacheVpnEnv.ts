import { DEFAULT_SUBSCRIPTION_CACHE_ROOT } from "./subscriptionCache";

export function vpnManagerEnvTruthy(value: string | undefined): boolean {
  if (value == null || value === "") return false;
  const flag = value.trim().toLowerCase();
  return flag === "1" || flag === "true" || flag === "yes";
}

/** Parse KEY=VALUE lines (comments stripped); does not source shell. */
export function parseVpnManagerEnvFile(contents: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of contents.split("\n")) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line || !line.includes("=")) continue;
    const eq = line.indexOf("=");
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function subscriptionCacheWritesEnabledFromEnvMap(
  map: Record<string, string>,
): boolean {
  if (vpnManagerEnvTruthy(map.VPN_MANAGER_SUBSCRIPTION_CACHE_DISABLED)) return false;
  return vpnManagerEnvTruthy(map.VPN_MANAGER_SUBSCRIPTION_CACHE);
}

export function subscriptionCacheRootFromEnvMap(map: Record<string, string>): string {
  const dir = map.VPN_MANAGER_SUBSCRIPTION_CACHE_DIR?.trim();
  return dir || DEFAULT_SUBSCRIPTION_CACHE_ROOT;
}