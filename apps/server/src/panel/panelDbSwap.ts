import { webBasePathPrefix } from "../security/webBasePath";

export function renderWalSafeDbSwapScript(opts: {
  appPort: number;
  webBasePathSlug: string;
  healthPollSeconds?: number;
}): string {
  const slug = opts.webBasePathSlug;
  const prefix = webBasePathPrefix(slug);
  const pollMax = opts.healthPollSeconds ?? 30;
  return `set -euo pipefail
DB=/var/lib/vpn-manager/vpn-manager.sqlite
INCOMING=/var/lib/vpn-manager/vpn-manager.sqlite.incoming
BACKUP_DIR=/var/lib/vpn-manager
TS=$(date +%s)

move_sidecars() {
  local base="$1"
  local dest="$2"
  for ext in -wal -shm -journal; do
    if [ -f "\${base}\${ext}" ]; then
      mv -f "\${base}\${ext}" "\${dest}\${ext}"
    fi
  done
}

if [ ! -f "$INCOMING" ]; then
  echo SWAP_FAIL=missing_incoming
  exit 1
fi

if ! command -v sqlite3 >/dev/null 2>&1; then
  echo SWAP_FAIL=no_sqlite3
  exit 1
fi
integrity=$(sqlite3 "$INCOMING" "PRAGMA integrity_check;" 2>&1 | head -1)
if [ "$integrity" != "ok" ]; then
  echo SWAP_FAIL=integrity
  echo "$integrity"
  rm -f "$INCOMING" || true
  exit 1
fi

if systemctl is-active vpn-manager.service >/dev/null 2>&1 || systemctl is-enabled vpn-manager.service >/dev/null 2>&1; then
  systemctl stop vpn-manager.service 2>/dev/null || systemctl stop vpn-manager.service || true
fi
sleep 1

BACKUP="$BACKUP_DIR/vpn-manager.sqlite.pre-swap-$TS"
if [ -f "$DB" ]; then
  mv -f "$DB" "$BACKUP"
  move_sidecars "$DB" "$BACKUP"
fi
mv -f "$INCOMING" "$DB"
chmod 600 "$DB"
rm -f "$INCOMING" || true

systemctl daemon-reload 2>/dev/null || true
systemctl enable vpn-manager.service 2>/dev/null || true
if ! systemctl start vpn-manager.service; then
  echo SWAP_FAIL=service_start
  journalctl -u vpn-manager.service -n 40 --no-pager 2>/dev/null || true
  if [ -f "$BACKUP" ]; then
    systemctl stop vpn-manager.service 2>/dev/null || true
    rm -f "$DB" || true
    for ext in -wal -shm -journal; do rm -f "$DB$ext" || true; done
    mv -f "$BACKUP" "$DB"
    move_sidecars "$BACKUP" "$DB"
    chmod 600 "$DB" || true
    systemctl start vpn-manager.service || true
  elif [ -f "$DB" ]; then
    rm -f "$DB" || true
    for ext in -wal -shm -journal; do rm -f "$DB$ext" || true; done
  fi
  exit 1
fi

sleep 2
ok=0
i=0
while [ "$i" -lt ${pollMax} ]; do
  code=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:${opts.appPort}${prefix}api/auth/me" 2>/dev/null || echo 000)
  if [ "$code" = "200" ] || [ "$code" = "401" ]; then
    ok=1
    break
  fi
  sleep 1
  i=$((i + 1))
done
if [ "$ok" != "1" ]; then
  echo SWAP_FAIL=health
  echo HTTP_CODE=$code
  journalctl -u vpn-manager.service -n 40 --no-pager 2>/dev/null || true
  if [ -f "$BACKUP" ]; then
    systemctl stop vpn-manager.service 2>/dev/null || true
    rm -f "$DB" || true
    for ext in -wal -shm -journal; do rm -f "$DB$ext" || true; done
    mv -f "$BACKUP" "$DB"
    move_sidecars "$BACKUP" "$DB"
    chmod 600 "$DB" || true
    systemctl start vpn-manager.service || true
  elif [ -f "$DB" ]; then
    rm -f "$DB" || true
    for ext in -wal -shm -journal; do rm -f "$DB$ext" || true; done
  fi
  exit 1
fi
echo SWAP_OK
`;
}

export function renderDbSidecarBackupScript(sqlitePath: string, backupBase: string): string {
  const db = sqlitePath.replace(/'/g, "'\\''");
  const bak = backupBase.replace(/'/g, "'\\''");
  return `set -e
if [ -f '${db}' ]; then
  mv -f '${db}' '${bak}'
  for ext in -wal -shm -journal; do
    if [ -f '${db}'"\$ext" ]; then mv -f '${db}'"\$ext" '${bak}'"\$ext"; fi
  done
fi
`;
}