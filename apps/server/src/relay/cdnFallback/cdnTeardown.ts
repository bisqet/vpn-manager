import type { Database } from "bun:sqlite";
import { decryptRelaySecrets } from "../relaySecretsCrypto";
import type { MasterKey } from "../../env";
import type { RelayPairConfig, RelayPairSecrets } from "../types";
import {
  renderTransactionalNginxSnippetApplyScript,
  renderTransactionalNginxSnippetRemoveScript,
} from "../relayNginxTransactional";
import { activeCdnFallback, cdnDeliveryDomainResolved } from "./schema";
import { cdnProbeScriptPath, cdnQuotaGuardScriptPath, cdnQuotaGuardUnitBase } from "./hostPaths";
import { embeddedManagedCdnPairsOnExitDomain } from "./domains";
import { renderCdnNginxOriginForRoutes, xrayCdnConfigPath, type CdnNginxRoute } from "./render";

export type CdnEmbeddedTeardownPlan = {
  pairId: number;
  managed: boolean;
  scopedHostFiles: boolean;
  serviceName: string;
  nginxConfName?: string;
  skipNginxOrigin: boolean;
  probePath?: string;
  quotaScriptPath?: string;
  quotaUnit?: string;
  xrayConfigPath?: string;
  deliveryDomain?: string;
};

export function buildEmbeddedCdnTeardownPlan(
  db: Database,
  pairId: number,
  config: RelayPairConfig | null | undefined,
): CdnEmbeddedTeardownPlan | null {
  void db;
  if (!config || config.cdnEndpointId != null) return null;
  const cf = activeCdnFallback(config);
  if (!cf) return null;
  if (cf.skipNginxOrigin) {
    return {
      pairId,
      managed: false,
      scopedHostFiles: false,
      serviceName: cf.serviceName,
      skipNginxOrigin: true,
    };
  }
  const scoped = cf.scopedHostFiles === true;
  const domain = cdnDeliveryDomainResolved(cf);
  return {
    pairId,
    managed: true,
    scopedHostFiles: scoped,
    serviceName: cf.serviceName,
    nginxConfName: cf.nginxConfName,
    skipNginxOrigin: false,
    probePath: cdnProbeScriptPath(cf.serviceName, cf),
    quotaScriptPath: scoped ? cdnQuotaGuardScriptPath(cf.serviceName, cf) : undefined,
    quotaUnit: scoped ? cdnQuotaGuardUnitBase(cf.serviceName, cf) : undefined,
    xrayConfigPath: xrayCdnConfigPath(cf.serviceName),
    deliveryDomain: domain?.toLowerCase(),
  };
}

function serviceTeardownShell(plan: CdnEmbeddedTeardownPlan): string {
  if (!plan.managed && !plan.skipNginxOrigin) return "";
  const svc = plan.serviceName.replace(/'/g, "'\\''");
  const lines = [
    `systemctl stop '${svc}.service' 2>/dev/null || true`,
    `systemctl disable '${svc}.service' 2>/dev/null || true`,
  ];
  if (plan.xrayConfigPath) {
    lines.push(`rm -f '${plan.xrayConfigPath.replace(/'/g, "'\\''")}'`);
  }
  lines.push(`rm -f '/etc/systemd/system/${svc}.service'`);
  if (plan.scopedHostFiles) {
    if (plan.probePath) lines.push(`rm -f '${plan.probePath.replace(/'/g, "'\\''")}'`);
    if (plan.quotaScriptPath) lines.push(`rm -f '${plan.quotaScriptPath.replace(/'/g, "'\\''")}'`);
    if (plan.quotaUnit) {
      const unit = plan.quotaUnit.replace(/'/g, "'\\''");
      lines.push(`systemctl stop '${unit}.timer' 2>/dev/null || true`);
      lines.push(`systemctl disable '${unit}.timer' 2>/dev/null || true`);
      lines.push(
        `rm -f '/etc/systemd/system/${unit}.service' '/etc/systemd/system/${unit}.timer'`,
      );
      lines.push(`rm -f '/var/lib/cdn-quota-guard/state-${svc}.json'`);
      const nftSafe = plan.serviceName.replace(/[^a-zA-Z0-9_-]/g, "_");
      lines.push(`nft delete table inet cdnquota_${nftSafe} 2>/dev/null || true`);
    }
  }
  return lines.join("\n");
}

export async function renderManagedCdnTeardownShellForExit(
  db: Database,
  masterKey: MasterKey,
  pairId: number,
  exitProfileId: number,
  config: RelayPairConfig | null | undefined,
): Promise<string> {
  const plan = buildEmbeddedCdnTeardownPlan(db, pairId, config);
  if (!plan) return "";
  if (plan.skipNginxOrigin) return "# CDN teardown: skip (manual nginx)\n";

  const chunks: string[] = ["# vpn-manager embedded CDN teardown"];
  if (plan.managed) {
    chunks.push(serviceTeardownShell(plan));
  }

  if (plan.managed && plan.nginxConfName && plan.deliveryDomain) {
    const domain = plan.deliveryDomain;
    const remaining = embeddedManagedCdnPairsOnExitDomain(db, exitProfileId, domain).filter(
      (p) => p.relayPairId !== pairId,
    );
    const confPath = `/etc/nginx/conf.d/${plan.nginxConfName}`;
    if (remaining.length === 0) {
      chunks.push(renderTransactionalNginxSnippetRemoveScript({ snippetPath: confPath }));
    } else {
      const routes: CdnNginxRoute[] = [];
      let token = "";
      for (const pair of remaining) {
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
      if (routes.length > 0 && token) {
        const body = renderCdnNginxOriginForRoutes(domain, token, routes);
        chunks.push(
          renderTransactionalNginxSnippetApplyScript({
            snippetPath: confPath,
            snippetContent: body,
          }),
        );
      } else {
        chunks.push(renderTransactionalNginxSnippetRemoveScript({ snippetPath: confPath }));
      }
    }
  }

  return chunks.filter(Boolean).join("\n\n");
}