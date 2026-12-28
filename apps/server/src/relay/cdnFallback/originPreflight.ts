export function renderCdnOriginPreflightShell(args: {
  deliveryDomain: string;
  nginxConfPath: string;
  serverLabel: string;
}): string {
  const domain = args.deliveryDomain.replace(/'/g, "'\\''");
  const confPath = args.nginxConfPath.replace(/'/g, "'\\''");
  const label = args.serverLabel.replace(/'/g, "'\\''");
  return `set -euo pipefail
DOMAIN='${domain}'
CONF_PATH='${confPath}'
if [ ! -f "/etc/letsencrypt/live/${domain}/fullchain.pem" ] || [ ! -f "/etc/letsencrypt/live/${domain}/privkey.pem" ]; then
  echo "Missing TLS certificate for CDN delivery domain ${domain} on ${label} (expected /etc/letsencrypt/live/${domain}/)" >&2
  exit 1
fi
if command -v nginx >/dev/null 2>&1; then
  for f in /etc/nginx/sites-enabled/* /etc/nginx/conf.d/*.conf; do
    [ -e "$f" ] || continue
    case "$f" in
      "$CONF_PATH") continue ;;
    esac
    header="$(head -n 1 "$f" 2>/dev/null || true)"
    if printf '%s' "$header" | grep -q '^# vpn-manager CDN origin ('; then
      continue
    fi
    if awk -v d="$DOMAIN" '
      $1 == "server_name" {
        for (i = 2; i <= NF; i++) {
          t = $i
          sub(/;$/, "", t)
          if (t == d) { found = 1 }
        }
      }
      END { exit(found ? 0 : 1) }
    ' "$f" 2>/dev/null; then
      echo "Delivery domain ${domain} already has an nginx server_name in $f (not managed by VPN Manager)" >&2
      exit 1
    fi
  done
fi
`;
}