import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  chmodSync,
  rmSync,
  readFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair } from "./portAllocator";
import { buildRelayRenderContext } from "./relayRenderContext";
import {
  isolatedBackboneTlsNginxNeeded,
  renderIsolatedBackboneTlsProvisionScript,
} from "./xrayTieredBackbone/isolatedBackboneTls";
import { resolveTier2TlsPlan, defaultSslipDomainForExit } from "./xrayTieredBackbone/tier2Domain";
import type { EffectiveBackboneNetworkMode } from "../vpn/networkEnvironment";
import { isolatedAcmeUfwTag } from "./isolatedRelayFirewall";
import { buildExitRelayApplyPhases } from "./applyPhases";
import { backboneLayout } from "./relayBackboneLayout";

function bashN(script: string): void {
  const r = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
  expect(r.status).toBe(0);
}

function linkCoreutilsBin(coreutilsDir: string): void {
  mkdirSync(coreutilsDir, { recursive: true });
  const names = [
    "bash",
    "awk",
    "grep",
    "sed",
    "cat",
    "rm",
    "mkdir",
    "dirname",
    "ln",
    "chmod",
    "mktemp",
    "tail",
    "head",
    "openssl",
    "readlink",
    "cp",
    "mv",
    "touch",
    "sleep",
    "sh",
  ];
  for (const name of names) {
    const src = `/usr/bin/${name}`;
    const dest = join(coreutilsDir, name);
    if (!existsSync(dest) && existsSync(src)) {
      symlinkSync(src, dest);
    }
  }
}

function isolatedTestPath(bin: string, root: string): string {
  const coreutilsDir = join(root, "coreutils");
  linkCoreutilsBin(coreutilsDir);
  return `${bin}:${coreutilsDir}`;
}

function seedIsolatedPair(db: Database, pairId: number) {
  const ins = db.query<{ id: number }, [string, string]>(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status, panel_hostname)
     VALUES (?, ?, 22, 'root', x'00', x'00', 'working', '203.0.113.2') RETURNING id`,
  );
  const entry = ins.get("entry", "entry.fix6a.test")!.id;
  const exit = ins.get("exit", "exit.fix6a.test")!.id;
  db.query(
    `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
     VALUES (?, ?, ?, ?, '{}', x'00', x'00')`,
  ).run(pairId, `pair-${pairId}`, entry, exit);
  const allocatedPorts = allocatePortsForPair(db, {
    pairId,
    entryProfileId: entry,
    exitProfileId: exit,
    shareBackbone: true,
  });
  const config = withDefaultRelayConfig({
    name: `pair-${pairId}`,
    entryAddresses: { ipv4: "203.0.113.1" },
    exitAddresses: { ipv4: "203.0.113.2", tlsName: defaultSslipDomainForExit("203.0.113.2") },
    allocatedPorts,
  });
  return { entry, exit, config };
}

function localizeTlsScript(script: string, root: string): string {
  return script
    .replaceAll("/etc/letsencrypt", `${root}/etc/letsencrypt`)
    .replaceAll("/etc/nginx", `${root}/etc/nginx`)
    .replaceAll("/var/www/acme", `${root}/var/www/acme`)
    .replaceAll("/etc/vpn-relay", `${root}/etc/vpn-relay`);
}

function nginxStubBody(root: string, requireInstallMarker: boolean): string {
  const installGuard = requireInstallMarker
    ? `[ -f "${root}/nginx-installed" ] || { echo "nginx: not installed" >&2; exit 127; }\n`
    : "";
  return `#!/usr/bin/env bash
set -euo pipefail
${installGuard}case "\${1:-}" in
  -t|-s) exit 0 ;;
  *) exit 0 ;;
esac
`;
}

function writeNginxStub(bin: string, root: string, opts?: { requireInstallMarker?: boolean }): void {
  writeFileSync(join(bin, "nginx"), nginxStubBody(root, opts?.requireInstallMarker ?? true));
  chmodSync(join(bin, "nginx"), 0o755);
}

function writeStubScripts(bin: string, root: string): void {
  const write = (name: string, body: string) => {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  };

  write(
    "apt-get",
    `#!/usr/bin/env bash
