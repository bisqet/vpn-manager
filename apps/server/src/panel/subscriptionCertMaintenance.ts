import { spawnSync } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import {
  copyFile,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import type { Database } from "bun:sqlite";
import { resolveEffectiveSubscriptionBaseUrl } from "../db/appSettings";
import { decryptRelaySecrets } from "../relay/relaySecretsCrypto";
import { withRelayPairMutationLock } from "../relay/relayPairMutationLock";
import { resolveRelayStopPlan } from "../relay/relayPairOwnedUnits";
import { relayPairConfigSchema, type RelayPairConfig } from "../relay/types";
import { assertCanMutateProfile } from "./panelRemoteFence";
import { getPanelControlPlane, isPrimaryPanel, listStandbyMirrors } from "./controlPlaneDb";
import { parseSubscriptionNginxHostname } from "./panelNginx";
import { getHostSni443Front } from "../relay/sni443/hostSni443Db";
import { reconcileEntryHostSni443Front } from "../relay/sni443/sni443Reconcile";
import { resolveProfileSshConnection } from "./profileSshConn";
import { readLocalLetsEncryptPems } from "./panelTlsCopy";
import { execSshWithMgmtTunnelFallback } from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";

export const SUBSCRIPTION_ACME_NGINX_PATH = "/etc/nginx/conf.d/vpn-manager-acme-subscription.conf";
export const SUBSCRIPTION_ACME_WEBROOT = "/var/www/acme";

const ACME_WEBROOT_DIR_MODE = 0o755;

const HOSTNAME_RE = /^[a-z0-9.-]+$/i;

function isSafeAcmeWebrootChmodTarget(dir: string): boolean {
  const normalized = dir.replace(/\/+$/, "") || "/";
  return normalized !== "/" && normalized !== "/var" && normalized !== "/tmp";
}

/** Ensure subscription ACME webroot dirs are traversable by nginx (world+group rx). */
export function ensureSubscriptionAcmeWebroot(
  webrootPath: string = SUBSCRIPTION_ACME_WEBROOT,
): void {
  const wellKnownDir = join(webrootPath, ".well-known");
  const challengeDir = join(webrootPath, ".well-known", "acme-challenge");
  const parentPath = dirname(webrootPath);
  const parentExisted = existsSync(parentPath);

  mkdirSync(challengeDir, { recursive: true, mode: ACME_WEBROOT_DIR_MODE });

  const dirsToChmod: string[] = [webrootPath, wellKnownDir, challengeDir];
  if (!parentExisted && existsSync(parentPath)) {
    dirsToChmod.unshift(parentPath);
  } else if (basename(parentPath) === "www" && existsSync(parentPath)) {
    dirsToChmod.unshift(parentPath);
  }

  for (const dir of dirsToChmod) {
    if (!isSafeAcmeWebrootChmodTarget(dir)) continue;
    chmodSync(dir, ACME_WEBROOT_DIR_MODE);
  }
}

export type CertFileMeta = { fingerprintSha256: string; notAfterSec: number };

export type CertSyncTarget = {
  profileId: number;
  certPath: string;
  keyPath: string;
  relayPairId?: number;
  kind: "relay_exit" | "standby";
};

export type SubscriptionCertMaintenanceDeps = {
  db: Database;
  masterKey: Uint8Array;
  sshExec: SshExecFn;
  /** Test hook: override local PEM load (default `readLocalLetsEncryptPems`). */
  readLocalPems?: typeof readLocalLetsEncryptPems;
};

export function normalizeSubscriptionCertHostname(host: string): string | null {
  const h = host.trim().toLowerCase();
  if (!h || !HOSTNAME_RE.test(h)) return null;
  return h;
}

export function resolveSubscriptionCertHost(db: Database): string | null {
  if (!isPrimaryPanel(db)) return null;
  const { effectiveSubscriptionBaseUrl } = resolveEffectiveSubscriptionBaseUrl(db);
  const host = parseSubscriptionNginxHostname(effectiveSubscriptionBaseUrl);
  if (!host) return null;
  return normalizeSubscriptionCertHostname(host);
}

export function parseRenewalAuthenticator(renewalConf: string): string | null {
  const m = renewalConf.match(/^authenticator\s*=\s*(\S+)/m);
  return m?.[1] ?? null;
}

export function renewalConfHasWebrootAcme(renewalConf: string, subHost: string): boolean {
  if (parseRenewalAuthenticator(renewalConf) !== "webroot") return false;
  if (!renewalConf.includes(`webroot_path = ${SUBSCRIPTION_ACME_WEBROOT}`)) return false;
  const mapRe = new RegExp(`^${subHost.replace(/\./g, "\\.")}\\s*=\\s*${SUBSCRIPTION_ACME_WEBROOT.replace(/\//g, "\\/")}`, "m");
  return mapRe.test(renewalConf);
}

export function renderAcmeSubscriptionNginxVhost(subHost: string): string {
  return `# vpn-manager subscription ACME (generated)
server {
  listen 80;
  listen [::]:80;
  server_name ${subHost};

  location ^~ /.well-known/acme-challenge/ {
    root ${SUBSCRIPTION_ACME_WEBROOT};
    default_type text/plain;
  }

  location / {
    return 404;
  }
}
`;
}

/** Rewrite certbot renewal config from standalone to webroot for subscription host. */
export function rewriteRenewalConfToWebroot(renewalConf: string, subHost: string): string {
  if (
    parseRenewalAuthenticator(renewalConf) === "webroot" &&
    renewalConfHasWebrootAcme(renewalConf, subHost)
  ) {
    return renewalConf;
  }
  const lines = renewalConf.split(/\r?\n/);
  const renewalParamsIdx = lines.findIndex((l) => l.trim() === "[renewalparams]");
  if (renewalParamsIdx < 0) return renewalConf;

  let inRenewalParams = false;
  let authenticatorLine = -1;
  let webrootPathLine = -1;
  let firstDoubleSubsectionAfterRenewal = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (i === renewalParamsIdx) {
      inRenewalParams = true;
      continue;
    }
    if (i > renewalParamsIdx && /^\[\[/.test(line)) {
      if (firstDoubleSubsectionAfterRenewal < 0) firstDoubleSubsectionAfterRenewal = i;
      inRenewalParams = false;
    } else if (/^\[[^[]/.test(line)) {
      inRenewalParams = false;
    }
    if (inRenewalParams) {
      if (/^authenticator\s*=/.test(line)) authenticatorLine = i;
      if (/^webroot_path\s*=/.test(line)) webrootPathLine = i;
    }
  }

  if (authenticatorLine >= 0) {
    lines[authenticatorLine] = "authenticator = webroot";
  } else {
    lines.splice(renewalParamsIdx + 1, 0, "authenticator = webroot");
    if (webrootPathLine >= renewalParamsIdx + 1) webrootPathLine += 1;
    if (firstDoubleSubsectionAfterRenewal >= renewalParamsIdx + 1) {
      firstDoubleSubsectionAfterRenewal += 1;
    }
  }

  const webrootLine = `webroot_path = ${SUBSCRIPTION_ACME_WEBROOT},`;
  if (webrootPathLine >= 0) {
    lines[webrootPathLine] = webrootLine;
  } else {
    const insertAt =
      firstDoubleSubsectionAfterRenewal >= 0
        ? firstDoubleSubsectionAfterRenewal
        : renewalParamsIdx + 1;
    lines.splice(insertAt, 0, webrootLine);
  }

  let mapStart = -1;
  for (let i = renewalParamsIdx + 1; i < lines.length; i++) {
    if (lines[i]!.trim() === "[[webroot_map]]") {
      mapStart = i;
      break;
    }
    if (/^\[\[/.test(lines[i]!) && lines[i]!.trim() !== "[[webroot_map]]") {
      break;
    }
  }
  const mapEntry = `${subHost} = ${SUBSCRIPTION_ACME_WEBROOT}`;
  if (mapStart < 0) {
    lines.push("", "[[webroot_map]]", mapEntry);
  } else {
    const hostRe = new RegExp(`^${subHost.replace(/\./g, "\\.")}\\s*=`);
    let hostLine = -1;
    for (let i = mapStart + 1; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (trimmed === "" || /^\[\[/.test(trimmed)) break;
      if (hostRe.test(trimmed)) {
        hostLine = i;
        break;
      }
    }
    if (hostLine >= 0) {
      lines[hostLine] = mapEntry;
    } else {
      lines.splice(mapStart + 1, 0, mapEntry);
    }
  }

  return lines.join("\n").replace(/\n{3,}/g, "\n\n") + (lines.at(-1)?.endsWith("\n") ? "" : "\n");
}

export function isSafeAbsoluteCertPath(p: string): boolean {
  const t = p.trim();
  if (!t.startsWith("/")) return false;
  if (t.includes("..")) return false;
  return true;
}

export function certMetaFromPem(certPem: string): CertFileMeta | null {
  const fpRes = spawnSync("openssl", ["x509", "-noout", "-fingerprint", "-sha256"], {
    input: certPem,
    encoding: "utf8",
  });
  const endRes = spawnSync("openssl", ["x509", "-noout", "-enddate"], {
    input: certPem,
    encoding: "utf8",
  });
  if (fpRes.status !== 0 || endRes.status !== 0) return null;
  const fpRaw = fpRes.stdout.trim().split("=")[1]?.trim() ?? "";
  const fingerprintSha256 = fpRaw.replace(/:/g, "").toLowerCase();
  const endRaw = endRes.stdout.trim().split("=")[1]?.trim();
  if (!fingerprintSha256 || !endRaw) return null;
  const notAfterSec = Math.floor(Date.parse(endRaw) / 1000);
  if (!Number.isFinite(notAfterSec)) return null;
  return { fingerprintSha256, notAfterSec };
}

export function parseRemoteCertProbe(stdout: string): {
  fingerprintSha256: string | null;
  notAfterSec: number | null;
} {
  let fingerprintSha256: string | null = null;
  let notAfterSec: number | null = null;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("REMOTE_FP=")) {
      const v = line.slice("REMOTE_FP=".length).trim();
      fingerprintSha256 = v ? v.replace(/:/g, "").toLowerCase() : null;
    }
    if (line.startsWith("REMOTE_NOT_AFTER=")) {
      const v = line.slice("REMOTE_NOT_AFTER=".length).trim();
      if (!v) {
        notAfterSec = null;
      } else {
        const sec = Math.floor(Date.parse(v) / 1000);
        notAfterSec = Number.isFinite(sec) ? sec : null;
      }
    }
  }
  return { fingerprintSha256, notAfterSec };
}

export function shouldReplaceRemoteCert(input: {
  local: CertFileMeta;
  remoteFingerprintSha256: string | null;
  remoteNotAfterSec: number | null;
  probeSucceeded?: boolean;
}): boolean {
  const { local, remoteFingerprintSha256, remoteNotAfterSec } = input;
  if (input.probeSucceeded === false) return false;
  if (!remoteFingerprintSha256 || remoteNotAfterSec === null) return false;
  if (remoteFingerprintSha256 === local.fingerprintSha256) return false;
  if (remoteNotAfterSec >= local.notAfterSec) return false;
  return true;
}

export function splitFullChainPem(fullchainPem: string): { leafPem: string; chainPem: string } {
  const blocks = [
    ...fullchainPem.matchAll(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g),
  ].map((m) => m[0]);
  const leafPem = blocks[0] ?? fullchainPem;
  const chainPem = blocks.length > 1 ? blocks.slice(1).join("\n") : "";
  return { leafPem, chainPem };
}

export function collectSubscriptionCertSyncTargets(
  db: Database,
  subHost: string,
): CertSyncTarget[] {
  const hostLower = subHost.toLowerCase();
  const seen = new Set<string>();
  const out: CertSyncTarget[] = [];

  const add = (t: CertSyncTarget) => {
    const key = `${t.profileId}:${t.certPath}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(t);
  };

  const pairs = db
    .query<
      {
        id: number;
        exit_profile_id: number;
        config_json: string;
        apply_status: string;
      },
      []
    >(
      `SELECT id, exit_profile_id, config_json, apply_status
       FROM relay_pairs
       WHERE apply_status IN ('applied', 'degraded')`,
    )
    .all();

  for (const row of pairs) {
    let config: RelayPairConfig;
    try {
      config = relayPairConfigSchema.parse(JSON.parse(row.config_json));
    } catch {
      continue;
    }
    const tls = config.sidecarTls;
    if (!tls?.verified || !tls.domain || !tls.certPath || !tls.keyPath) continue;
    if (tls.domain.trim().toLowerCase() !== hostLower) continue;
    if (!isSafeAbsoluteCertPath(tls.certPath) || !isSafeAbsoluteCertPath(tls.keyPath)) continue;
    add({
      profileId: row.exit_profile_id,
      certPath: tls.certPath.trim(),
      keyPath: tls.keyPath.trim(),
      relayPairId: row.id,
      kind: "relay_exit",
    });
  }

  const certPath = `/etc/letsencrypt/live/${subHost}/fullchain.pem`;
  const keyPath = `/etc/letsencrypt/live/${subHost}/privkey.pem`;
  const standbyIds = new Set<number>();
  for (const mirror of listStandbyMirrors(db)) {
    standbyIds.add(mirror.targetProfileId);
  }
  const cp = getPanelControlPlane(db);
  if (cp.standby_target_profile_id != null && cp.standby_target_profile_id > 0) {
    standbyIds.add(cp.standby_target_profile_id);
  }
  for (const standbyId of standbyIds) {
    add({
      profileId: standbyId,
      certPath,
      keyPath,
      kind: "standby",
    });
  }

  return out;
}

export function renderRemoteCertProbeScript(certPath: string): string {
  const certEsc = certPath.replace(/'/g, `'\\''`);
  return `set -euo pipefail
CERT='${certEsc}'
if [ ! -f "$CERT" ]; then
  echo REMOTE_FP=
  echo REMOTE_NOT_AFTER=
  exit 0
fi
REAL=$(readlink -f "$CERT" 2>/dev/null || echo "$CERT")
FP=$(openssl x509 -in "$REAL" -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2 | tr -d ':' | tr '[:upper:]' '[:lower:]' || true)
END=$(openssl x509 -in "$REAL" -noout -enddate 2>/dev/null | cut -d= -f2- || true)
echo REMOTE_FP=$FP
echo REMOTE_NOT_AFTER=$END
`;
}

export function renderRemoteCertInstallScript(input: {
  certPath: string;
  keyPath: string;
  certBodyB64: string;
  keyBodyB64: string;
  leafBodyB64: string;
  chainBodyB64: string;
  expectedFp: string;
}): string {
  const certEsc = input.certPath.replace(/'/g, `'\\''`);
  const keyEsc = input.keyPath.replace(/'/g, `'\\''`);
  return `set -euo pipefail
CERT='${certEsc}'
KEY='${keyEsc}'
EXPECTED_FP='${input.expectedFp}'
LIVE_DIR=$(dirname "$CERT")
_meta_cert=$(mktemp)
_meta_key=$(mktemp)
_tmp_cert=$(mktemp)
_tmp_key=$(mktemp)
_tmp_leaf=$(mktemp)
_tmp_chain=$(mktemp)
trap 'rm -f "$_meta_cert" "$_meta_key" "$_tmp_cert" "$_tmp_key" "$_tmp_leaf" "$_tmp_chain"' EXIT
REAL_CERT=$(readlink -f "$CERT")
REAL_KEY=$(readlink -f "$KEY")
if [ -f "$REAL_CERT" ]; then stat -c '%a %u %g' "$REAL_CERT" > "$_meta_cert"; else echo "644 0 0" > "$_meta_cert"; fi
if [ -f "$REAL_KEY" ]; then stat -c '%a %u %g' "$REAL_KEY" > "$_meta_key"; else echo "600 0 0" > "$_meta_key"; fi
read -r CERT_MODE CERT_UID CERT_GID < "$_meta_cert"
read -r KEY_MODE KEY_UID KEY_GID < "$_meta_key"
echo '${input.certBodyB64}' | base64 -d > "$_tmp_cert"
echo '${input.keyBodyB64}' | base64 -d > "$_tmp_key"
echo '${input.leafBodyB64}' | base64 -d > "$_tmp_leaf"
echo '${input.chainBodyB64}' | base64 -d > "$_tmp_chain"
NEW_FP=$(openssl x509 -in "$_tmp_cert" -noout -fingerprint -sha256 | cut -d= -f2 | tr -d ':' | tr '[:upper:]' '[:lower:]')
if [ "$NEW_FP" != "$EXPECTED_FP" ]; then
  echo INSTALL_FAIL=fp_mismatch
  exit 1
fi
CERT_PUB=$(openssl x509 -in "$_tmp_cert" -pubkey -noout | openssl pkey -pubin -outform der 2>/dev/null | openssl dgst -sha256 | awk '{print $NF}')
KEY_PUB=$(openssl pkey -in "$_tmp_key" -pubout -outform der 2>/dev/null | openssl dgst -sha256 | awk '{print $NF}')
if [ -z "$CERT_PUB" ] || [ -z "$KEY_PUB" ] || [ "$CERT_PUB" != "$KEY_PUB" ]; then
  echo INSTALL_FAIL=key_mismatch
  exit 1
fi
_swap_cert() {
  local src="$1" dest="$2"
  local dir mode uid gid tmp
  dir=$(dirname "$dest")
  if [ -f "$dest" ]; then
    read -r mode uid gid < <(stat -c '%a %u %g' "$dest")
  else
    mode=644; uid=0; gid=0
  fi
  tmp=$(mktemp "$dir/.vpnmgr-cert.XXXXXX")
  cp -f "$src" "$tmp"
  chmod "$mode" "$tmp"
  chown "$uid:$gid" "$tmp" 2>/dev/null || true
  mv -f "$tmp" "$dest"
}
_swap_cert "$_tmp_cert" "$REAL_CERT"
_swap_cert "$_tmp_key" "$REAL_KEY"
chmod "\${KEY_MODE:-600}" "$REAL_KEY"
if [ -f "$LIVE_DIR/cert.pem" ]; then
  _swap_cert "$_tmp_leaf" "$(readlink -f "$LIVE_DIR/cert.pem")"
fi
if [ -f "$LIVE_DIR/chain.pem" ] && [ -s "$_tmp_chain" ]; then
  _swap_cert "$_tmp_chain" "$(readlink -f "$LIVE_DIR/chain.pem")"
fi
echo INSTALL_OK=1
`;
}

export function renderRelayExitPostCertReloadScript(input: {
  certPath: string;
  systemdUnits: string[];
  pairStopped: boolean;
}): string {
  const certEsc = input.certPath.replace(/'/g, `'\\''`);
  const units = input.pairStopped
    ? ""
    : input.systemdUnits
        .map((u) => {
          const unit = u.endsWith(".service") ? u : `${u}.service`;
          const esc = unit.replace(/'/g, `'\\''`);
          return `systemctl try-restart '${esc}' 2>/dev/null || true`;
        })
        .join("\n");
  return `set -euo pipefail
if systemctl is-active nginx >/dev/null 2>&1; then
  if nginx -T 2>/dev/null | grep -Fq '${certEsc}'; then
    nginx -t && systemctl reload nginx
  fi
fi
${units}
echo POST_CERT_OK=1
`;
}

export function renderStandbyPostCertReloadScript(): string {
  return `set -euo pipefail
if systemctl is-active nginx >/dev/null 2>&1; then
  nginx -t && systemctl reload nginx
fi
echo POST_CERT_OK=1
`;
}

function isNginxListeningOnTcp80(): boolean {
  const res = spawnSync("ss", ["-lntp", "sport", "=", ":80"], { encoding: "utf8" });
  return /nginx/i.test(res.stdout);
}

async function writeFileAtomic(path: string, content: string): Promise<void> {
  const dir = path.replace(/\/[^/]+$/, "") || "/";
  const tmp = join(dir, `.vpnmgr-atomic-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await writeFile(tmp, content, "utf8");
  await rename(tmp, path);
}

export async function maybeFixLocalStandaloneRenewal(subHost: string): Promise<void> {
  const renewalPath = join("/etc/letsencrypt/renewal", `${subHost}.conf`);
  if (!existsSync(renewalPath)) return;

  const originalConf = await readFile(renewalPath, "utf8");
  const auth = parseRenewalAuthenticator(originalConf);
  const vhostExists = existsSync(SUBSCRIPTION_ACME_NGINX_PATH);
  const alreadyWebroot = renewalConfHasWebrootAcme(originalConf, subHost);

  const needsStandaloneFix = auth === "standalone";
  const needsVhostRestore = alreadyWebroot && !vhostExists;
  if (!needsStandaloneFix && !needsVhostRestore) {
    return;
  }

  if (!isNginxListeningOnTcp80()) {
    return;
  }

  let vhostBackup: string | null = null;
  if (vhostExists) {
    vhostBackup = await readFile(SUBSCRIPTION_ACME_NGINX_PATH, "utf8");
  }

  const applyVhost = async () => {
    ensureSubscriptionAcmeWebroot();
    await writeFileAtomic(SUBSCRIPTION_ACME_NGINX_PATH, renderAcmeSubscriptionNginxVhost(subHost));
  };

  try {
    await applyVhost();
    const test = spawnSync("nginx", ["-t"], { encoding: "utf8" });
    if (test.status !== 0) {
      if (vhostBackup !== null) {
        await writeFileAtomic(SUBSCRIPTION_ACME_NGINX_PATH, vhostBackup);
      } else if (existsSync(SUBSCRIPTION_ACME_NGINX_PATH)) {
        await unlink(SUBSCRIPTION_ACME_NGINX_PATH);
      }
      console.warn(
        "[subscription-cert] nginx -t failed after ACME vhost write; rolled back vhost",
        test.stderr?.trim() || test.stdout?.trim(),
      );
      return;
    }
    let nginxReloadOk = true;
    if (spawnSync("systemctl", ["is-active", "nginx"], { encoding: "utf8" }).stdout.trim() === "active") {
      const reload = spawnSync("systemctl", ["reload", "nginx"], { encoding: "utf8" });
      nginxReloadOk = reload.status === 0;
    }

    if (needsStandaloneFix && nginxReloadOk) {
      const backupPath = `${renewalPath}.vpn-manager.bak`;
      await copyFile(renewalPath, backupPath);
      const nextConf = rewriteRenewalConfToWebroot(originalConf, subHost);
      await writeFileAtomic(renewalPath, nextConf);
    }
  } catch (e) {
    console.warn(
      "[subscription-cert] local renewal setup failed",
      e instanceof Error ? e.message : String(e),
    );
  }
}

async function loadPairStopExitUnits(
  db: Database,
  masterKey: Uint8Array,
  pairId: number,
): Promise<string[]> {
  const row = db
    .query<
      {
        id: number;
        entry_profile_id: number;
        exit_profile_id: number;
        config_json: string;
        secrets_ciphertext: Uint8Array;
        secrets_nonce: Uint8Array;
        apply_status: string;
      },
      [number]
    >(
      `SELECT id, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, apply_status
       FROM relay_pairs WHERE id = ?`,
    )
    .get(pairId);
  if (!row) return [];
  const config = relayPairConfigSchema.parse(JSON.parse(row.config_json));
  const secrets = await decryptRelaySecrets(masterKey, row.secrets_ciphertext, row.secrets_nonce);
  const plan = await resolveRelayStopPlan({
    db,
    pairId: row.id,
    entryProfileId: row.entry_profile_id,
    exitProfileId: row.exit_profile_id,
    config,
    secrets,
    preserveSharedBackbone: false,
  });
  const cdnName = config.cdnFallback?.serviceName?.trim();
  return plan.exit.filter((u) => {
    if (cdnName && u === `${cdnName}.service`) return false;
    return !/cdn/i.test(u);
  });
}

async function syncCertToTarget(
  deps: SubscriptionCertMaintenanceDeps,
  subHost: string,
  local: { certPem: string; keyPem: string; meta: CertFileMeta },
  target: CertSyncTarget,
): Promise<void> {
  const ssh = await resolveProfileSshConnection(deps.db, deps.masterKey, target.profileId);

  const probe = await execSshWithMgmtTunnelFallback(deps.sshExec, ssh, {
    remoteScript: renderRemoteCertProbeScript(target.certPath),
    timeoutMs: 60_000,
  });
  const remote = parseRemoteCertProbe(probe.stdout);
  if (
    !shouldReplaceRemoteCert({
      local: local.meta,
      remoteFingerprintSha256: remote.fingerprintSha256,
      remoteNotAfterSec: remote.notAfterSec,
      probeSucceeded: probe.code === 0,
    })
  ) {
    return;
  }

  const runInstall = async () => {
    await assertCanMutateProfile(deps.db, deps.masterKey, deps.sshExec, target.profileId);
    const { leafPem, chainPem } = splitFullChainPem(local.certPem);
    const certB64 = Buffer.from(local.certPem, "utf8").toString("base64");
    const keyB64 = Buffer.from(local.keyPem, "utf8").toString("base64");
    const leafB64 = Buffer.from(leafPem, "utf8").toString("base64");
    const chainB64 = Buffer.from(chainPem, "utf8").toString("base64");
    const install = await execSshWithMgmtTunnelFallback(deps.sshExec, ssh, {
      remoteScript: renderRemoteCertInstallScript({
        certPath: target.certPath,
        keyPath: target.keyPath,
        certBodyB64: certB64,
        keyBodyB64: keyB64,
        leafBodyB64: leafB64,
        chainBodyB64: chainB64,
        expectedFp: local.meta.fingerprintSha256,
      }),
      timeoutMs: 120_000,
    });
    if (!install.stdout.includes("INSTALL_OK=1")) {
      throw new Error(`remote cert install failed profile=${target.profileId}`);
    }
  };

  if (target.kind === "relay_exit" && target.relayPairId != null) {
    await withRelayPairMutationLock(target.relayPairId, async () => {
      const status = deps.db
        .query<{ apply_status: string; stopped_at: string | null }, [number]>(
          "SELECT apply_status, stopped_at FROM relay_pairs WHERE id = ?",
        )
        .get(target.relayPairId!);
      if (!status || !["applied", "degraded"].includes(status.apply_status)) return;
      await runInstall();
      const units = await loadPairStopExitUnits(deps.db, deps.masterKey, target.relayPairId!);
      await execSshWithMgmtTunnelFallback(deps.sshExec, ssh, {
        remoteScript: renderRelayExitPostCertReloadScript({
          certPath: target.certPath,
          systemdUnits: units,
          pairStopped: status.stopped_at != null,
        }),
        timeoutMs: 120_000,
      });
    });
    return;
  }

  if (target.kind === "standby") {
    const certLive = join("/etc/letsencrypt/live", subHost, "fullchain.pem");
    const keyLive = join("/etc/letsencrypt/live", subHost, "privkey.pem");
    const probeCert = await execSshWithMgmtTunnelFallback(deps.sshExec, ssh, {
      remoteScript: `test -f '${certLive.replace(/'/g, `'\\''`)}' && test -f '${keyLive.replace(/'/g, `'\\''`)}' && echo BOTH_OK || echo MISSING`,
      timeoutMs: 30_000,
    });
    if (!probeCert.stdout.includes("BOTH_OK")) return;
    await runInstall();
    await execSshWithMgmtTunnelFallback(deps.sshExec, ssh, {
      remoteScript: renderStandbyPostCertReloadScript(),
      timeoutMs: 60_000,
    });
    if (getHostSni443Front(deps.db, target.profileId)?.enabled) {
      await reconcileEntryHostSni443Front({
        db: deps.db,
        masterKey: deps.masterKey,
        entryProfileId: target.profileId,
        sshExec: deps.sshExec,
        stamp: `sub-cert-${target.profileId}-${Date.now()}`,
      });
    }
  }
}

export async function runSubscriptionCertMaintenance(
  deps: SubscriptionCertMaintenanceDeps,
): Promise<void> {
  if (!isPrimaryPanel(deps.db)) return;
  const subHost = resolveSubscriptionCertHost(deps.db);
  if (!subHost) return;

  const readLocal = deps.readLocalPems ?? readLocalLetsEncryptPems;
  const local = await readLocal(subHost);
  if (!local) return;
  const meta = certMetaFromPem(local.certPem);
  if (!meta) return;

  try {
    ensureSubscriptionAcmeWebroot();
  } catch (e) {
    console.warn(
      "[subscription-cert] ACME webroot permission fix failed",
      e instanceof Error ? e.message : String(e),
    );
  }

  try {
    await maybeFixLocalStandaloneRenewal(subHost);
  } catch (e) {
    console.warn(
      "[subscription-cert] local setup error",
      e instanceof Error ? e.message : String(e),
    );
  }

  const targets = collectSubscriptionCertSyncTargets(deps.db, subHost);
  for (const target of targets) {
    try {
      await syncCertToTarget(deps, subHost, { ...local, meta }, target);
    } catch (e) {
      console.warn(
        `[subscription-cert] sync failed profile=${target.profileId} pair=${target.relayPairId ?? "n/a"}`,
        e instanceof Error ? e.message : String(e),
      );
    }
  }
}

let initialTimer: ReturnType<typeof setTimeout> | null = null;
let intervalTimer: ReturnType<typeof setInterval> | null = null;
let tickInFlight = false;

const INITIAL_DELAY_MS = 2 * 60 * 1000;
const INTERVAL_MS = 6 * 60 * 60 * 1000;

export async function trySubscriptionCertMaintenanceRun(
  deps: SubscriptionCertMaintenanceDeps,
): Promise<boolean> {
  if (tickInFlight) return false;
  tickInFlight = true;
  try {
    await runSubscriptionCertMaintenance(deps);
    return true;
  } catch (e) {
    console.error(
      "[subscription-cert] maintenance tick failed",
      e instanceof Error ? e.message : String(e),
    );
    return true;
  } finally {
    tickInFlight = false;
  }
}

export function startSubscriptionCertMaintenanceScheduler(
  deps: SubscriptionCertMaintenanceDeps,
): void {
  stopSubscriptionCertMaintenanceScheduler();
  initialTimer = setTimeout(() => {
    initialTimer = null;
    void trySubscriptionCertMaintenanceRun(deps);
    intervalTimer = setInterval(() => {
      void trySubscriptionCertMaintenanceRun(deps);
    }, INTERVAL_MS);
  }, INITIAL_DELAY_MS);
}

export function stopSubscriptionCertMaintenanceScheduler(): void {
  if (initialTimer) {
    clearTimeout(initialTimer);
    initialTimer = null;
  }
  if (intervalTimer) {
    clearInterval(intervalTimer);
    intervalTimer = null;
  }
  tickInFlight = false;
}

export function subscriptionCertMaintenanceTickInFlight(): boolean {
  return tickInFlight;
}

export function setSubscriptionCertMaintenanceTickInFlightForTests(value: boolean): void {
  tickInFlight = value;
}

/** Verify local LE paths exist (for tests / preflight). */
export async function localSubscriptionCertReady(subHost: string): Promise<boolean> {
  const liveDir = join("/etc/letsencrypt/live", subHost);
  if (!existsSync(liveDir)) return false;
  try {
    const certPath = await realpath(join(liveDir, "fullchain.pem"));
    const keyPath = await realpath(join(liveDir, "privkey.pem"));
    return certPath.startsWith("/etc/letsencrypt/") && keyPath.startsWith("/etc/letsencrypt/");
  } catch {
    return false;
  }
}