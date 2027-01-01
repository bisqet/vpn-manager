import { chmodSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { panelPublicHealthCheckPath } from "./panelNginx";
import { renderStandbySubscriptionCacheResetShell } from "../subscriptions/subscriptionCache";

/** Filenames must match `vpn-manager.sqlite.pre-swap-<digits>` exactly (no extra suffix). */
export const PRE_SWAP_BACKUP_BASENAME_RE = /^vpn-manager\.sqlite\.pre-swap-(\d+)$/;

export const PRE_SWAP_BACKUP_KEEP_COUNT = 3;

const PRE_SWAP_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

function unlinkSidecars(basePath: string): void {
  for (const ext of PRE_SWAP_SIDECAR_SUFFIXES) {
    try {
      unlinkSync(`${basePath}${ext}`);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Keep the newest pre-swap backups next to the configured database; delete older ones and sidecars.
 * Errors are swallowed so startup or swap scripts are not blocked.
 */
export function prunePreSwapDbBackups(databasePath: string, keep = PRE_SWAP_BACKUP_KEEP_COUNT): void {
  try {
    const dir = dirname(databasePath);
    const entries = readdirSync(dir, { withFileTypes: true });
    const backups: { ts: number; path: string }[] = [];
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const m = PRE_SWAP_BACKUP_BASENAME_RE.exec(ent.name);
      if (!m) continue;
      backups.push({ ts: Number(m[1]), path: join(dir, ent.name) });
    }
    backups.sort((a, b) => b.ts - a.ts);
    for (const { path } of backups.slice(0, keep)) {
      try {
        chmodSync(path, 0o600);
      } catch {
        /* ignore */
      }
    }
    for (const { path } of backups.slice(keep)) {
      try {
        unlinkSync(path);
      } catch {
        /* ignore */
      }
      unlinkSidecars(path);
    }
  } catch {
    /* ignore */
  }
}

export function renderPreSwapBackupPruneShell(backupDirShellExpr = "$BACKUP_DIR"): string {
  return `prune_pre_swap_backups() {
  local keep=3
  local dir=${backupDirShellExpr}
  shopt -s nullglob
  local candidates=( "$dir"/vpn-manager.sqlite.pre-swap-[0-9]* )
  shopt -u nullglob
  local -a sorted=()
  local f base ts
  for f in "\${candidates[@]}"; do
    base=$(basename "$f")
    if [[ "$base" =~ ^vpn-manager\\.sqlite\\.pre-swap-[0-9]+$ ]]; then
      ts="\${base##*.pre-swap-}"
      sorted+=("$ts:$f")
    fi
  done
  if [ "\${#sorted[@]}" -le "$keep" ]; then
    for entry in "\${sorted[@]}"; do
      f="\${entry#*:}"
      chmod 600 "$f" 2>/dev/null || true
    done
    return 0
  fi
  IFS=$'\\n'
  local ordered=($(printf '%s\\n' "\${sorted[@]}" | sort -t: -k1 -n))
  unset IFS
  local i total=\${#ordered[@]}
  local drop=$((total - keep))
  for ((i=0; i<drop; i++)); do
    f="\${ordered[i]#*:}"
    rm -f "$f" 2>/dev/null || true
    for ext in -wal -shm -journal; do rm -f "$f$ext" 2>/dev/null || true; done
  done
  for ((i=drop; i<total; i++)); do
    f="\${ordered[i]#*:}"
    chmod 600 "$f" 2>/dev/null || true
  done
}
prune_pre_swap_backups || true
`;
}

export function renderWalSafeDbSwapScript(opts: {
  appPort: number;
  webBasePathSlug: string;
  healthPollSeconds?: number;
}): string {
  const healthPath = panelPublicHealthCheckPath(opts.webBasePathSlug);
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

${renderStandbySubscriptionCacheResetShell()}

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
  code=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:${opts.appPort}${healthPath}" 2>/dev/null || echo 000)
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
${renderPreSwapBackupPruneShell()}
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