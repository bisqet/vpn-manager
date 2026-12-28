import { backboneLayout } from "../relayBackboneLayout";
import type { RelayRenderContext } from "../relayRenderContext";
import type { RelayPairConfig } from "../types";
import {
  defaultSslipDomainForExit,
  resolveTier2TlsPlan,
  userSuppliedCustomTier2Domain,
  type Tier2TlsPlan,
} from "./tier2Domain";

const DOMAIN_RE = /^[a-z0-9.-]+$/;

export function validateBackboneTlsDomain(domain: string): string {
  const d = domain.trim().toLowerCase();
  if (!DOMAIN_RE.test(d)) {
    throw new Error("backbone TLS domain contains invalid characters");
  }
  return d;
}

/** Certificate is mandatory (apply fails if issuance fails). */
export function isBackboneTlsCertificateRequired(config: RelayPairConfig): boolean {
  const sidecar = config.sidecarTls;
  if (sidecar?.certPath?.trim() && sidecar?.keyPath?.trim()) return true;
  if (sidecar?.verified && sidecar.domain?.trim()) return true;
  const tlsName = config.exitAddresses.tlsName?.trim();
  const exitIp = config.exitAddresses.ipv4.trim();
  if (tlsName && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(tlsName)) {
    if (tlsName !== defaultSslipDomainForExit(exitIp)) return true;
  }
  return false;
}

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

export function shouldSkipIsolatedBackboneTlsProvision(opts: {
  config: RelayPairConfig;
  force?: boolean;
  subscriberApply?: boolean;
}): boolean {
  if (opts.force) return false;
  if (isBackboneTlsCertificateRequired(opts.config)) return false;
  const bt = opts.config.backboneTls;
  if (!bt) return false;
  const plan = resolveTier2TlsPlan(opts.config);
  if (!plan || bt.domain !== plan.domain) return false;
  if (bt.available) return false;
  if (opts.subscriberApply) return true;
  const checked = Date.parse(bt.checkedAt);
  if (!Number.isFinite(checked)) return false;
  return Date.now() - checked < SIX_HOURS_MS;
}

export function parseIsolatedBackboneTlsStdout(stdout: string): {
  available: boolean;
  unexpected: boolean;
} {
  const lines = stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const marker = lines.find((l) => l.startsWith("BACKBONE_TLS="));
  if (!marker) return { available: false, unexpected: true };
  if (marker === "BACKBONE_TLS=available") return { available: true, unexpected: false };
  if (marker === "BACKBONE_TLS=unavailable") return { available: false, unexpected: false };
  return { available: false, unexpected: true };
}

export function backboneTlsLadderOpts(config: RelayPairConfig): {
  tier2Enabled: boolean;
  freeTlsTiersEnabled: boolean;
} {
  const plan = resolveTier2TlsPlan(config);
  const custom = userSuppliedCustomTier2Domain(config);
  const bt = config.backboneTls;
  const available =
    Boolean(plan) && Boolean(bt?.available) && bt?.domain === plan?.domain;
  return {
    tier2Enabled: Boolean(plan) && (custom || available),
    freeTlsTiersEnabled: available,
  };
}

export function renderIsolatedBackboneTlsProvisionScript(
  plan: Tier2TlsPlan,
  config: RelayPairConfig,
  ctx: RelayRenderContext,
): string {
  const layout = backboneLayout(ctx);
  const domain = validateBackboneTlsDomain(plan.domain);
  const mustHave = isBackboneTlsCertificateRequired(config) ? "1" : "0";
  const liveCert = `/etc/letsencrypt/live/${domain}/fullchain.pem`;
  const liveKey = `/etc/letsencrypt/live/${domain}/privkey.pem`;
  const hook = `/etc/letsencrypt/renewal-hooks/deploy/vpn-manager-${ctx.bbNs}.sh`;
  const acmeVhost = `/etc/nginx/conf.d/vpn-manager-acme-${ctx.bbNs}.conf`;
  const xrayUnit = layout.xrayExitUnit;
  const customPathsOnly =
    Boolean(config.sidecarTls?.certPath?.trim()) || Boolean(config.sidecarTls?.keyPath?.trim());
  const customRequireBlock = customPathsOnly
    ? `if [ ! -f "$CERT_PLAN" ] || [ ! -f "$KEY_PLAN" ]; then
  echo "backbone TLS: custom cert paths required but missing" >&2
  exit 1
fi
echo BACKBONE_TLS=available
exit 0
`
    : "";
  return `#!/bin/bash
set -euo pipefail
MUST_CUSTOM=${mustHave}
DOMAIN='${domain}'
CERT_PLAN='${plan.certPath.replace(/'/g, `'\\''`)}'
KEY_PLAN='${plan.keyPath.replace(/'/g, `'\\''`)}'
LIVE_CERT='${liveCert}'
LIVE_KEY='${liveKey}'
mkdir -p "$(dirname "$CERT_PLAN")"