set -euo pipefail
ROOT="${root}"
BIN="${bin}"
args="$*"
if [[ "$args" == *"update"* ]]; then exit 0; fi
if [[ "$args" == *"nginx"* ]]; then
  touch "$ROOT/nginx-installed"
  mkdir -p "$ROOT/etc/nginx/sites-enabled"
  echo default > "$ROOT/etc/nginx/sites-enabled/default"
  cat > "$BIN/nginx" <<'NGX'
#!/usr/bin/env bash
set -euo pipefail
[ -f "${root}/nginx-installed" ] || { echo "nginx: not installed" >&2; exit 127; }
case "\${1:-}" in
  -t|-s) exit 0 ;;
  *) exit 0 ;;
esac
NGX
  chmod +x "$BIN/nginx"
fi
if [[ "$args" == *"certbot"* ]]; then
  touch "$ROOT/certbot-via-apt"
fi
exit 0
`,
  );

  write(
    "systemctl",
    `#!/usr/bin/env bash
set -euo pipefail
ROOT="${root}"
unit_from_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      -q|--quiet|-*) shift ;;
      *) echo "$1"; return 0 ;;
    esac
  done
}
case "\${1:-}" in
  is-active)
    shift
    u="$(unit_from_args "$@")"
    if [ "$u" = "nginx" ] && [ -f "$ROOT/nginx-active" ]; then exit 0; fi
    exit 3
    ;;
  is-enabled|enable|start|reload) exit 0 ;;
  *) exit 0 ;;
esac
`,
  );

  write(
    "ss",
    `#!/usr/bin/env bash
set -euo pipefail
ROOT="${root}"
if [ -f "$ROOT/ss-nginx-on-80" ] && [[ "$*" == *ltnp* ]]; then
  echo 'LISTEN 0 128 *:80 *:* users:(("nginx",pid=1,fd=1))'
fi
`,
  );

  write(
    "certbot",
    `#!/usr/bin/env bash
set -euo pipefail
ROOT="${root}"
LOG="$ROOT/certbot-args.log"
echo "$0 $*" >> "$LOG"
cmd="\${1:-}"
shift || true
if [ "$cmd" = "certonly" ]; then
  domain=""
  webroot=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --cert-name|-d) domain="$2"; shift 2 ;;
      -w) webroot="$2"; shift 2 ;;
      --webroot) shift ;;
      --webroot-path) webroot="$2"; shift 2 ;;
      -w*) webroot="\${1#-w}"; shift ;;
      *) shift ;;
    esac
  done
  [ -n "$domain" ] || exit 1
  if [ -f "$ROOT/certbot-should-fail" ]; then exit 1; fi
  live="$ROOT/etc/letsencrypt/live/$domain"
  mkdir -p "$live"
  openssl req -x509 -newkey rsa:2048 -nodes \\
    -keyout "$live/privkey.pem" -out "$live/fullchain.pem" \\
    -days 30 -subj "/CN=$domain" 2>/dev/null
  mkdir -p "$ROOT/etc/letsencrypt/renewal"
  if [ -n "$webroot" ]; then
    echo "authenticator = webroot" > "$ROOT/etc/letsencrypt/renewal/$domain.conf"
    echo "webroot_path = $webroot" >> "$ROOT/etc/letsencrypt/renewal/$domain.conf"
  else
    echo "authenticator = standalone" > "$ROOT/etc/letsencrypt/renewal/$domain.conf"
  fi
  exit 0
fi
if [ "$cmd" = "reconfigure" ]; then exit 0; fi
exit 0
`,
  );

  write(
    "ufw",
    `#!/usr/bin/env bash
