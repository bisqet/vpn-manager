import type { RelayPairConfig } from "./types";
import { subsUsersJsonShape } from "./liveImportMerge";

/** Exit-side subscription tree builder + tarball for rathole subs forwarding. */
export function renderExitSubsHttpServerPy(syncKey: string, listenPort = 8445): string {
  return `#!/usr/bin/env python3
# vpn-manager exit subs bundle HTTP (e2e / rathole subs tunnel)
import os
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
ROOT="/root/vpn-subs"
FALLBACK_KEY=${JSON.stringify(syncKey)}
def _load_sync_key():
    override = os.environ.get("VPN_SUBS_SYNC_KEY_PATH", "").strip()
    paths = []
    if override:
        paths.append(override)
    if os.path.isdir(ROOT):
        for name in sorted(os.listdir(ROOT)):
            if not name.startswith("p"):
                continue
            p = os.path.join(ROOT, name, "synckey")
            if os.path.isfile(p):
                paths.append(p)
    paths.append(os.path.join(ROOT, "synckey"))
    for p in paths:
        if os.path.isfile(p):
            return open(p).read().strip()
    return FALLBACK_KEY
KEY=_load_sync_key()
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
    ThreadingHTTPServer((bind,${listenPort}),H).serve_forever()
`;
}

export function renderExitSubsPromoteScript(opts?: {
  subscriptionsDir?: string;
  usersJsonPath?: string;
}): string {
  const subsDir = opts?.subscriptionsDir ?? "/var/lib/vpn-subs";
  const usersJson = opts?.usersJsonPath ?? "/root/vpn-subs/subs-users.json";
  return `#!/bin/bash
set -euo pipefail
inc=${subsDir}/incoming
rel=${subsDir}/releases
cur=${subsDir}/current
users_json=${usersJson}
keep=5
mkdir -p "$inc" "$rel"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
dest="$rel/$stamp"
mkdir -p "$dest"
shopt -s nullglob
has=0
for d in "$inc"/*/ ; do
  has=1
  name=$(basename "$d")
  rm -rf "$dest/$name"
  cp -a "$d" "$dest/"
done
if [ "$has" -eq 0 ]; then
  echo "vpn-subs-promote: empty incoming bundle, skipping" >&2
  exit 0
fi
active_tokens=""
if [ -f "$users_json" ]; then
  active_tokens=$(python3 - <<'PY'
import json,sys
raw=open(sys.argv[1]).read()
try:
  doc=json.loads(raw)
except json.JSONDecodeError:
  print(""); raise SystemExit(0)
users=doc if isinstance(doc,list) else doc.get("users") or []
print(" ".join(u.get("token","") for u in users if u.get("token")))
PY
"$users_json")
fi
# Legacy labs created current/ as a real directory; releases layout needs a symlink.
if [ -d "$cur" ] && [ ! -L "$cur" ]; then
  rm -rf "$cur"
fi
tmp_link="$rel/.current-swap"
ln -sfn "$dest" "$tmp_link"
mv -Tf "$tmp_link" "$cur"
for old in "$dest"/*/; do
  tok=$(basename "$old")
  if [ -n "$active_tokens" ] && ! echo "$active_tokens" | grep -qw "$tok"; then
    rm -rf "$old"
  fi
done
ls -1dt "$rel"/*/ 2>/dev/null | tail -n +$((keep+1)) | xargs -r rm -rf
rm -rf "$inc"/*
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
import json, os, shutil, sys, tarfile
root = "/root/vpn-subs"
raw = open(os.path.join(root, "subs-users.json")).read()
doc = json.loads(raw)
users = doc if isinstance(doc, list) else doc.get("users", [])
stage = os.path.join(root, "staging")
for u in users:
    tok = u.get("token")
    src = os.path.join(root, "users", tok)
    if not tok or not os.path.isdir(src):
        continue
    dst = os.path.join(stage, tok)
    shutil.copytree(src, dst)
with tarfile.open(os.path.join(root, "bundle.tar.gz"), "w:gz") as tf:
    if os.listdir(stage):
        tf.add(stage, arcname=".")
    else:
        print("vpn-subs-build-exit: no subscriber dirs staged; writing empty bundle", file=sys.stderr)
        sys.exit(1)
PY
else
  echo "vpn-subs-build-exit: missing subs-users.json" >&2
  exit 1
fi
`;
}

export type SubsUsersJsonRow = {
  displayName: string;
  token: string;
  emails?: string[];
  links?: string[];
  xrayJson?: string;
  singboxJson?: string;
  clashJson?: string | null;
};

export function renderExitSubsUsersJson(
  config: RelayPairConfig,
  rows: SubsUsersJsonRow[],
  rawExisting?: string,
): string {
  if (rawExisting?.trim()) {
    const { body } = subsUsersJsonShape(config, rawExisting);
    return body;
  }
  if (rows.length === 0 && config.adoption?.subsUsersJsonSnapshot?.trim()) {
    return config.adoption.subsUsersJsonSnapshot;
  }
  const useArray = config.adoption?.subsUsersArrayFormat === true;
  if (useArray) {
    return (
      JSON.stringify(
        rows.map((r) => ({
          name: r.displayName,
          token: r.token,
          emails: r.emails ?? [],
          links: r.links ?? [],
          xray: r.xrayJson ? JSON.parse(r.xrayJson) : {},
          singbox: r.singboxJson ? JSON.parse(r.singboxJson) : {},
          clash: r.clashJson ? JSON.parse(r.clashJson) : null,
        })),
        null,
        2,
      ) + "\n"
    );
  }
  return JSON.stringify({ users: rows.map((r) => ({ name: r.displayName, token: r.token })) }, null, 2) + "\n";
}