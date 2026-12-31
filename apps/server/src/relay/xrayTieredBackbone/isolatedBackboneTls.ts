import {
  isolatedAcmeUfwTag,
  renderIsolatedUfwDeleteByExactTagShell,
  renderShellUfwUntaggedAllowPresentFunction,
} from "../isolatedRelayFirewall";
import { backboneLayout } from "../relayBackboneLayout";
import type { RelayRenderContext } from "../relayRenderContext";
import { conversionReusesLegacyTier2Vhost, conversionTier2LadderEnabled } from "../legacyConversion/tier2Reuse";
import type { RelayPairConfig } from "../types";
import type { EffectiveBackboneNetworkMode } from "../../vpn/networkEnvironment";
import { buildBackboneLadderForMode } from "./ladder";
import {
  defaultSslipDomainForExit,
  resolveTier2TlsPlan,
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
  conversionParallelStage?: boolean;
}): boolean {
  if (opts.conversionParallelStage) return true;
  if (
    opts.config.legacyConversion?.reuseLegacyTier2Vhost === true &&
    opts.config.legacyConversion.state !== "done"
  ) {
    return true;
  }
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
  const bt = config.backboneTls;
  const available =
    Boolean(plan) && Boolean(bt?.available) && bt?.domain === plan?.domain;
  const tier2Gate = conversionTier2LadderEnabled(config);
  return {
    tier2Enabled: available && tier2Gate,
    freeTlsTiersEnabled: available && tier2Gate,
  };
}

export function shouldPersistBackboneTlsState(
  previous: RelayPairConfig["backboneTls"],
  next: NonNullable<RelayPairConfig["backboneTls"]>,
): boolean {
  if (!previous) return true;
  if (previous.domain !== next.domain) return true;
  if (previous.available !== next.available) return true;
  if (!next.available) return true;
  return false;
}

/** Nginx is required when the effective ladder includes tier2-xhttp-tls (TLS tiers forced on). */
export function isolatedBackboneTlsNginxNeeded(
  config: RelayPairConfig,
  mode: EffectiveBackboneNetworkMode,
): boolean {
  const ladder = buildBackboneLadderForMode(config, mode, {
    tier2Enabled: true,
    freeTlsTiersEnabled: true,
  });
  return ladder.includes("tier2-xhttp-tls");
}

