import { renderCdnNginxOrigin } from "../relay/cdnFallback/render";
import type { CdnFallbackEndpoint } from "../relay/cdnFallback/schema";
import type { RelayPairSecrets } from "../relay/types";
import {
  parseNginxApplyScriptOutcome,
  renderVpnManagerNginxTransactionalApplyScript,
  type NginxApplyOutcome,
} from "../nginx/vpnManagerNginx";
import { nginxSnippetPathForEndpoint } from "./schema";

export type { NginxApplyOutcome };

export function renderCdnEndpointConfDInclude(snippetPath: string): string {
  return `# vpn-manager CDN endpoint include
include ${snippetPath};
`;
}

export type CdnNginxApplyPlan = {
  snippetPath: string;
  confDPath: string;
  snippetContent: string;
  confDContent: string;
};

export function planCdnEndpointNginxApply(
  endpointId: number,
  nginxConfName: string,
  cf: CdnFallbackEndpoint,
  secrets: RelayPairSecrets,
  sni443Front?: { enabled: boolean; backendPort: number },
): CdnNginxApplyPlan {
  const snippetPath = nginxSnippetPathForEndpoint(endpointId);
  const confDPath = `/etc/nginx/conf.d/${nginxConfName}`;
  return {
    snippetPath,
    confDPath,
    snippetContent: renderCdnNginxOrigin(cf, secrets, sni443Front),
    confDContent: renderCdnEndpointConfDInclude(snippetPath),
  };
}

export function renderCdnEndpointNginxApplyScript(plan: CdnNginxApplyPlan): string {
  return renderVpnManagerNginxTransactionalApplyScript({
    writes: [
      { path: plan.snippetPath, content: plan.snippetContent },
      { path: plan.confDPath, content: plan.confDContent },
    ],
  });
}