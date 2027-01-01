import { renderCdnNginxOrigin } from "../relay/cdnFallback/render";
import type { CdnFallbackEndpoint } from "../relay/cdnFallback/schema";
import type { RelayPairSecrets } from "../relay/types";
import { nginxSnippetPathForEndpoint } from "./schema";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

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
  const backupStamp = "vpn-manager-cdn-nginx";
  const snippetQ = shellQuote(plan.snippetPath);
  const confDQ = shellQuote(plan.confDPath);
  return `set -euo pipefail

if ! command -v nginx >/dev/null 2>&1; then
  echo "nginx is not installed on this origin server" >&2
  exit 2
fi

install -d -m 755 /etc/nginx/snippets
install -d -m 755 /etc/nginx/conf.d

SNIPPET_BACKUP="${plan.snippetPath}.${backupStamp}.bak"
CONF_BACKUP="${plan.confDPath}.${backupStamp}.bak"
if [ -f ${snippetQ} ]; then cp ${snippetQ} "$SNIPPET_BACKUP"; fi
if [ -f ${confDQ} ]; then cp ${confDQ} "$CONF_BACKUP"; fi

cat > ${snippetQ} <<'VPN_MANAGER_CDN_SNIPPET_EOF'
${plan.snippetContent}
VPN_MANAGER_CDN_SNIPPET_EOF

cat > ${confDQ} <<'VPN_MANAGER_CDN_CONFD_EOF'
${plan.confDContent}
VPN_MANAGER_CDN_CONFD_EOF

rollback() {
  if [ -f "$SNIPPET_BACKUP" ]; then mv "$SNIPPET_BACKUP" ${snippetQ}; else rm -f ${snippetQ}; fi
  if [ -f "$CONF_BACKUP" ]; then mv "$CONF_BACKUP" ${confDQ}; else rm -f ${confDQ}; fi
}

trap rollback ERR

if ! nginx -t >/dev/null 2>&1; then
  rollback
  trap - ERR
  nginx -t 2>&1 || true
  echo "nginx -t failed after vpn-manager CDN endpoint update" >&2
  exit 1
fi

trap - ERR
rm -f "$SNIPPET_BACKUP" "$CONF_BACKUP"

if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet nginx 2>/dev/null; then
  systemctl reload nginx
elif nginx -s reload 2>/dev/null; then
  :
else
  echo "nginx reloaded (or reload skipped — nginx may not be running)" >&2
fi
`;
}