set -euo pipefail
ROOT="${root}"
state="$ROOT/ufw.state"
rules="$ROOT/ufw.rules"
touch "$state"
touch "$rules"
ufw_cmd="\${1:-}"
case "$ufw_cmd" in
  status)
    if [ "\${2:-}" = "numbered" ]; then
      cat "$rules"
      exit 0
    fi
    echo "Status: active"
  {
    grep -v '^\\[' "$rules" | while read -r line; do
      [ -n "$line" ] || continue
      echo "$line" | sed 's/ ALLOW IN / ALLOW /'
    done
  } 2>/dev/null || true
    exit 0
    ;;
  allow)
    if [[ "$*" == *"80/tcp"* ]]; then
      n=1
      if grep -q '^\\[' "$rules"; then
        n=$(($(grep -c '^\\[' "$rules") + 1))
      fi
      tag=""
      prev=""
      for arg in "$@"; do
        if [ "$prev" = "comment" ]; then tag="$arg"; fi
        prev="$arg"
      done
      echo "[ $n] 80/tcp ALLOW IN Anywhere             # $tag" >> "$rules"
    fi
    exit 0
    ;;
  --force)
    if [ "\${2:-}" = "delete" ]; then
      num="\${3:-}"
      awk -v n="$num" '
        /\\[/ {
          line = $0
          sub(/^[^[]*\\[ */, "", line)
          sub(/\\].*/, "", line)
          if (line + 0 == n + 0) next
        }
        { print }
      ' "$rules" > "$rules.tmp" && mv "$rules.tmp" "$rules"
    fi
    exit 0
    ;;
esac
exit 0
`,
  );
}

function runLocalizedProvision(
  script: string,
  setup?: (root: string, bin: string) => void,
  opts?: { keepRoot?: boolean },
): { status: number | null; stdout: string; stderr: string; root: string } {
  const root = mkdtempSync(join(tmpdir(), "vpnmgr-tls6a-"));
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeStubScripts(bin, root);
  setup?.(root, bin);
  const localized = localizeTlsScript(script, root);
  const scriptPath = join(root, "provision.sh");
  writeFileSync(scriptPath, localized);
  chmodSync(scriptPath, 0o755);
  const r = spawnSync("bash", [scriptPath], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: isolatedTestPath(bin, root),
      VPNMGR_TLS_ROOT: root,
    },
  });
  const out = { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", root };
  if (!opts?.keepRoot) {
    rmSync(root, { recursive: true, force: true });
  }
  return out;
}

function renderScriptForPair(
  db: Database,
  pairId: number,
  mode: EffectiveBackboneNetworkMode,
  configPatch?: Record<string, unknown>,
): { script: string; plan: ReturnType<typeof resolveTier2TlsPlan>; ctx: ReturnType<typeof buildRelayRenderContext> } {
  const { entry, exit, config } = seedIsolatedPair(db, pairId);
  const configMerged = configPatch ? { ...config, ...configPatch } : config;
  const ctx = buildRelayRenderContext({
    pairId,
    entryProfileId: entry,
    exitProfileId: exit,
    config: configMerged,
  });
  const plan = resolveTier2TlsPlan(configMerged, ctx)!;
  const script = renderIsolatedBackboneTlsProvisionScript(plan, configMerged, ctx, {
    effectiveBackboneMode: mode,
  });
  return { script, plan, ctx };
}

describe("isolated relay fix-6a backbone TLS", () => {
  test("script header sets RENEWAL_CONF and passes bash -n", () => {
    const db = new Database(":memory:");
    migrate(db);
    const { script } = renderScriptForPair(db, 1, "censored");
    expect(script).toContain("RENEWAL_CONF=");
    bashN(script);
  });

  test("nginx need follows effective ladder (free mode skips nginx)", () => {
    const db = new Database(":memory:");
    migrate(db);
    const { entry, exit, config } = seedIsolatedPair(db, 2);
    expect(isolatedBackboneTlsNginxNeeded(config, "free")).toBe(false);
    expect(isolatedBackboneTlsNginxNeeded(config, "censored")).toBe(true);
    void entry;
    void exit;
  });

  test("fresh server without nginx: standalone issue, nginx installed, default site removed", () => {
    const db = new Database(":memory:");
    migrate(db);
    const { script, plan } = renderScriptForPair(db, 3, "censored");
    const root = mkdtempSync(join(tmpdir(), "vpnmgr-tls6a-fresh-"));
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeStubScripts(bin, root);
    const localized = localizeTlsScript(script, root);
    writeFileSync(join(root, "provision.sh"), localized);
    chmodSync(join(root, "provision.sh"), 0o755);
    const r = spawnSync("bash", [join(root, "provision.sh")], {
      encoding: "utf8",
      env: { ...process.env, PATH: isolatedTestPath(bin, root) },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("BACKBONE_TLS=available");
    expect(existsSync(join(root, "nginx-installed"))).toBe(true);
    expect(existsSync(join(root, "etc/nginx/sites-enabled/default"))).toBe(false);
    const live = join(root, "etc/letsencrypt/live", plan.domain, "fullchain.pem");
    expect(existsSync(live)).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });

  test("reuse live LE cert without re-issuing", () => {
    const db = new Database(":memory:");
    migrate(db);
    const { script, plan } = renderScriptForPair(db, 4, "censored");
    const run = runLocalizedProvision(
      script,
      (root) => {
        const live = join(root, "etc/letsencrypt/live", plan.domain);
        mkdirSync(live, { recursive: true });
        spawnSync(
          "openssl",
          [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            join(live, "privkey.pem"),
            "-out",
            join(live, "fullchain.pem"),
            "-days",
            "30",
            "-subj",
            `/CN=${plan.domain}`,
          ],
          { cwd: root },
        );
      },
      { keepRoot: true },
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("BACKBONE_TLS=available");
    const logPath = join(run.root, "certbot-args.log");
    if (existsSync(logPath)) {
      const log = readFileSync(logPath, "utf8");
      expect(log).not.toContain("certonly");
    }
    rmSync(run.root, { recursive: true, force: true });
  });

  test("nginx already on 80 uses webroot issuance", () => {
    const db = new Database(":memory:");
    migrate(db);
    const { script, plan } = renderScriptForPair(db, 5, "censored");
    const root = mkdtempSync(join(tmpdir(), "vpnmgr-webroot-ok-"));
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeStubScripts(bin, root);
    writeNginxStub(bin, root, { requireInstallMarker: false });
    mkdirSync(join(root, "etc/nginx/conf.d"), { recursive: true });
    writeFileSync(join(root, "nginx-active"), "");
    writeFileSync(join(root, "ss-nginx-on-80"), "");
    const localized = localizeTlsScript(script, root);
    writeFileSync(join(root, "provision.sh"), localized);
    chmodSync(join(root, "provision.sh"), 0o755);
    const r = spawnSync("bash", [join(root, "provision.sh")], {
      encoding: "utf8",
      env: { ...process.env, PATH: isolatedTestPath(bin, root) },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("BACKBONE_TLS=available");
    const liveCert = join(root, "etc/letsencrypt/live", plan.domain, "fullchain.pem");
    expect(existsSync(liveCert)).toBe(true);
  const certbotLog = join(root, "certbot-args.log");
  expect(existsSync(certbotLog)).toBe(true);
  expect(readFileSync(certbotLog, "utf8")).toContain("--webroot");
    rmSync(root, { recursive: true, force: true });
  });

  test("optional failure removes UFW rule by exact tag", () => {
    const db = new Database(":memory:");
    migrate(db);
    const { script, ctx } = renderScriptForPair(db, 6, "censored", {
      backboneTls: { domain: "203-0-113-2.sslip.io", available: false, checkedAt: new Date().toISOString() },
    });
    const tag = isolatedAcmeUfwTag(ctx.bbNs);
    const run = runLocalizedProvision(script, (root) => {
      writeFileSync(join(root, "certbot-should-fail"), "");
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("BACKBONE_TLS=unavailable");
    expect(run.stdout).toContain(`CLOSED_FW:ufw tag ${tag}`);
  });

  test("required failure exits non-zero", () => {
    const db = new Database(":memory:");
    migrate(db);
    const { script } = renderScriptForPair(db, 7, "censored", {
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "required.fix6a.example" },
      sidecarTls: { verified: true, domain: "required.fix6a.example" },
    });
    const run = runLocalizedProvision(script, (root) => {
      writeFileSync(join(root, "certbot-should-fail"), "");
    });
    expect(run.status).toBe(1);
  });

  test("webroot failure removes temporary acme vhost", () => {
    const db = new Database(":memory:");
    migrate(db);
    const { script, ctx } = renderScriptForPair(db, 8, "censored");
    const root = mkdtempSync(join(tmpdir(), "vpnmgr-webroot-"));
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeStubScripts(bin, root);
    writeFileSync(join(root, "nginx-installed"), "");
    writeNginxStub(bin, root);
    writeFileSync(join(root, "nginx-active"), "");
    writeFileSync(join(root, "ss-nginx-on-80"), "");
    writeFileSync(join(root, "certbot-should-fail"), "");
    const vhost = join(root, "etc/nginx/conf.d", `vpn-manager-acme-${ctx.bbNs}.conf`);
    mkdirSync(join(root, "etc/nginx/conf.d"), { recursive: true });
    const localized = localizeTlsScript(script, root);
    writeFileSync(join(root, "provision.sh"), localized);
    chmodSync(join(root, "provision.sh"), 0o755);
    const r = spawnSync("bash", [join(root, "provision.sh")], {
      encoding: "utf8",
      env: { ...process.env, PATH: isolatedTestPath(bin, root) },
    });
    expect(r.stdout).toContain("BACKBONE_TLS=unavailable");
    expect(existsSync(vhost)).toBe(false);
    rmSync(root, { recursive: true, force: true });
  });

  test("custom cert valid and expired", () => {
    const db = new Database(":memory:");
    migrate(db);
    const goodRoot = mkdtempSync(join(tmpdir(), "vpnmgr-custom-good-"));
    const cert = join(goodRoot, "good.crt");
    const key = join(goodRoot, "good.key");
    spawnSync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "30",
      "-subj",
      "/CN=custom.fix6a.example",
    ]);
    const { script: customScript } = renderScriptForPair(db, 9, "censored", {
      sidecarTls: {
        verified: true,
        domain: "custom.fix6a.example",
        certPath: cert,
        keyPath: key,
      },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "custom.fix6a.example" },
    });
    const good = runLocalizedProvision(customScript);
    expect(good.status).toBe(0);
    expect(good.stdout).toContain("BACKBONE_TLS=available");

    const badCert = join(goodRoot, "bad.crt");
    const badKey = join(goodRoot, "bad.key");
    spawnSync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      badKey,
      "-out",
      badCert,
      "-days",
      "0",
      "-subj",
      "/CN=custom.fix6a.example",
    ]);
    const { script: badScript } = renderScriptForPair(db, 10, "censored", {
      sidecarTls: {
        verified: true,
        domain: "custom.fix6a.example",
        certPath: badCert,
        keyPath: badKey,
      },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "custom.fix6a.example" },
    });
    const bad = runLocalizedProvision(badScript);
    expect(bad.status).toBe(1);
    rmSync(goodRoot, { recursive: true, force: true });
  });

  test("free mode does not install nginx", () => {
    const db = new Database(":memory:");
    migrate(db);
    const { script } = renderScriptForPair(db, 12, "free");
    expect(script).toContain("NGINX_NEEDED=0");
    const run = runLocalizedProvision(script, undefined, { keepRoot: true });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("BACKBONE_TLS=available");
    expect(existsSync(join(run.root, "nginx-installed"))).toBe(false);
    rmSync(run.root, { recursive: true, force: true });
  });

  test("existing untagged ufw 80/tcp allow skips acme-tagged rule", () => {
    const db = new Database(":memory:");
    migrate(db);
    const { script, ctx } = renderScriptForPair(db, 13, "censored");
    const tag = isolatedAcmeUfwTag(ctx.bbNs);
    const run = runLocalizedProvision(script, (root) => {
      writeFileSync(
        join(root, "ufw.rules"),
        "80/tcp ALLOW Anywhere\n",
      );
    }, { keepRoot: true });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("BACKBONE_TLS=available");
    const rules = readFileSync(join(run.root, "ufw.rules"), "utf8");
    expect(rules).toContain("80/tcp ALLOW Anywhere");
    expect(rules).not.toContain(tag);
    rmSync(run.root, { recursive: true, force: true });
  });

  test("nginx_validate_reload deletes stale tier2 vhost only when desiredPaths set", () => {
    const db = new Database(":memory:");
    migrate(db);
    const { entry, exit, config } = seedIsolatedPair(db, 14);
    const ctx = buildRelayRenderContext({
      pairId: 14,
      entryProfileId: entry,
      exitProfileId: exit,
      config,
    });
    const layout = backboneLayout(ctx);
    const stale = layout.tier2NginxConfPath;
    const staleQuoted = `'${stale.replace(/'/g, `'\\''`)}'`;
    const withDesired = buildExitRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [],
      changedPaths: new Set([stale]),
      desiredPaths: new Set(),
      renderCtx: ctx,
      config,
      xrayTieredBackbone: true,
    }).find((p) => p.id === "nginx_validate_reload");
    expect(withDesired?.script).toContain(`for f in ${staleQuoted}; do rm -f`);
    const withoutDesired = buildExitRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [],
      changedPaths: new Set([stale]),
      renderCtx: ctx,
      config,
      xrayTieredBackbone: true,
    }).find((p) => p.id === "nginx_validate_reload");
    expect(withoutDesired?.script).not.toContain(`for f in ${staleQuoted}; do rm -f`);
  });
});