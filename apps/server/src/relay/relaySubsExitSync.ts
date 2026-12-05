/** Exit-side subscription tree builder + tarball for rathole subs forwarding. */
export function renderExitSubsHttpServerPy(syncKey: string): string {
  return `#!/usr/bin/env python3
# vpn-manager exit subs bundle HTTP (e2e / rathole subs tunnel)
import os
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
ROOT="/root/vpn-subs"
KEY="${syncKey}"
class H(BaseHTTPRequestHandler):
    server_version="nginx"; sys_version=""
    def log_message(self,*a): pass
    def do_GET(self):
        want=f"/{KEY}/bundle.tar.gz"
        if self.path.split("?")[0]!=want or not os.path.isfile(os.path.join(ROOT,"bundle.tar.gz")):
            self.send_response(404); self.end_headers(); return
        body=open(os.path.join(ROOT,"bundle.tar.gz"),"rb").read()
        self.send_response(200)
        self.send_header("Content-Type","application/gzip")
        self.send_header("Content-Length",str(len(body)))
        self.end_headers()
        self.wfile.write(body)
if __name__=="__main__":
    bind=os.environ.get("VPN_SUBS_HTTP_BIND","127.0.0.1")
    ThreadingHTTPServer((bind,8445),H).serve_forever()
`;
}

export function renderExitSubsPromoteScript(): string {
  return `#!/bin/bash
set -euo pipefail
inc=/var/lib/vpn-subs/incoming
cur=/var/lib/vpn-subs/current
mkdir -p "$inc" "$cur"
shopt -s nullglob
for d in "$inc"/*/ ; do
  name=$(basename "$d")
  rm -rf "$cur/$name"
  cp -a "$d" "$cur/"
done
`;
}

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