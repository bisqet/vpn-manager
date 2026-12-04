/** Exit-side subscription tree builder + tarball for rathole subs forwarding. */
export function renderExitSubsBuildScript(): string {
  return `#!/bin/bash
set -euo pipefail
ROOT=/root/vpn-subs
STAGE="$ROOT/staging"
OUT="$ROOT/bundle.tar.gz"
rm -rf "$STAGE"
mkdir -p "$STAGE" "$ROOT/users"
if [ -f "$ROOT/subs-users.json" ]; then
  python3 - <<'PY'
import json, os, shutil, tarfile
root = "/root/vpn-subs"
users = json.load(open(os.path.join(root, "subs-users.json"))).get("users", [])
stage = os.path.join(root, "staging")
for u in users:
    tok = u.get("token")
    src = os.path.join(root, "users", tok)
    if not tok or not os.path.isdir(src):
        continue
    dst = os.path.join(stage, tok)
    shutil.copytree(src, dst)
with tarfile.open(os.path.join(root, "bundle.tar.gz"), "w:gz") as tf:
    tf.add(stage, arcname=".")
PY
else
  tar -czf "$OUT" -C "$STAGE" .
fi
`;
}

export function renderExitSubsUsersJson(
  rows: { displayName: string; token: string }[],
): string {
  return JSON.stringify({ users: rows.map((r) => ({ name: r.displayName, token: r.token })) }, null, 2);
}