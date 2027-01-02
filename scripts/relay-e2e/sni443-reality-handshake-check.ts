#!/usr/bin/env bun
/**
 * Full-path REALITY handshake for sni443: clients built only from live entry
 * subscription (:8443). Params must match exit inbounds (parity asserted first).
 */
import { spawnSync } from "node:child_process";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  assertRealityParamsMatch,
  realityClientParamsFromSingboxInbound,
  realityClientParamsFromVlessLink,
  realityClientParamsFromXrayOutbound,
} from "../../apps/server/src/relay/sni443/subscriptionInboundParity";
import { buildXrayConfig, findXrayExecutable, parseVlessUri } from "../vless-test";
import { loadEnv } from "../../apps/server/src/env";
import { buildExitSubsSftpFiles } from "../../apps/server/src/relay/relayExitSubsDeploy";
import { pairNamespace } from "../../apps/server/src/relay/isolation";
import { renderEntryProvisionExtras } from "../../apps/server/src/relay/provisionTemplates";
import { PROFILE_LABELS } from "../../apps/server/src/relay/relayProfileNames";
import { buildRelayRenderContext, portOnSide } from "../../apps/server/src/relay/relayRenderContext";
import { decryptRelaySecrets } from "../../apps/server/src/relay/relaySecretsCrypto";
import { listRelaySubscribers } from "../../apps/server/src/relay/relaySubscriberDb";
import { refreshRelaySubscriberArtifactsInDb } from "../../apps/server/src/relay/relaySubscriberSync";
import { relayPairConfigSchema } from "../../apps/server/src/relay/types";
import { buildSftpUploadFn, type SftpUploadFile } from "../../apps/server/src/vpn/sshSftp";
import { buildSshExecUsingSpawn } from "../../apps/server/src/vpn/sshExec";
import { openE2eDatabase } from "./e2eDb";
import { E2E_DOCKER_SSH_CREDENTIAL } from "./e2eSsh";

const ROOT = join(import.meta.dir, "../..");
const STATE_PATH = join(ROOT, "scripts/relay-e2e/fixtures/e2e-harness-state.json");
const MARKER_URL = "http://127.0.0.1:18881/";
const MARKER_URLS = ["http://127.0.0.1:18881/", "http://172.30.0.20:18881/"];
const ENTRY_SUB_ORIGIN = "https://172.30.0.10:8443";
const DOCKER_ENTRY_HOST = "172.30.0.10";
const D = process.env.DOCKER ?? "docker";
const EXIT = "relay-e2e-exit-1";
const ENTRY = "relay-e2e-entry-1";
/** v2rayN-class clients receive xray.json on the bare subscription URL (see subscriptionServerPy UA_RULES). */
const XRAY_JSON_SUB_UA = "v2rayN/6.42";
/** Nekoray/NekoBox-class clients receive base64 sub.txt on the bare subscription URL. */
const B64_VLESS_SUB_UA = "NEKOBOX/1.0";

function loadServerDotenv() {
  const envPath = join(ROOT, "apps/server/.env");
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 1) continue;
    const key = t.slice(0, eq).trim();
    const val = t.slice(eq + 1).trim();
    if (process.env[key] === undefined || process.env[key] === "") process.env[key] = val;
  }
}

async function reserveLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      const port = typeof a === "object" && a !== null ? a.port : 0;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
    s.on("error", reject);
  });
}

function decodeSubLinks(body: string): string[] {
  const trimmed = body.trim();
  const text = trimmed.startsWith("vless://")
    ? trimmed
    : Buffer.from(trimmed, "base64").toString("utf8");
  return text.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("vless://"));
}

function curlSubscriptionFromExit(
  url: string,
  userAgent: string,
): { ok: boolean; body: string; err: string } {
  const res = spawnSync(
    D,
    ["exec", EXIT, "curl", "-fsSk", "-A", userAgent, "--max-time", "20", url],
    { encoding: "utf8" },
  );
  if (res.status === 0 && res.stdout.trim()) {
    return { ok: true, body: res.stdout, err: "" };
  }
  const errRes = spawnSync(
    D,
    ["exec", EXIT, "curl", "-sSk", "-A", userAgent, "--max-time", "20", url],
    { encoding: "utf8" },
  );
  return {
    ok: false,
    body: errRes.stdout,
    err: res.stderr || errRes.stderr || `curl exit ${res.status}`,
  };
}

