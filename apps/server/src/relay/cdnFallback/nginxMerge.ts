import type { Database } from "bun:sqlite";
import { decryptRelaySecrets } from "../relaySecretsCrypto";
import type { MasterKey } from "../../env";
import type { RelayPairSecrets } from "../types";
import { embeddedCdnPairsOnExit, embeddedPairsOnExitDomain, resolveNginxConfNameForPair } from "./domains";
import { renderCdnNginxOriginForRoutes, type CdnNginxRoute } from "./render";
import { cdnDeliveryDomainResolved } from "./schema";

export async function mergeCdnNginxIntoExitDesired(
  db: Database,
  masterKey: MasterKey,
  exitProfileId: number,
  applyingPairId: number,
  exitDesired: Record<string, string>,
): Promise<void> {
  const managed = embeddedCdnPairsOnExit(db, exitProfileId).filter((p) => !p.skipNginxOrigin);
  if (managed.length === 0) return;

  const domains = new Set<string>();
  for (const p of managed) {
    const d = cdnDeliveryDomainResolved(p.cdnFallback);
    if (d) domains.add(d.toLowerCase());
  }

  for (const domain of domains) {
    const pairs = embeddedPairsOnExitDomain(db, exitProfileId, domain).filter((p) => !p.skipNginxOrigin);
    if (pairs.length === 0) continue;

    const routes: CdnNginxRoute[] = [];
    let token = "";
    for (const pair of pairs) {
      const row = db
        .query<{ secrets_ciphertext: Uint8Array; secrets_nonce: Uint8Array }, [number]>(
          "SELECT secrets_ciphertext, secrets_nonce FROM relay_pairs WHERE id = ?",
        )
        .get(pair.relayPairId);
      if (!row?.secrets_ciphertext || !row.secrets_nonce) continue;
      const secrets: RelayPairSecrets = await decryptRelaySecrets(
        masterKey,
        row.secrets_ciphertext,
        row.secrets_nonce,
      );
      const edge = secrets.cdnEdgeTokenHex?.trim();
      if (edge && !token) token = edge;
      const cf = pair.cdnFallback;
      routes.push({
        path: cf.xhttpPath,
        upstream: `http://${cf.xrayCdnListenHost}:${cf.xrayCdnListenPort}`,
        originLockdown: cf.originLockdown,
      });
    }
    if (routes.length === 0 || !token) continue;

    const anchor = pairs[0]!;
    const nginxConfName = resolveNginxConfNameForPair(
      db,
      exitProfileId,
      domain,
      anchor.relayPairId,
      anchor.cdnFallback,
    );
    exitDesired[`/etc/nginx/conf.d/${nginxConfName}`] = renderCdnNginxOriginForRoutes(domain, token, routes);

    for (const pair of pairs) {
      const solo = pair.cdnFallback.nginxConfName;
      if (solo !== nginxConfName) {
        delete exitDesired[`/etc/nginx/conf.d/${solo}`];
      }
    }
  }

  void applyingPairId;
}
