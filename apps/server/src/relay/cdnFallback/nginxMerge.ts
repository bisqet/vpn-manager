import type { Database } from "bun:sqlite";
import { decryptRelaySecrets } from "../relaySecretsCrypto";
import type { MasterKey } from "../../env";
import type { RelayPairConfig, RelayPairSecrets } from "../types";
import { effectiveCdnFallback } from "../../cdnEndpoints/effective";
import {
  embeddedCdnPairsOnExit,
  embeddedManagedCdnPairsOnExitDomain,
  embeddedPairsOnExitDomain,
} from "./domains";
import { renderCdnNginxOriginForRoutes, type CdnNginxRoute } from "./render";
import { sni443FrontOptsForProfile } from "../sni443/frontAware";
import { activeCdnFallback, cdnDeliveryDomainResolved } from "./schema";

export const CDN_NGINX_MANAGED_HEADER = "# vpn-manager CDN origin (";

export type CdnNginxMergeResult = {
  touchedPaths: string[];
  removedPaths: string[];
};

function referencedNginxConfNames(db: Database, exitProfileId: number): Set<string> {
  const names = new Set<string>();
  for (const p of embeddedCdnPairsOnExit(db, exitProfileId)) {
    const name = p.cdnFallback.nginxConfName?.trim();
    if (name) names.add(name);
  }
  const endpointRows = db
    .query<{ nginx_conf_name: string }, [number]>(
      "SELECT nginx_conf_name FROM cdn_endpoints WHERE origin_profile_id = ?",
    )
    .all(exitProfileId);
  for (const row of endpointRows) {
    const name = row.nginx_conf_name?.trim();
    if (name) names.add(name);
  }
  return names;
}

function isManagedCdnNginxPath(path: string, content: string | undefined): boolean {
  if (!path.startsWith("/etc/nginx/conf.d/vpn-manager-cdn") || !path.endsWith(".conf")) return false;
  const first = (content ?? "").split("\n")[0] ?? "";
  return first.startsWith(CDN_NGINX_MANAGED_HEADER);
}

export async function mergeCdnNginxIntoExitDesired(
  db: Database,
  masterKey: MasterKey,
  exitProfileId: number,
  applyingPairId: number,
  applyingConfig: RelayPairConfig,
  applyingSecrets: RelayPairSecrets,
  exitDesired: Record<string, string>,
  exitActual?: Record<string, string>,
): Promise<CdnNginxMergeResult> {
  const touchedPaths: string[] = [];
  const removedPaths: string[] = [];
  const applyingCf = effectiveCdnFallback(db, applyingConfig);
  if (applyingConfig.cdnEndpointId != null && applyingConfig.cdnEndpointId > 0) {
    return { touchedPaths, removedPaths };
  }
  if (applyingCf?.skipNginxOrigin) {
    return { touchedPaths, removedPaths };
  }

  const domainsToMerge = new Set<string>();
  if (applyingCf?.enabled) {
    const d = cdnDeliveryDomainResolved(applyingCf);
    if (d) domainsToMerge.add(d.toLowerCase());
  }

  const storedRow = db
    .query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = ?")
    .get(applyingPairId);
  if (storedRow) {
    const storedConfig = JSON.parse(storedRow.config_json) as RelayPairConfig;
    const prevCf = activeCdnFallback(storedConfig);
    const prevDomain = prevCf ? cdnDeliveryDomainResolved(prevCf) : undefined;
    if (prevDomain && applyingCf) {
      const cur = cdnDeliveryDomainResolved(applyingCf);
      if (cur && cur.toLowerCase() !== prevDomain.toLowerCase()) {
        domainsToMerge.add(prevDomain.toLowerCase());
      }
    }
    if (prevCf && !applyingCf?.enabled && prevDomain) {
      domainsToMerge.add(prevDomain.toLowerCase());
    }
  }

  for (const domain of domainsToMerge) {
    const pairs = embeddedManagedCdnPairsOnExitDomain(db, exitProfileId, domain);
    const routes: CdnNginxRoute[] = [];
    let token = "";
    for (const pair of pairs) {
      const cf =
        pair.relayPairId === applyingPairId && applyingCf?.enabled ? applyingCf : pair.cdnFallback;
      let secrets: RelayPairSecrets = applyingSecrets;
      if (pair.relayPairId !== applyingPairId) {
        const row = db
          .query<{ secrets_ciphertext: Uint8Array; secrets_nonce: Uint8Array }, [number]>(
            "SELECT secrets_ciphertext, secrets_nonce FROM relay_pairs WHERE id = ?",
          )
          .get(pair.relayPairId);
        if (!row?.secrets_ciphertext || !row.secrets_nonce) continue;
        secrets = await decryptRelaySecrets(masterKey, row.secrets_ciphertext, row.secrets_nonce);
      }
      const edge = secrets.cdnEdgeTokenHex?.trim();
      if (edge && !token) token = edge;
      routes.push({
        path: cf.xhttpPath,
        upstream: `http://${cf.xrayCdnListenHost}:${cf.xrayCdnListenPort}`,
        originLockdown: cf.originLockdown,
      });
    }
    if (routes.length === 0 || !token) {
      const confNames = embeddedPairsOnExitDomain(db, exitProfileId, domain)
        .filter((p) => !p.skipNginxOrigin)
        .map((p) => p.cdnFallback.nginxConfName);
      for (const name of new Set(confNames)) {
        const p = `/etc/nginx/conf.d/${name}`;
        if (exitActual?.[p] && isManagedCdnNginxPath(p, exitActual[p])) {
          delete exitDesired[p];
          touchedPaths.push(p);
          removedPaths.push(p);
        }
      }
      continue;
    }

    const anchor =
      pairs.find((p) => p.relayPairId === applyingPairId) ??
      pairs.find((p) => !p.skipNginxOrigin) ??
      pairs[0]!;
    const nginxConfName =
      applyingPairId === anchor.relayPairId && applyingCf
        ? applyingCf.nginxConfName
        : anchor.cdnFallback.nginxConfName;
    const confPath = `/etc/nginx/conf.d/${nginxConfName}`;
    const sni443Front = sni443FrontOptsForProfile(db, exitProfileId);
    exitDesired[confPath] = renderCdnNginxOriginForRoutes(domain, token, routes, sni443Front);
    touchedPaths.push(confPath);
  }

  const refs = referencedNginxConfNames(db, exitProfileId);
  if (exitActual) {
    for (const [path, content] of Object.entries(exitActual)) {
      if (!isManagedCdnNginxPath(path, content)) continue;
      const base = path.slice("/etc/nginx/conf.d/".length);
      if (!refs.has(base)) {
        delete exitDesired[path];
        touchedPaths.push(path);
        removedPaths.push(path);
      }
    }
  }

  return { touchedPaths, removedPaths };
}

export function buildCdnNginxDeletionShell(paths: readonly string[]): string {
  const lines = paths.map((p) => {
    const q = `'${p.replace(/'/g, "'\\''")}'`;
    return `if [ -f ${q} ]; then
  first=$(head -n1 ${q})
  case "$first" in
    '${CDN_NGINX_MANAGED_HEADER}'*) rm -f ${q} ;;
  esac
fi`;
  });
  if (lines.length === 0) return "";
  return `set -euo pipefail\n${lines.join("\n")}`;
}