async function republishExitSubsFromE2eDb(pairId: number): Promise<void> {
  loadServerDotenv();
  const env = loadEnv();
  const db = openE2eDatabase(join(ROOT, "scripts/relay-e2e/.tmp/e2e-api.db"), env.masterKey);
  try {
    const row = db
      .query<
        {
          config_json: string;
          secrets_ciphertext: Uint8Array;
          secrets_nonce: Uint8Array;
          entry_profile_id: number;
          exit_profile_id: number;
        },
        [number]
      >(
        "SELECT config_json, secrets_ciphertext, secrets_nonce, entry_profile_id, exit_profile_id FROM relay_pairs WHERE id = ?",
      )
      .get(pairId);
    if (!row) throw new Error(`pair ${pairId} not found in e2e db`);
    const config = relayPairConfigSchema.parse(JSON.parse(row.config_json));
    const secrets = await decryptRelaySecrets(env.masterKey, row.secrets_ciphertext, row.secrets_nonce);
    const renderCtx = buildRelayRenderContext({
      pairId,
      entryProfileId: row.entry_profile_id,
      exitProfileId: row.exit_profile_id,
      config,
    });
    for (const sub of listRelaySubscribers(db, pairId)) {
      refreshRelaySubscriberArtifactsInDb({
        db,
        relayPairId: pairId,
        subId: sub.id,
        config,
        secrets,
      });
    }
    const files = await buildExitSubsSftpFiles({
      db,
      relayPairId: pairId,
      config,
      secrets,
      renderCtx,
      persistSubscriberArtifacts: true,
    });
    const uploadFiles: SftpUploadFile[] = Object.entries(files)
      .filter(([path]) => path.startsWith("/root/vpn-subs/"))
      .map(([remotePath, content]) => ({ remotePath, content }));
    const userTreeFiles = uploadFiles.filter((f) => f.remotePath.includes("/users/"));
    if (userTreeFiles.length === 0) {
      throw new Error(
        `republishExitSubsFromE2eDb: render had no /root/vpn-subs/users artifacts (${Object.keys(files).length} subs paths)`,
      );
    }
    if (uploadFiles.length === 0) {
      throw new Error("republishExitSubsFromE2eDb: no /root/vpn-subs files rendered");
    }
    const sshExec = buildSshExecUsingSpawn();
    const sftpUpload = buildSftpUploadFn();
    await sftpUpload(
      {
        host: "127.0.0.1",
        port: 10023,
        user: "root",
        credential: E2E_DOCKER_SSH_CREDENTIAL,
        timeoutMs: 120_000,
      },
      uploadFiles,
      sshExec,
    );
    const verify = spawnSync(
      D,
      [
        "exec",
        EXIT,
        "bash",
        "-lc",
        "find /root/vpn-subs/users -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l",
      ],
      { encoding: "utf8" },
    );
    const userDirs = Number.parseInt(verify.stdout.trim(), 10);
    if (!Number.isFinite(userDirs) || userDirs < 1) {
      throw new Error(
        `republishExitSubsFromE2eDb: exit has no /root/vpn-subs/users/* after SFTP (count=${verify.stdout.trim()})`,
      );
    }
  } finally {
    db.close();
  }
}