export function renderIsolatedBackboneTlsProvisionScript(
  plan: Tier2TlsPlan,
  config: RelayPairConfig,
  ctx: RelayRenderContext,
  opts: { effectiveBackboneMode: EffectiveBackboneNetworkMode },
): string {
  if (conversionReusesLegacyTier2Vhost(config) && config.legacyConversion?.state !== "done") {
    return `#!/bin/bash
set -euo pipefail
# legacy conversion: tier2 TLS served by existing nginx vhost — no ACME/nginx changes
echo BACKBONE_TLS=available
`;
  }
  const layout = backboneLayout(ctx);
  const domain = validateBackboneTlsDomain(plan.domain);
  const mustHave = isBackboneTlsCertificateRequired(config) ? "1" : "0";
  const nginxNeeded = isolatedBackboneTlsNginxNeeded(config, opts.effectiveBackboneMode) ? "1" : "0";
  const acmeTag = isolatedAcmeUfwTag(ctx.bbNs);
  const ufwFailCleanup = renderIsolatedUfwDeleteByExactTagShell(acmeTag);
  const liveCert = `/etc/letsencrypt/live/${domain}/fullchain.pem`;
  const liveKey = `/etc/letsencrypt/live/${domain}/privkey.pem`;
  const liveLineage = `/etc/letsencrypt/live/${domain}`;
  const hook = `/etc/letsencrypt/renewal-hooks/deploy/vpn-manager-${ctx.bbNs}.sh`;
  const acmeVhost = `/etc/nginx/conf.d/vpn-manager-acme-${ctx.bbNs}.conf`;
  const renewalConf = `/etc/letsencrypt/renewal/${domain}.conf`;
  const xrayUnit = layout.xrayExitUnit;
  const esc = (s: string) => s.replace(/'/g, `'\\''`);
  const customCertMode = plan.source === "custom-cert" ? "1" : "0";
  return `#!/bin/bash
set -euo pipefail
MUST_HAVE=${mustHave}
NGINX_NEEDED=${nginxNeeded}
DOMAIN='${domain}'
CERT_PLAN='${esc(plan.certPath)}'
KEY_PLAN='${esc(plan.keyPath)}'
LIVE_CERT='${liveCert}'
LIVE_KEY='${liveKey}'
LIVE_LINEAGE='${liveLineage}'
ACME_VHOST='${acmeVhost}'
RENEWAL_CONF='${renewalConf}'
UFW_ACME_TAG='${acmeTag}'
ISSUE_LOG=""
ACME_VHOST_ADDED=0
UFW_80_ADDED=0
NGINX_INSTALLED_HERE=0
ISSUED_STANDALONE=0
CUSTOM_CERT_MODE=${customCertMode}
mkdir -p "$(dirname "$CERT_PLAN")"

cert_ok() {
  [ -f "$1" ] && [ -f "$2" ] || return 1
  openssl x509 -checkend 86400 -noout -in "$1" >/dev/null 2>&1
}

link_live() {
  ln -sf "$LIVE_CERT" "$CERT_PLAN"
  ln -sf "$LIVE_KEY" "$KEY_PLAN"
}

port80_listener() {
  ss -H -ltn '( sport = :80 )' 2>/dev/null | head -n 1 || true
}

nginx_listens_80() {
  command -v nginx >/dev/null 2>&1 || return 1
  systemctl is-active --quiet nginx 2>/dev/null || return 1
  ss -H -ltnp '( sport = :80 )' 2>/dev/null | grep -q 'nginx'
}

${renderShellUfwUntaggedAllowPresentFunction()}
ufw_already_allows_80() {
  ufw_untagged_allow_present 80 tcp
}

tls_fail() {
  if [ -n "$ISSUE_LOG" ] && [ -f "$ISSUE_LOG" ]; then
    tail -n 30 "$ISSUE_LOG" >&2 || true
  fi
  if [ "$ACME_VHOST_ADDED" = "1" ] && [ -f "$ACME_VHOST" ]; then
    rm -f "$ACME_VHOST"
    if command -v nginx >/dev/null 2>&1; then
      nginx -t >/dev/null 2>&1 && systemctl reload nginx || true
    fi
  fi
  if [ "$UFW_80_ADDED" = "1" ]; then
${ufwFailCleanup.split("\n").map((l) => `  ${l}`).join("\n")}
  fi
  if [ "$MUST_HAVE" = "1" ]; then exit 1; fi
  echo BACKBONE_TLS=unavailable
  exit 0
}

ensure_acme_ufw() {
  command -v ufw >/dev/null 2>&1 || return 0
  ufw status 2>/dev/null | grep -qi "Status: active" || return 0
  if ufw_already_allows_80; then return 0; fi
  if ufw status numbered 2>/dev/null | grep -q "# $UFW_ACME_TAG$"; then return 0; fi
  if ufw allow 80/tcp comment "$UFW_ACME_TAG" >/dev/null 2>&1; then UFW_80_ADDED=1; fi
}

write_acme_vhost() {
  mkdir -p /var/www/acme "$(dirname "$ACME_VHOST")"
  cat > "$ACME_VHOST" <<NGINX
server {
  listen 80;
  server_name ${domain};
  location /.well-known/acme-challenge/ { root /var/www/acme; }
}
NGINX
  ACME_VHOST_ADDED=1
  if ! nginx -t >/dev/null 2>&1; then
    rm -f "$ACME_VHOST"
    ACME_VHOST_ADDED=0
    return 1
  fi
  systemctl reload nginx
}

finalize_tls() {
  if [ "$CUSTOM_CERT_MODE" != "1" ]; then
    link_live
  fi
  mkdir -p /etc/letsencrypt/renewal-hooks/deploy
  cat > '${hook}' <<HOOK
#!/bin/sh
set -e
RENEWED_LINEAGE="\\\${RENEWED_LINEAGE:-}"
TARGET='${liveLineage}'
if [ "\\\$RENEWED_LINEAGE" != "\\\$TARGET" ]; then exit 0; fi
if systemctl is-active --quiet nginx 2>/dev/null; then nginx -s reload || true; fi
if systemctl is-active --quiet ${xrayUnit} 2>/dev/null; then systemctl restart ${xrayUnit} || true; fi
HOOK
  chmod +x '${hook}'
  systemctl enable certbot.timer 2>/dev/null || true
  systemctl start certbot.timer 2>/dev/null || true
  if [ "$NGINX_NEEDED" = "1" ]; then
    if ! command -v nginx >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
      apt-get update -qq
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends nginx
      NGINX_INSTALLED_HERE=1
    fi
    if ! command -v nginx >/dev/null 2>&1; then
      echo "backbone TLS: nginx required for tier2 but not installed" >&2
      exit 1
    fi
    if [ "$NGINX_INSTALLED_HERE" = "1" ] && [ -f /etc/nginx/sites-enabled/default ]; then
      rm -f /etc/nginx/sites-enabled/default
    fi
    systemctl enable nginx 2>/dev/null || true
    if ! systemctl is-active --quiet nginx 2>/dev/null; then
      systemctl start nginx || { echo "nginx failed to start" >&2; exit 1; }
    fi
    if [ -f "$RENEWAL_CONF" ] && nginx_listens_80; then
      if grep -q 'authenticator = standalone' "$RENEWAL_CONF" 2>/dev/null; then
        write_acme_vhost || true
        if certbot reconfigure --cert-name "$DOMAIN" --webroot -w /var/www/acme --non-interactive 2>/dev/null; then
          :
        else
          sed -i 's/^authenticator = standalone/authenticator = webroot/' "$RENEWAL_CONF" || true
          grep -q '^webroot_path' "$RENEWAL_CONF" || printf '\\nwebroot_path = /var/www/acme,\\n' >> "$RENEWAL_CONF"
        fi
      fi
    fi
  fi
  echo BACKBONE_TLS=available
}

if [ "$CUSTOM_CERT_MODE" = "1" ]; then
  if [ ! -f "$CERT_PLAN" ] || [ ! -f "$KEY_PLAN" ] || ! cert_ok "$CERT_PLAN" "$KEY_PLAN"; then
    echo "backbone TLS: custom cert paths missing or expire within 24h" >&2
    exit 1
  fi
  finalize_tls
  exit 0
fi

if cert_ok "$LIVE_CERT" "$LIVE_KEY"; then
  finalize_tls
  exit 0
fi

if ! command -v certbot >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends certbot
fi

ISSUE_LOG=$(mktemp)
trap 'rm -f "$ISSUE_LOG"' EXIT
ensure_acme_ufw

ISSUE_OK=0
if nginx_listens_80; then
  if write_acme_vhost; then
    if certbot certonly --cert-name "$DOMAIN" -d "$DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email --webroot -w /var/www/acme >"$ISSUE_LOG" 2>&1; then
      ISSUE_OK=1
    fi
  fi
else
  listener=$(port80_listener)
  if [ -n "$listener" ]; then
    ISSUE_OK=0
  elif certbot certonly --cert-name "$DOMAIN" -d "$DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email --standalone >"$ISSUE_LOG" 2>&1; then
    ISSUE_OK=1
    ISSUED_STANDALONE=1
  fi
fi

if [ "$ISSUE_OK" != "1" ] || ! cert_ok "$LIVE_CERT" "$LIVE_KEY"; then
  tls_fail
fi

ensure_acme_ufw
finalize_tls
`;
}