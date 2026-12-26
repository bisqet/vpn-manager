/** Atomic nginx snippet write + test + reload (rollback on failure). */

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function renderTransactionalNginxSnippetApplyScript(args: {
  snippetPath: string;
  snippetContent: string;
}): string {
  const pathQ = shellQuote(args.snippetPath);
  return `set -euo pipefail
SNIPPET=${pathQ}
BACKUP="$SNIPPET.vpn-manager.bak"
if [ -f "$SNIPPET" ]; then cp "$SNIPPET" "$BACKUP"; fi
install -d -m 755 "$(dirname "$SNIPPET")"
cat > "$SNIPPET" <<'VPN_MANAGER_NGINX_SNIPPET_EOF'
${args.snippetContent}
VPN_MANAGER_NGINX_SNIPPET_EOF
rollback() {
  if [ -f "$BACKUP" ]; then mv "$BACKUP" "$SNIPPET"; else rm -f "$SNIPPET"; fi
}
trap rollback ERR
if ! nginx -t >/dev/null 2>&1; then
  rollback
  trap - ERR
  nginx -t 2>&1 || true
  echo "nginx -t failed after writing $SNIPPET" >&2
  exit 1
fi
trap - ERR
rm -f "$BACKUP"
if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet nginx 2>/dev/null; then
  systemctl reload nginx
elif nginx -s reload 2>/dev/null; then
  :
fi
`;
}