function writeDockerEntryFiles(files: SftpUploadFile[]): void {
  for (const f of files) {
    const raw = typeof f.content === "string" ? f.content : Buffer.from(f.content);
    const b64 = Buffer.from(raw).toString("base64");
    const res = spawnSync(
      D,
      [
        "exec",
        "-i",
        ENTRY,
        "bash",
        "-lc",
        `set -euo pipefail
mkdir -p "$(dirname '${f.remotePath}')"
base64 -d > '${f.remotePath}'
`,
      ],
      { input: b64, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
    );
    if (res.status !== 0) {
      throw new Error(`docker write ${f.remotePath} failed: ${res.stderr || res.stdout}`);
    }
  }
}

async function refreshEntrySubsFrontendForPair(pairId: number): Promise<void> {
  loadServerDotenv();
  const env = loadEnv();
  const db = openE2eDatabase(join(ROOT, "scripts/relay-e2e/.tmp/e2e-api.db"), env.masterKey);
  try {
    const row = db
      .query<
        {
          config_json: string;
          secrets_ciphertext: Uint8Array;
          secrets_nonce: Uint8Array;
          entry_profile_id: number;
          exit_profile_id: number;
        },
        [number]
      >(
        "SELECT config_json, secrets_ciphertext, secrets_nonce, entry_profile_id, exit_profile_id FROM relay_pairs WHERE id = ?",
      )
      .get(pairId);
    if (!row) throw new Error(`pair ${pairId} not found in e2e db`);
    const config = relayPairConfigSchema.parse(JSON.parse(row.config_json));
    const secrets = await decryptRelaySecrets(env.masterKey, row.secrets_ciphertext, row.secrets_nonce);
    const renderCtx = buildRelayRenderContext({
      pairId,
      entryProfileId: row.entry_profile_id,
      exitProfileId: row.exit_profile_id,
      config,
    });
    const pairNs = renderCtx.pairNs;
    const extras = renderEntryProvisionExtras(config, secrets, renderCtx);
    const paths = [
      "/usr/local/lib/vpn-subs/server.py",
      `/usr/local/sbin/vpn-nginx-subs-apply-${pairNs}.sh`,
      `/etc/nginx/conf.d/vpn-manager-subs-${pairNs}.conf`,
    ];
    const uploadFiles: SftpUploadFile[] = paths
      .filter((p) => extras[p])
      .map((remotePath) => ({ remotePath, content: extras[remotePath]! }));
    writeDockerEntryFiles(uploadFiles);
    const apply = spawnSync(
      D,
      [
        "exec",
        ENTRY,
        "bash",
        "-lc",
        `set -euo pipefail
chmod +x /usr/local/sbin/vpn-nginx-subs-apply-${pairNs}.sh
/usr/local/sbin/vpn-nginx-subs-apply-${pairNs}.sh
`,
      ],
      { encoding: "utf8" },
    );
    if (apply.status !== 0) {
      throw new Error(
        `entry nginx subs apply for ${pairNs} failed: ${apply.stderr || apply.stdout || "(no output)"}`,
      );
    }
    const activate = spawnSync(D, ["exec", ENTRY, "bash", "/docker/e2e-relay-activate.sh", "entry"], {
      encoding: "utf8",
    });
    if (activate.status !== 0) {
      throw new Error(
        `entry relay activate after subs refresh failed: ${activate.stderr || activate.stdout || "(no output)"}`,
      );
    }
    const subsPort = portOnSide(renderCtx, "entry", "subs");
    const listenProbe = spawnSync(
      D,
      ["exec", ENTRY, "bash", "-lc", `ss -tln | grep -qE ':${subsPort}\\s'`],
      { encoding: "utf8" },
    );
    if (listenProbe.status !== 0) {
      throw new Error(`entry subs HTTP not listening on :${subsPort} after refresh`);
    }
  } finally {
    db.close();
  }
}

async function exitHasSubscriberDirs(): Promise<boolean> {
  const probe = spawnSync(
    D,
    [
      "exec",
      EXIT,
      "bash",
      "-lc",
      "find /root/vpn-subs/users -mindepth 1 -maxdepth 1 -type d 2>/dev/null | head -1",
    ],
    { encoding: "utf8" },
  );
  return probe.status === 0 && probe.stdout.trim().length > 0;
}

async function runEntrySubsSync(
  pairId: number,
  opts?: { forceRepublish?: boolean },
): Promise<void> {
  if (opts?.forceRepublish || !(await exitHasSubscriberDirs())) {
    await republishExitSubsFromE2eDb(pairId);
  }
  const build = spawnSync(
    D,
    [
      "exec",
      EXIT,
      "bash",
      "-lc",
      `set -euo pipefail
pair_ns=p${pairId}
json="/root/vpn-subs/\${pair_ns}/subs-users.json"
key_file="/root/vpn-subs/\${pair_ns}/synckey"
if [ ! -f /root/vpn-subs/subs-users.json ] && [ -f "\$json" ]; then
  cp "\$json" /root/vpn-subs/subs-users.json
fi
/usr/local/bin/vpn-subs-build-exit || { echo "vpn-subs-build-exit failed" >&2; exit 1; }
test -s /root/vpn-subs/bundle.tar.gz || { echo "missing bundle.tar.gz" >&2; exit 1; }
[ -f "\$key_file" ] || key_file=/root/vpn-subs/synckey
test -s "\$key_file" || { echo "missing sync key \$key_file" >&2; exit 1; }
fuser -k 8445/tcp 2>/dev/null || true
sleep 0.5
VPN_SUBS_HTTP_BIND=0.0.0.0 python3 /usr/local/lib/vpn-subs/exit-bundle-http.py >>/tmp/exit-bundle-http.log 2>&1 &
sleep 1
KEY="$(tr -d '[:space:]' < "\$key_file")"
curl -fsSL "http://127.0.0.1:8445/\${KEY}/bundle.tar.gz" -o /dev/null || {
  echo "exit bundle HTTP self-check failed (key prefix \${KEY:0:8})" >&2
  ls -la /root/vpn-subs/bundle.tar.gz "\$key_file" 2>/dev/null || true
  tail -10 /tmp/exit-bundle-http.log 2>/dev/null || true
  exit 1
}
`,
    ],
    { encoding: "utf8" },
  );
  if (build.status !== 0) {
    throw new Error(
      `exit subs bundle build failed (code=${build.status}): ${build.stderr || build.stdout || "(no output)"}`,
    );
  }
  const pairNs = `p${pairId}`;
  const res = spawnSync(
    D,
    [
      "exec",
      ENTRY,
      "bash",
      "-lc",
      `set -euo pipefail
mkdir -p /var/lib/vpn-subs/${pairNs}/incoming /var/lib/vpn-subs/${pairNs}/releases
for bin in /usr/local/bin/vpn-subs-sync-${pairNs} /usr/local/bin/vpn-subs-sync; do
  if [ -x "$bin" ]; then exec "$bin"; fi
done
echo "no vpn-subs-sync script on entry" >&2
exit 1
`,
    ],
    { encoding: "utf8" },
  );
  if (res.status !== 0) {
    throw new Error(`entry subs sync failed: ${res.stderr || res.stdout}`);
  }
}

function subsUrlPrefixForState(state: { pairId: number; subsUrlPath?: string }): string {
  if (state.subsUrlPath) return state.subsUrlPath;
  return `/sub/${pairNamespace(state.pairId)}/`;
}

async function waitForEntrySubscriptionEndpoint(
  token: string,
  pairId: number,
  subsUrlPath: string,
): Promise<void> {
  const pathPrefix = subsUrlPath.endsWith("/") ? subsUrlPath : `${subsUrlPath}/`;
  const subUrl = `${ENTRY_SUB_ORIGIN}${pathPrefix}${encodeURIComponent(token)}`;
  const jsonUrl = `${subUrl}/json`;
  let lastDiag = "";
  let entryMirrorRefreshAttempted = false;
  let fullSubsResyncAttempted = false;
  for (let i = 0; i < 45; i++) {
    if (i === 15 && !entryListeningOn8443()) {
      activateEntryRelayStack();
    }
    const listen = spawnSync(
      D,
      ["exec", ENTRY, "bash", "-lc", "ss -tln 2>/dev/null | grep -E ':8443\\s' || true"],
      { encoding: "utf8" },
    );
    const subs = spawnSync(
      D,
      ["exec", ENTRY, "bash", "-lc", "pgrep -af 'vpn-subs/server.py' || true"],
      { encoding: "utf8" },
    );
    const sub = curlSubscriptionFromExit(subUrl, B64_VLESS_SUB_UA);
    const json = curlSubscriptionFromExit(jsonUrl, XRAY_JSON_SUB_UA);
    if (sub.ok && decodeSubLinks(sub.body).length && json.ok) {
      return;
    }
    if (
      entryListeningOn8443() &&
      (sub.err.includes("404") || json.err.includes("404"))
    ) {
      if (!entryMirrorRefreshAttempted) {
        entryMirrorRefreshAttempted = true;
        const pairNs = `p${pairId}`;
        const light = spawnSync(
          D,
          [
            "exec",
            ENTRY,
            "bash",
            "-lc",
            `set -euo pipefail
mkdir -p /var/lib/vpn-subs/${pairNs}/incoming /var/lib/vpn-subs/${pairNs}/releases
for bin in /usr/local/bin/vpn-subs-sync-${pairNs} /usr/local/bin/vpn-subs-sync; do
  if [ -x "$bin" ]; then exec "$bin"; fi
done
exit 1
`,
          ],
          { encoding: "utf8" },
        );
        if (light.status === 0) {
          continue;
        }
      }
      if (!fullSubsResyncAttempted) {
        fullSubsResyncAttempted = true;
        await runEntrySubsSync(pairId, { forceRepublish: true });
        continue;
      }
    }
    lastDiag = [
      `attempt=${i + 1}`,
      `listen_8443=${listen.stdout.trim() || "(none)"}`,
      `subs_http=${subs.stdout.trim() || "(not running)"}`,
      `sub_ok=${sub.ok}`,
      `sub_links=${decodeSubLinks(sub.body).length}`,
      `json_ok=${json.ok}`,
      `sub_err=${sub.err}`,
      `json_err=${json.err}`,
    ].join(" ");
    await Bun.sleep(1_000);
  }
  throw new Error(`entry :8443 subscription not reachable: ${lastDiag}`);
}

function requireSubscriptionFromEntry(
  token: string,
  subsUrlPath: string,
): { links: string[]; xrayJson: string } {
  const pathPrefix = subsUrlPath.endsWith("/") ? subsUrlPath : `${subsUrlPath}/`;
  const subPath = `${pathPrefix}${encodeURIComponent(token)}`;
  const sub = curlSubscriptionFromExit(`${ENTRY_SUB_ORIGIN}${subPath}`, B64_VLESS_SUB_UA);
  if (!sub.ok) {
    throw new Error(`entry :8443 subscription fetch failed: ${sub.err}`);
  }
  const links = decodeSubLinks(sub.body);
  if (!links.length) {
    throw new Error("entry :8443 subscription returned no vless links");
  }
  const json = curlSubscriptionFromExit(`${ENTRY_SUB_ORIGIN}${subPath}/json`, XRAY_JSON_SUB_UA);
  if (!json.ok) {
    throw new Error(`entry :8443 xray subscription fetch failed: ${json.err}`);
  }
  return { links, xrayJson: json.body };
}

function rewriteVlessEntryHost(link: string, host = DOCKER_ENTRY_HOST): string {
  const parsed = parseVlessUri(link);
  const hashIdx = link.indexOf("#");
  const hash = hashIdx >= 0 ? link.slice(hashIdx) : "";
  const base = hashIdx >= 0 ? link.slice(0, hashIdx) : link;
  const qIdx = base.indexOf("?");
  const query = qIdx >= 0 ? base.slice(qIdx) : "";
  return `vless://${parsed.uuid}@${host}:${parsed.port}${query}${hash}`;
}

function linkLabel(link: string): string {
  const hash = link.split("#")[1];
  return hash ? decodeURIComponent(hash) : "";
}

function isTcpRealityLink(link: string): boolean {
  return linkLabel(link).includes(PROFILE_LABELS.tcpReality);
}

function isVisionRealityLink(link: string): boolean {
  const label = linkLabel(link);
  return label.includes(PROFILE_LABELS.vision) && !label.includes(PROFILE_LABELS.xhttp);
}

function visionSingboxConfigPath(pairId: number): string {
  return `/opt/vpn-manager/sidecars/${pairNamespace(pairId)}/vless-vision/config.json`;
}

const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

/** sing-box REALITY private_key (32-byte seed, base64) → public key (base64) for parity asserts. */
function realityPublicKeyFromSingboxPrivateB64(privateKeyB64: string): string {
  let seed: Buffer;
  try {
    seed = Buffer.from(privateKeyB64, "base64url");
  } catch {
    seed = Buffer.alloc(0);
  }
  if (seed.length !== 32) {
    const padded = privateKeyB64.replace(/-/g, "+").replace(/_/g, "/");
    seed = Buffer.from(padded, "base64");
  }
  if (seed.length !== 32) {
    throw new Error(`unexpected REALITY private_key length ${seed.length}`);
  }
  const priv = createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  const pub = createPublicKey(priv).export({ format: "der", type: "spki" });
  return Buffer.from(pub.subarray(pub.length - 32)).toString("base64");
}

const SINGBOX_INBOUND_PRIV_PY = `
import json, sys
doc = json.load(open(sys.argv[1]))
tag = sys.argv[2]
ib = next((i for i in doc.get("inbounds", []) if i.get("tag") == tag), None)
if not ib:
    raise SystemExit(f"missing inbound {tag!r}")
priv = ((ib.get("tls") or {}).get("reality") or {}).get("private_key") or ""
if not priv:
    raise SystemExit(f"missing private_key on {tag!r}")
print(priv)
`;

function loadSingboxInboundPublicKey(cfgPath: string, inboundTag: string): string {
  const res = spawnSync(
    D,
    ["exec", EXIT, "python3", "-c", SINGBOX_INBOUND_PRIV_PY, cfgPath, inboundTag],
    { encoding: "utf8" },
  );
  const priv = res.stdout.trim();
  if (res.status !== 0 || !priv) {
    throw new Error(`failed to read REALITY private_key for ${inboundTag}: ${res.stderr || res.stdout}`);
  }
  try {
    return realityPublicKeyFromSingboxPrivateB64(priv);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`failed to derive public key for ${inboundTag}: ${msg}`);
  }
}

