/** Remote probe script: docker mounts, sidecar configs, panel DB, systemd AWG. Outputs JSON on stdout. */
export const LIVE_IMPORT_DOCKER_PROBE_SCRIPT = `#!/bin/bash
set -euo pipefail
python3 - <<'PY'
import json, os, re, sqlite3, subprocess, sys

def run(cmd):
    try:
        return subprocess.check_output(cmd, shell=True, stderr=subprocess.DEVNULL, text=True)
    except Exception:
        return ""

def docker_names_images():
    out = run("docker ps --format '{{.Names}}\\t{{.Image}}' 2>/dev/null")
    rows = []
    for line in out.splitlines():
        parts = line.split("\\t", 1)
        if len(parts) == 2:
            rows.append({"name": parts[0], "image": parts[1]})
    return rows

def inspect_mounts(name):
    raw = run(f"docker inspect {name} --format '{{{{json .Mounts}}}}' 2>/dev/null")
    if not raw.strip():
        return []
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return []

def find_mount_path(name, dest_substr):
    for m in inspect_mounts(name):
        dst = m.get("Destination") or ""
        src = m.get("Source") or ""
        if dest_substr in dst and src:
            return src
    return None

def read_file(path):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return None

def parse_hy2_obfs(yaml_text):
    if not yaml_text:
        return None
    m = re.search(r"salamander:\\s*\\n\\s*password:\\s*(\\S+)", yaml_text)
    return m.group(1) if m else None

def parse_tuic_tls(tuic_json_text):
    if not tuic_json_text:
        return None, None
    try:
        doc = json.loads(tuic_json_text)
        tls = ((doc.get("inbounds") or [{}])[0]).get("tls") or {}
        return tls.get("certificate_path"), tls.get("key_path")
    except json.JSONDecodeError:
        return None, None

containers = docker_names_images()
sidecar = {}
for c in containers:
    n, img = c["name"], c["image"].lower()
    if "hysteria" in img or "hy2" in n:
        if "b" in n or "16443" in n:
            slot = "hy2b"
        else:
            slot = "hy2"
        root = find_mount_path(n, "/etc/hysteria") or find_mount_path(n, "/config") or find_mount_path(n, "/root")
        for cfg in ("/root/test-hy2-b/config.yaml", "/root/test-hy2/config.yaml", "config.yaml"):
            if slot == "hy2b" and "hy2-b" not in cfg and cfg.endswith("hy2/config"):
                continue
            if slot == "hy2" and "hy2-b" in cfg:
                continue
            host = root
            if host and not cfg.startswith("/"):
                p = os.path.join(host, cfg)
            else:
                p = cfg if cfg.startswith("/") else None
            if p and os.path.isfile(p):
                sidecar[slot] = {"mode": "docker", "container": n, "configPath": p, "config": read_file(p)}
                break
    if "tuic" in n or "sing-box" in img and "tuic" in n:
        root = find_mount_path(n, "/etc/sing-box") or find_mount_path(n, "/config")
        for rel in ("/root/test-tuic/config.json", "config.json"):
            p = os.path.join(root, rel.lstrip("/")) if root else rel
            if os.path.isfile(p):
                sidecar["tuic"] = {"mode": "docker", "container": n, "configPath": p, "config": read_file(p)}
                break
    if "caddy" in img or "selfsteal" in n:
        sidecar["selfsteal"] = {"mode": "docker", "container": n, "image": img}

# Host paths used on hand-built pairs
for host_path, slot in [
    ("/root/test-hy2/config.yaml", "hy2"),
    ("/root/test-hy2-b/config.yaml", "hy2b"),
    ("/root/test-tuic/config.json", "tuic"),
]:
    if slot not in sidecar and os.path.isfile(host_path):
        sidecar[slot] = {"mode": "docker", "configPath": host_path, "config": read_file(host_path)}

ss_out = run("ss -lntuH 2>/dev/null") + "\\n" + run("ss -lunH 2>/dev/null")

awg_systemd = False
for unit in run("systemctl list-units --type=service --all 2>/dev/null").splitlines():
    if re.search(r"amnezia|awg", unit, re.I):
        awg_systemd = True
        break
if awg_systemd:
    sidecar["awg"] = {"mode": "systemd"}

panel_db_paths = []
xui_container = None
for c in containers:
    if c["name"] == "3x-ui" or "3x-ui" in c["image"].lower():
        xui_container = c["name"]
        db_host = find_mount_path(c["name"], "/etc/x-ui") or find_mount_path(c["name"], "/db")
        if db_host:
            for rel in ("x-ui.db", "db/x-ui.db", "3x-ui.db"):
                p = os.path.join(db_host, rel) if not db_host.endswith(".db") else db_host
                if os.path.isfile(p):
                    panel_db_paths.append(p)
        break
if not panel_db_paths:
    for p in ("/root/3x-ui/db/x-ui.db", "/etc/x-ui/x-ui.db"):
        if os.path.isfile(p):
            panel_db_paths.append(p)

panel = {"dbPath": None, "inbounds": [], "clients": [], "clientInbounds": [], "clientTraffics": [], "error": None}
for p in panel_db_paths:
    try:
        con = sqlite3.connect(f"file:{p}?mode=ro", uri=True)
        cur = con.cursor()
        panel["dbPath"] = p
        cols = [r[1] for r in cur.execute("pragma table_info(inbounds)").fetchall()]
        inbound_rows = cur.execute("SELECT * FROM inbounds").fetchall()
        names = [d[0] for d in cur.description]
        for row in inbound_rows:
            panel["inbounds"].append(dict(zip(names, row)))
        try:
            ccols = [r[1] for r in cur.execute("pragma table_info(clients)").fetchall()]
            for row in cur.execute("SELECT * FROM clients").fetchall():
                panel["clients"].append(dict(zip(ccols, row)))
        except sqlite3.Error:
            pass
        try:
            for row in cur.execute("SELECT * FROM client_inbounds").fetchall():
                panel["clientInbounds"].append(dict(zip([d[0] for d in cur.description], row)))
        except sqlite3.Error:
            pass
        try:
            tcols = [r[1] for r in cur.execute("pragma table_info(client_traffics)").fetchall()]
            for row in cur.execute("SELECT * FROM client_traffics").fetchall():
                panel["clientTraffics"].append(dict(zip(tcols, row)))
        except sqlite3.Error:
            pass
        con.close()
        break
    except sqlite3.Error as e:
        panel["error"] = str(e)

if not panel["dbPath"] and not panel["inbounds"]:
    panel["error"] = panel["error"] or "panel database not found"

print(json.dumps({
    "containers": containers,
    "sidecar": sidecar,
    "ss": ss_out,
    "awgSystemd": awg_systemd,
    "panel": panel,
    "xuiContainer": xui_container,
}))
PY
`;

export type DockerProbeSidecarSlot = {
  mode: "docker" | "systemd";
  container?: string;
  configPath?: string;
  config?: string | null;
  image?: string;
};

export type DockerProbeResult = {
  containers: { name: string; image: string }[];
  sidecar: Record<string, DockerProbeSidecarSlot>;
  ss: string;
  awgSystemd: boolean;
  panel: {
    dbPath: string | null;
    inbounds: Record<string, unknown>[];
    clients: Record<string, unknown>[];
    clientInbounds: Record<string, unknown>[];
    clientTraffics: Record<string, unknown>[];
    error: string | null;
  };
  xuiContainer: string | null;
};

export function parseDockerProbeJson(stdout: string): DockerProbeResult {
  const trimmed = stdout.trim();
  const jsonLine = [...trimmed.split("\n")].reverse().find((l) => l.startsWith("{")) ?? trimmed;
  if (!jsonLine.startsWith("{")) {
    throw new Error(`docker probe: invalid JSON output: ${trimmed.slice(0, 200)}`);
  }
  return JSON.parse(jsonLine) as DockerProbeResult;
}