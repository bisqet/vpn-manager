export function renderCdnOriginPreflightShell(args: {
  deliveryDomain: string;
  nginxConfPath: string;
  serverLabel: string;
}): string {
  const domain = args.deliveryDomain.replace(/'/g, "'\\''");
  const confPath = args.nginxConfPath.replace(/'/g, "'\\''");
  const label = args.serverLabel.replace(/'/g, "'\\''");
  return `if [ ! -f "/etc/letsencrypt/live/${domain}/fullchain.pem" ] || [ ! -f "/etc/letsencrypt/live/${domain}/privkey.pem" ]; then
  echo "Missing TLS certificate for CDN delivery domain ${domain} on ${label} (expected /etc/letsencrypt/live/${domain}/)" >&2
  exit 1
fi
if command -v nginx >/dev/null 2>&1; then
  for f in /etc/nginx/sites-enabled/* /etc/nginx/conf.d/*.conf; do
    [ -e "$f" ] || continue
    case "$f" in
      ${confPath}) continue ;;
      */vpn-manager-*.conf) continue ;;
    esac
    if grep -q "server_name.*\\b${domain}\\b" "$f" 2>/dev/null; then
      echo "Delivery domain ${domain} already has an nginx server_name in $f (not managed by VPN Manager)" >&2
      exit 1
    fi
  done
fi
`;
}