function assertSni443SubscriptionParity(
  pairId: number,
  links: string[],
  xrayJsonBody: string,
): void {
  const cfg = visionSingboxConfigPath(pairId);
  const raw = JSON.parse(xrayJsonBody) as Record<string, unknown> | Record<string, unknown>[];
  const client = Array.isArray(raw) ? raw[0] : raw;
  const outbounds = (client.outbounds as Record<string, unknown>[] | undefined) ?? [];

  const check = (
    label: string,
    link: string | undefined,
    outboundTag: string,
    inboundTag: string,
    opts?: { expectFlow?: boolean },
  ) => {
    if (!link) throw new Error(`missing :443 share link for ${label}`);
    const pk = loadSingboxInboundPublicKey(cfg, inboundTag);
    const ibRes = spawnSync(
      D,
      ["exec", EXIT, "python3", "-c", "import json,sys; d=json.load(open(sys.argv[1])); print(json.dumps(next(i for i in d['inbounds'] if i.get('tag')==sys.argv[2])))", cfg, inboundTag],
      { encoding: "utf8" },
    );
    if (ibRes.status !== 0) {
      throw new Error(`missing sing-box inbound ${inboundTag}: ${ibRes.stderr}`);
    }
    const inbound = JSON.parse(ibRes.stdout) as Record<string, unknown>;
    const inboundParams = realityClientParamsFromSingboxInbound(inbound, pk, opts?.expectFlow ? { flow: "xtls-rprx-vision" } : undefined);
    const servedLink = realityClientParamsFromVlessLink(link);
    assertRealityParamsMatch(`${label} share link`, servedLink, { ...inboundParams, port: 443 }, opts);
    const ob = outbounds.find((o) => o.tag === outboundTag);
    if (!ob) throw new Error(`missing xray outbound ${outboundTag} in entry :8443/json`);
    const servedOb = realityClientParamsFromXrayOutbound(ob);
    assertRealityParamsMatch(`${label} xray json`, servedOb, { ...inboundParams, port: 443 }, opts);
  };

  const vision443 = links.find((l) => isVisionRealityLink(l) && parseVlessUri(l).port === 443);
  const tcp443 = links.find((l) => isTcpRealityLink(l) && parseVlessUri(l).port === 443);
  check("vision-443", vision443, "vision-443", "vless-vision-sni443-in", { expectFlow: true });
  check("tcp-reality-443", tcp443, "tcp-reality-443", "tcp-reality-sni443-in");
  console.log("sni443-real-binary-handshake: subscription parity OK (share links + xray/json vs live inbounds)");
}