cert_ok() {
  [ -f "$1" ] && [ -f "$2" ] || return 1
  openssl x509 -checkend 86400 -noout -in "$1" 2>/dev/null
}

link_live() {
  ln -sf "$LIVE_CERT" "$CERT_PLAN"
  ln -sf "$LIVE_KEY" "$KEY_PLAN"
}

if [ -f "$CERT_PLAN" ] && [ -f "$KEY_PLAN" ] && cert_ok "$CERT_PLAN" "$KEY_PLAN"; then
  echo BACKBONE_TLS=available
  exit 0
fi

if cert_ok "$LIVE_CERT" "$LIVE_KEY"; then
  link_live
  echo BACKBONE_TLS=available
  exit 0
fi

${customRequireBlock}if ! command -v certbot >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends certbot
fi

USE_WEBROOT=0
if ss -H -ltn '( sport = :80 )' 2>/dev/null | grep -q .; then
  USE_WEBROOT=1
fi

if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qi "Status: active"; then
  if ! ufw status numbered 2>/dev/null | grep -qE '(^|[[:space:]])80/tcp'; then
    ufw allow 80/tcp comment 'vpn-manager-acme-${ctx.bbNs}' >/dev/null 2>&1 || true
  fi
fi

issue_standalone() {
  certbot certonly --cert-name "$DOMAIN" -d "$DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email --standalone
}

issue_webroot() {
  mkdir -p /var/www/acme
  cat > '${acmeVhost}' <<NGINX
server {
  listen 80;
  server_name ${domain};
  location /.well-known/acme-challenge/ { root /var/www/acme; }
}
NGINX
  if command -v nginx >/dev/null 2>&1; then
    nginx -t && systemctl reload nginx
  else
    apt-get install -y --no-install-recommends nginx
    systemctl enable --now nginx
  fi
  certbot certonly --cert-name "$DOMAIN" -d "$DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email --webroot -w /var/www/acme
}

ISSUE_OK=0
if [ "$USE_WEBROOT" = "1" ]; then
  if issue_webroot; then ISSUE_OK=1; fi
else
  if issue_standalone; then ISSUE_OK=1; fi
fi

if [ "$ISSUE_OK" != "1" ] || ! cert_ok "$LIVE_CERT" "$LIVE_KEY"; then
  if [ "$MUST_CUSTOM" = "1" ]; then
    certbot certonly --cert-name "$DOMAIN" -d "$DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email --standalone 2>&1 | tail -n 20 >&2 || true
    exit 1
  fi
  echo BACKBONE_TLS=unavailable
  exit 0
fi

link_live
mkdir -p /etc/letsencrypt/renewal-hooks/deploy
cat > '${hook}' <<HOOK
#!/bin/sh
set -e
if systemctl is-active --quiet nginx 2>/dev/null; then nginx -s reload || true; fi
if systemctl is-active --quiet ${xrayUnit} 2>/dev/null; then systemctl restart ${xrayUnit} || true; fi
HOOK
chmod +x '${hook}'
systemctl enable certbot.timer 2>/dev/null || true
systemctl start certbot.timer 2>/dev/null || true

if command -v nginx >/dev/null 2>&1; then
  systemctl enable nginx 2>/dev/null || true
  if ! systemctl is-active --quiet nginx 2>/dev/null; then systemctl start nginx || true; fi
  if [ "$USE_WEBROOT" != "1" ] && [ -f /etc/nginx/sites-enabled/default ]; then
    rm -f /etc/nginx/sites-enabled/default || true
    nginx -t && systemctl reload nginx
  fi
fi

echo BACKBONE_TLS=available
`;
}