async function curlMarkerOnce(socksPort: number, dockerCurl: boolean, markerUrl: string): Promise<string> {
  const args = [
    "-sS",
    "--http1.0",
    "--max-time",
    "20",
    "-x",
    `socks5h://127.0.0.1:${socksPort}`,
    markerUrl,
  ];
  if (dockerCurl) {
    const curlArgs = args.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(" ");
    const cmd = `body=$(curl ${curlArgs} 2>/tmp/sni443-curl.err || true); echo "$body"`;
    const res = spawnSync(D, ["exec", EXIT, "bash", "-lc", cmd], { encoding: "utf8" });
    const body = res.stdout.trim();
    if (body.includes("EXIT_FOREIGN_MARKER")) return body;
    const err = spawnSync(D, ["exec", EXIT, "bash", "-lc", "cat /tmp/sni443-curl.err 2>/dev/null || true"], {
      encoding: "utf8",
    });
    throw new Error(err.stdout.trim() || res.stderr || `curl failed for ${markerUrl}`);
  }
  throw new Error("curlMarkerOnce requires dockerCurl in sni443 handshake check");
}

async function curlMarkerViaSocks(socksPort: number, dockerCurl: boolean): Promise<string> {
  let lastErr = "";
  for (const url of MARKER_URLS) {
    try {
      return await curlMarkerOnce(socksPort, dockerCurl, url);
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
  }
  throw new Error(lastErr || "marker fetch failed");
}

async function probeMarkerThroughSocks(
  socksPort: number,
  opts: { expectFail?: boolean; logTag: string },
  remoteCfg: string,
): Promise<void> {
  spawnSync(D, ["exec", EXIT, "bash", "-lc", `pkill -f '${remoteCfg}' 2>/dev/null || true`]);

  const logPath = `/tmp/sni443-handshake-${socksPort}.log`;
  spawnSync(D, ["exec", "-d", EXIT, "bash", "-lc", `xray run -c ${remoteCfg} >${logPath} 2>&1`]);

  await Bun.sleep(8_000);
  let ok = false;
  let lastErr = "";
  for (let i = 0; i < 24; i++) {
    try {
      const body = await curlMarkerViaSocks(socksPort, true);
      if (body.includes("EXIT_FOREIGN_MARKER")) {
        ok = !opts.expectFail;
        break;
      }
      lastErr = `unexpected body: ${body.slice(0, 80)}`;
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
      if (opts.expectFail) {
        ok = true;
        break;
      }
    }
    await Bun.sleep(1_000);
  }

  spawnSync(D, ["exec", EXIT, "bash", "-lc", `pkill -f '${remoteCfg}' 2>/dev/null || true`]);

  if (!ok) {
    const tail = spawnSync(D, ["exec", EXIT, "bash", "-lc", `tail -40 ${logPath} 2>/dev/null || true`], {
      encoding: "utf8",
    });
    throw new Error(
      `sni443 handshake ${opts.logTag} failed (expectFail=${opts.expectFail ?? false}): ${lastErr}\n${tail.stdout}`,
    );
  }
  console.log(`sni443-real-binary-handshake: ${opts.logTag} OK`);
}

async function xrayHandshake(link: string, opts: { expectFail?: boolean; logTag: string }): Promise<void> {
  if (!findXrayExecutable()) throw new Error("xray binary not found for sni443 handshake");

  const parsed = parseVlessUri(link);
  const socksPort = await reserveLocalPort();
  const work = await mkdtemp(join(tmpdir(), "sni443-handshake-"));
  const remoteCfg = `/tmp/sni443-handshake-${socksPort}.json`;
  const writeInDocker = spawnSync(
    D,
    ["exec", "-i", EXIT, "bash", "-lc", `cat > ${remoteCfg}`],
    { input: JSON.stringify(buildXrayConfig({ socksPort, v: parsed }), null, 2), encoding: "utf8" },
  );
  if (writeInDocker.status !== 0) {
    await rm(work, { recursive: true, force: true }).catch(() => {});
    throw new Error(writeInDocker.stderr || "failed to write xray client config in exit container");
  }
  try {
    await probeMarkerThroughSocks(socksPort, opts, remoteCfg);
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

function writeXrayClientFromSubOnExit(input: {
  outboundTag: string;
  socksPort: number;
  remoteCfg: string;
  xrayJsonBody: string;
  realitySniOverride?: string;
}): void {
  console.log(`sni443-real-binary-handshake: xray subscription for ${input.outboundTag} from entry :8443`);
  const writeSub = spawnSync(
    D,
    ["exec", "-i", EXIT, "bash", "-lc", "cat > /tmp/sni443-handshake-sub.json"],
    { input: input.xrayJsonBody, encoding: "utf8" },
  );
  if (writeSub.status !== 0) {
    throw new Error(writeSub.stderr || "failed to stage xray subscription json on exit");
  }
  const sniOverridePy = input.realitySniOverride
    ? `
rs = (out[0].get("streamSettings") or {}).get("realitySettings") or {}
rs["serverName"] = ${JSON.stringify(input.realitySniOverride)}
`
    : "";
  const buildPy = `
import json
raw = json.load(open("/tmp/sni443-handshake-sub.json"))
client = raw[0] if isinstance(raw, list) else raw
tag = ${JSON.stringify(input.outboundTag)}
out = [o for o in client.get("outbounds", []) if o.get("tag") == tag]
if not out:
    raise SystemExit(f"missing outbound {tag!r}")
${sniOverridePy}
vnext = (out[0].get("settings") or {}).get("vnext") or []
if vnext:
    vnext[0]["address"] = ${JSON.stringify(DOCKER_ENTRY_HOST)}
rs = (out[0].get("streamSettings") or {}).get("realitySettings") or {}
if not rs.get("publicKey"):
    raise SystemExit(f"subscription outbound {tag!r} missing reality publicKey (refuse server-side patch)")
client = {
    "log": {"loglevel": "info"},
    "inbounds": [{"tag": "socks-in", "port": ${input.socksPort}, "listen": "127.0.0.1", "protocol": "socks"}],
    "outbounds": out + [{"tag": "direct", "protocol": "freedom"}],
    "routing": {"rules": [{"type": "field", "network": "tcp,udp", "outboundTag": tag}]},
}
json.dump(client, open(${JSON.stringify(input.remoteCfg)}, "w"))
`;
  const remoteBuildPy = `/tmp/sni443-handshake-build-${input.socksPort}.py`;
  const writeBuildPy = spawnSync(
    D,
    ["exec", "-i", EXIT, "bash", "-lc", `cat > '${remoteBuildPy}'`],
    { input: buildPy.trim(), encoding: "utf8" },
  );
  if (writeBuildPy.status !== 0) {
    throw new Error(writeBuildPy.stderr || "failed to stage xray client build script on exit");
  }
  const shell = `
set -euo pipefail
python3 '${remoteBuildPy}'
xray run -c '${input.remoteCfg}' -test
`;
  const res = spawnSync(D, ["exec", EXIT, "bash", "-lc", shell], { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(
      `failed to build xray client from subscription outbound ${input.outboundTag}: ${res.stderr || res.stdout}`,
    );
  }
}

async function xrayHandshakeFromSubOutbound(
  xrayJsonBody: string,
  outboundTag: string,
  opts: { expectFail?: boolean; logTag: string; realitySniOverride?: string },
): Promise<void> {
  if (!findXrayExecutable()) throw new Error("xray binary not found for sni443 handshake");
  const socksPort = await reserveLocalPort();
  const remoteCfg = `/tmp/sni443-handshake-sub-${socksPort}.json`;
  writeXrayClientFromSubOnExit({
    outboundTag,
    socksPort,
    remoteCfg,
    xrayJsonBody,
    realitySniOverride: opts.realitySniOverride,
  });
  await probeMarkerThroughSocks(socksPort, opts, remoteCfg);
}

async function sni443AlternateListenPort(pairId: number, inboundTag: string): Promise<number> {
  const cfg = visionSingboxConfigPath(pairId);
  const portsPy = `
import json, sys
doc = json.load(open(sys.argv[1]))
tag = sys.argv[2]
for ib in doc.get("inbounds", []):
  if ib.get("tag") == tag:
    print(ib.get("listen_port", 0))
    break
`;
  const res = spawnSync(D, ["exec", EXIT, "python3", "-c", portsPy, cfg, inboundTag], {
    encoding: "utf8",
  });
  return Number.parseInt(res.stdout.trim(), 10);
}

async function waitForExitInboundListen(pairId: number, inboundTag: string): Promise<void> {
  const listenPort = await sni443AlternateListenPort(pairId, inboundTag);
  if (!Number.isFinite(listenPort) || listenPort <= 0) {
    throw new Error(`missing ${inboundTag} listen_port in ${visionSingboxConfigPath(pairId)}`);
  }
  const portPat = `:${listenPort}([[:space:]]|$)`;
  for (let i = 0; i < 45; i++) {
    const ex = spawnSync(
      D,
      ["exec", EXIT, "bash", "-lc", `ss -tln 2>/dev/null | grep -E '${portPat}' || true`],
      { encoding: "utf8" },
    );
    if (ex.stdout.includes(String(listenPort))) return;
    await Bun.sleep(1_000);
  }
  throw new Error(`exit sing-box inbound ${inboundTag} not listening on :${listenPort}`);
}

async function waitForSni443RatholeAndInbound(pairId: number): Promise<void> {
  await waitForExitInboundListen(pairId, "vless-vision-in");
  const listenPort = await sni443AlternateListenPort(pairId, "vless-vision-sni443-in");
  if (!Number.isFinite(listenPort) || listenPort <= 0) {
    throw new Error(`missing vless-vision-sni443-in listen_port in ${visionSingboxConfigPath(pairId)}`);
  }
  const portPat = `:${listenPort}([[:space:]]|$)`;
  for (let i = 0; i < 90; i++) {
    const entry = spawnSync(
      D,
      ["exec", ENTRY, "bash", "-lc", `ss -tln 2>/dev/null | grep -E '${portPat}' || true`],
      { encoding: "utf8" },
    );
    const ex = spawnSync(
      D,
      ["exec", EXIT, "bash", "-lc", `ss -tln 2>/dev/null | grep -E '${portPat}' || true`],
      { encoding: "utf8" },
    );
    const ratholeLog = spawnSync(
      D,
      [
        "exec",
        ENTRY,
        "bash",
        "-lc",
        `grep -E 'vision_sni443.*Listening at 127.0.0.1:${listenPort}' /tmp/rathole-entry.log 2>/dev/null | tail -1 || true`,
      ],
      { encoding: "utf8" },
    );
    const entryTunnel =
      entry.stdout.includes(String(listenPort)) || ratholeLog.stdout.includes(String(listenPort));
    if (entryTunnel && ex.stdout.includes(String(listenPort))) {
      return;
    }
    await Bun.sleep(1_000);
  }
  throw new Error(`sni443 vision rathole/inbound not listening on :${listenPort}`);
}

function entryListeningOn8443(): boolean {
  const listen = spawnSync(
    D,
    ["exec", ENTRY, "bash", "-lc", "ss -tln 2>/dev/null | grep -E ':8443\\s' || true"],
    { encoding: "utf8" },
  );
  return listen.stdout.includes("8443");
}

function entrySubscriptionListenDiag(): string {
  const diag = spawnSync(
    D,
    [
      "exec",
      ENTRY,
      "bash",
      "-lc",
      `set +e
echo "nginx_pgrep=$(pgrep -a nginx | tr '\\n' ' | ')"
echo "listen_8443=$(ss -tln 2>/dev/null | grep -E ':8443\\s' || echo none)"
echo "listen_443=$(ss -tln 2>/dev/null | grep -E ':443\\s' || echo none)"
nginx -t 2>&1 | tail -8
tail -15 /var/log/nginx/error.log 2>/dev/null || true
`,
    ],
    { encoding: "utf8" },
  );
  return diag.stdout || diag.stderr || "(no diag)";
}

function waitForEntry8443Listen(maxSec: number): void {
  for (let i = 0; i < maxSec; i++) {
    if (entryListeningOn8443()) return;
    spawnSync(D, ["exec", ENTRY, "sleep", "1"]);
  }
}

function activateEntryRelayStack(): void {
  const entryActivate = spawnSync(D, ["exec", ENTRY, "bash", "/docker/e2e-relay-activate.sh", "entry"], {
    encoding: "utf8",
  });
  if (entryActivate.status !== 0) {
    throw new Error(`e2e-relay-activate entry failed: ${entryActivate.stderr || entryActivate.stdout}`);
  }
  waitForEntry8443Listen(30);
  if (!entryListeningOn8443()) {
    throw new Error(`entry :8443 not listening after e2e-relay-activate entry\n${entrySubscriptionListenDiag()}`);
  }
}

function ensureEntrySubscriptionFrontend(): void {
  if (!entryListeningOn8443()) {
    activateEntryRelayStack();
    return;
  }
  const entryEnsure = spawnSync(
    D,
    [
      "exec",
      ENTRY,
      "bash",
      "-lc",
      `set -euo pipefail
pgrep -x rathole >/dev/null || rathole -s /etc/vpn-relay/rathole-server.toml >>/tmp/rathole-entry.log 2>&1 &
pgrep -f 'vpn-subs/server.py' >/dev/null || python3 /usr/local/lib/vpn-subs/server.py >>/tmp/subs-http.log 2>&1 &
nginx -t
nginx -s reload 2>/dev/null || nginx
`,
    ],
    { encoding: "utf8" },
  );
  if (entryEnsure.status !== 0) {
    throw new Error(`entry subscription frontend ensure failed: ${entryEnsure.stderr || entryEnsure.stdout}`);
  }
  if (!entryListeningOn8443()) {
    activateEntryRelayStack();
  }
}

function stabilizeDockerRelayStack(): void {
  const exitActivate = spawnSync(D, ["exec", EXIT, "bash", "/docker/e2e-relay-activate.sh", "exit"], {
    encoding: "utf8",
  });
  if (exitActivate.status !== 0) {
    throw new Error(`e2e-relay-activate exit failed: ${exitActivate.stderr || exitActivate.stdout}`);
  }
  const visionSidecar = spawnSync(
    D,
    [
      "exec",
      EXIT,
      "bash",
      "-lc",
      `for u in /etc/systemd/system/test-vless-vision-p*.service; do
  [ -f "$u" ] || continue
  /docker/e2e-restart-sidecar-unit.sh "$(basename "$u")" || exit 1
done
`,
    ],
    { encoding: "utf8" },
  );
  if (visionSidecar.status !== 0) {
    throw new Error(`vision sidecar restart failed: ${visionSidecar.stderr || visionSidecar.stdout}`);
  }
  ensureEntrySubscriptionFrontend();
}

async function main() {
  loadServerDotenv();
  if (process.env.RELAY_E2E_SNI443 !== "1") {
    console.log("sni443-real-binary-handshake: skipped (RELAY_E2E_SNI443 not set)");
    return;
  }
  if (!existsSync(STATE_PATH)) {
    throw new Error(`missing harness state: ${STATE_PATH}`);
  }
  console.log("sni443-real-binary-handshake: stabilizing entry/exit docker stacks");
  stabilizeDockerRelayStack();
  const state = JSON.parse(readFileSync(STATE_PATH, "utf8")) as {
    pairId: number;
    token: string;
    subsUrlPath?: string;
  };
  const subsUrlPath = subsUrlPrefixForState(state);
  await refreshEntrySubsFrontendForPair(state.pairId);
  await runEntrySubsSync(state.pairId, { forceRepublish: true });
  await waitForEntrySubscriptionEndpoint(state.token, state.pairId, subsUrlPath);
  const markerProbe = spawnSync(D, ["exec", EXIT, "curl", "-fsS", "--max-time", "5", MARKER_URL], {
    encoding: "utf8",
  });
  if (markerProbe.status !== 0 || !markerProbe.stdout.includes("EXIT_FOREIGN_MARKER")) {
    throw new Error(
      `exit foreign marker unhealthy before handshake: ${markerProbe.stderr || markerProbe.stdout}`,
    );
  }
  const stream443 = spawnSync(
    D,
    ["exec", ENTRY, "bash", "-lc", "ss -tlnp | grep -E ':443\\s' || true"],
    { encoding: "utf8" },
  );
  if (!stream443.stdout.includes("443")) {
    throw new Error(`entry is not listening on TCP :443 for sni443 stream front: ${stream443.stdout}`);
  }
  await waitForSni443RatholeAndInbound(state.pairId);
  const { links, xrayJson } = requireSubscriptionFromEntry(state.token, subsUrlPath);
  console.log("sni443-real-binary-handshake: loaded subscription from entry :8443");
  assertSni443SubscriptionParity(state.pairId, links, xrayJson);

  const vision443 = links.find((l) => isVisionRealityLink(l) && parseVlessUri(l).port === 443);
  const tcp443 = links.find((l) => isTcpRealityLink(l) && parseVlessUri(l).port === 443);
  const tcpHigh = links.find((l) => isTcpRealityLink(l) && parseVlessUri(l).port !== 443);

  type HandshakeCase =
    | { tag: string; kind: "sub"; outboundTag: string }
    | { tag: string; kind: "vless"; link: string };

  const cases: HandshakeCase[] = [
    { tag: "vision-443", kind: "vless", link: vision443 ?? "" },
    { tag: "tcp-reality-443", kind: "vless", link: tcp443 ?? "" },
    { tag: "vision-high-port", kind: "sub", outboundTag: "vision" },
    { tag: "tcp-reality-high-port", kind: "vless", link: tcpHigh ?? "" },
  ];
  for (const c of cases) {
    if (c.kind === "sub") {
      await xrayHandshakeFromSubOutbound(xrayJson, c.outboundTag, { logTag: c.tag });
      continue;
    }
    if (!c.link) throw new Error(`missing subscription link for ${c.tag}`);
    await xrayHandshake(rewriteVlessEntryHost(c.link), { logTag: c.tag });
  }

  await xrayHandshakeFromSubOutbound(xrayJson, "vision-443", {
    expectFail: true,
    logTag: "swapped-sni-vision-443",
    realitySniOverride: "wrong-sni443-swapped.example.test",
  });
  console.log("sni443-real-binary-handshake: all paths verified");
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}