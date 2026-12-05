#!/usr/bin/env bun
/**
 * Docker e2e: adopted live-like pair — subscriber add / rotate / delete with hy2 + panel proofs.
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { hashPassword } from "../../apps/server/src/auth/password";
import { migrate } from "../../apps/server/src/db/migrate";
import { encryptVpnPassword } from "../../apps/server/src/crypto/vpnSecret";
import { buildAdoptExistingPairFixture } from "../../apps/server/src/relay/adoptExistingPairFixture";
import { applyRelayPair } from "../../apps/server/src/relay/relayApply";
import { encryptRelaySecrets } from "../../apps/server/src/relay/relaySecretsCrypto";
import type { RelayPairConfig } from "../../apps/server/src/relay/types";
import { createApp } from "../../apps/server/src/index";
import { loadEnv } from "../../apps/server/src/env";
import { relayImportLive } from "../../apps/server/src/routes/relayImport";
import { buildSshExecUsingSpawn } from "../../apps/server/src/vpn/sshExec";
import type { SshExecFn } from "../../apps/server/src/vpn/sshExec";

const ROOT = join(import.meta.dir, "../..");
const ENTRY = { host: "127.0.0.1", port: 10022, user: "root", password: "e2e" };
const EXIT = { host: "127.0.0.1", port: 10023, user: "root", password: "e2e" };
const EXIT_C = "relay-e2e-exit-1";
const ENTRY_C = "relay-e2e-entry-1";

const ADOPTED_PANEL_HOST = process.env.ADOPTED_PANEL_HOST ?? "203.0.113.20";
const ADOPTED_PANEL_PORT = process.env.ADOPTED_PANEL_PORT ?? "22053";
const HOST_PANEL_DB = join(ROOT, "scripts/relay-e2e/.tmp/adopted-panel-host.db");
const HOST_PANEL_STATE = join(ROOT, "scripts/relay-e2e/.tmp/adopted-panel-http-state.json");
const STUB_PY = join(ROOT, "scripts/relay-e2e/docker/adopted-panel-stub.py");
const SEED_PY = join(ROOT, "scripts/relay-e2e/docker/seed-adopted-panel-db.py");

let hostPanelStub: ReturnType<typeof Bun.spawn> | null = null;

const ORIG_TOKEN = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const ORIG_HY2_USER = "user-alpha";
const ORIG_HY2_PASS = "hy2-user-pass-alpha";
const ENTRY_HY2_OBFS = "entry-hy2-fast-obfs-not-exit-sidecar";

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
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

async function dockerExec(script: string) {
  const proc = Bun.spawn(["docker", "exec", EXIT_C, "bash", "-lc", script], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const code = await proc.exited;
  return {
    code,
    stdout: await new Response(proc.stdout).text(),
    stderr: await new Response(proc.stderr).text(),
  };
}

async function dockerExecEntry(script: string) {
  const proc = Bun.spawn(["docker", "exec", ENTRY_C, "bash", "-lc", script], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const code = await proc.exited;
  return {
    code,
    stdout: await new Response(proc.stdout).text(),
    stderr: await new Response(proc.stderr).text(),
  };
}

async function uploadFile(sshExec: SshExecFn, conn: typeof ENTRY, path: string, content: string) {
  const b64 = Buffer.from(content, "utf8").toString("base64");
  const dir = path.replace(/\/[^/]+$/, "");
  const r = await sshExec({
    ...conn,
    remoteScript: `set -euo pipefail
mkdir -p '${dir.replace(/'/g, "'\\''")}'
echo '${b64}' | base64 -d > '${path.replace(/'/g, "'\\''")}'
`,
    timeoutMs: 120_000,
    stdoutLimit: 0,
  });
  if (r.code !== 0) throw new Error(`upload ${path}: ${r.stderr || r.stdout}`);
}

function hy2SidecarYaml(obfs: string, users: Record<string, string>) {
  const lines = Object.entries(users).map(([u, p]) => `    ${u}: ${p}`);
  return `listen: :443
obfs:
  type: salamander
  password: ${obfs}
auth:
  type: userpass
  userpass:
${lines.join("\n")}
`;
}

async function remoteSha(sshExec: SshExecFn, conn: typeof ENTRY, path: string): Promise<string> {
  const r = await sshExec({
    ...conn,
    remoteScript: `set -euo pipefail
if [ -f '${path.replace(/'/g, "'\\''")}' ]; then sha256sum '${path.replace(/'/g, "'\\''")}' | awk '{print $1}'; fi
`,
    timeoutMs: 60_000,
  });
  return r.stdout.trim();
}

function panelForeignClientsDigestFromState(): string {
  const state = JSON.parse(readFileSync(HOST_PANEL_STATE, "utf8")) as {
    inbounds?: { tag?: string; settings?: string }[];
  };
  const rows: { inbound?: string; client: unknown }[] = [];
  for (const ib of state.inbounds ?? []) {
    const settings = JSON.parse(ib.settings ?? "{}") as { clients?: { email?: string }[] };
    for (const c of settings.clients ?? []) {
      if (c.email === "foreign-xhttp@example.com" || c.email === "test@example.com") {
        rows.push({ inbound: ib.tag, client: c });
      }
    }
  }
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

async function ensureAdoptedPanelLoopback() {
  const script = `set -euo pipefail
if ! ip addr show dev lo | grep -q '${ADOPTED_PANEL_HOST}/'; then
  sudo ip addr add '${ADOPTED_PANEL_HOST}/32' dev lo 2>/dev/null || ip addr add '${ADOPTED_PANEL_HOST}/32' dev lo
fi
ping -c1 -W2 '${ADOPTED_PANEL_HOST}' >/dev/null
`;
  const proc = Bun.spawn(["bash", "-lc", script], { stdout: "pipe", stderr: "pipe" });
  const code = await proc.exited;
  if (code !== 0) {
    const err = await new Response(proc.stderr).text();
    throw new Error(`loopback alias ${ADOPTED_PANEL_HOST} unavailable: ${err}`);
  }
}

async function waitForHostPanelStubLogin() {
  const loginUrl = `http://${ADOPTED_PANEL_HOST}:${ADOPTED_PANEL_PORT}/login`;
  const form = "username=admin&password=admin&twoFactorCode=";
  for (let i = 0; i < 90; i++) {
    const proc = Bun.spawn(
      ["curl", "-fsS", "--max-time", "2", "-X", "POST", "-d", form, loginUrl],
      { stdout: "pipe", stderr: "pipe" },
    );
    const code = await proc.exited;
    const out = await new Response(proc.stdout).text();
    if (code === 0 && out.includes('"success":true')) return;
    await Bun.sleep(500);
  }
  throw new Error("host adopted panel stub did not accept login");
}

async function startHostPanelStub() {
  if (existsSync(HOST_PANEL_STATE)) unlinkSync(HOST_PANEL_STATE);
  if (existsSync(HOST_PANEL_DB)) unlinkSync(HOST_PANEL_DB);
  const seed = Bun.spawn(["python3", SEED_PY], {
    env: { ...process.env, ADOPTED_PANEL_DB: HOST_PANEL_DB },
    stdout: "pipe",
    stderr: "pipe",
  });
  if ((await seed.exited) !== 0) {
    throw new Error(`seed host panel db: ${await new Response(seed.stderr).text()}`);
  }
  hostPanelStub = Bun.spawn(["python3", STUB_PY], {
    env: {
      ...process.env,
      ADOPTED_PANEL_DB: HOST_PANEL_DB,
      ADOPTED_PANEL_STATE: HOST_PANEL_STATE,
      ADOPTED_PANEL_BIND: "0.0.0.0",
      ADOPTED_PANEL_PORT,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    await waitForHostPanelStubLogin();
  } catch (e) {
    const stubErr = hostPanelStub.stderr ? await new Response(hostPanelStub.stderr).text() : "";
    stopHostPanelStub();
    throw new Error(`${e instanceof Error ? e.message : e}\nstub stderr: ${stubErr}`);
  }
}

function stopHostPanelStub() {
  if (hostPanelStub) {
    hostPanelStub.kill();
    hostPanelStub = null;
  }
}

async function hy2Proof(authUser: string, authPass: string): Promise<boolean> {
  const script = `HY2_SERVER='172.30.0.10:25443' HY2_TOKEN='${authUser}:${authPass}' HY2_OBFS='${ENTRY_HY2_OBFS}' bash -lc '
set -eu
cat > /tmp/hy2-adopted-client.yaml <<EOF
logLevel: info
server: \${HY2_SERVER}
auth: \${HY2_TOKEN}
obfs:
  type: salamander
  salamander:
    password: \${HY2_OBFS}
tls:
  sni: relay
  insecure: true
socks5:
  listen: 127.0.0.1:11083
EOF
pkill -f hy2-adopted-client.yaml 2>/dev/null || true
/usr/local/bin/hysteria client -c /tmp/hy2-adopted-client.yaml >/tmp/hy2-adopted-client.log 2>&1 &
sleep 5
curl -fsS --max-time 15 -x socks5h://127.0.0.1:11083 http://172.30.0.20:18881/ | grep -q EXIT_FOREIGN_MARKER
'`;
  const { code } = await dockerExecEntry(script);
  return code === 0;
}

async function syncEntrySubs(sshExec: SshExecFn) {
  for (let i = 0; i < 45; i++) {
    const r = await sshExec({
      ...ENTRY,
      remoteScript: "/usr/local/bin/vpn-subs-sync",
      timeoutMs: 120_000,
    });
    if (r.code === 0) return;
    await Bun.sleep(2000);
  }
  throw new Error("entry subs sync failed");
}

async function xrayVisionProof(token: string): Promise<boolean> {
  const { code } = await dockerExec(
    `XRAY_PROOF_TOKEN='${token}' bash /docker/xray-vision-proof.sh`,
  );
  return code === 0;
}

async function main() {
  loadServerDotenv();
  process.env.RELAY_E2E_LOCAL_XRAY = "1";
  process.env.VPN_SSH_ENABLED = "1";
  process.env.VPN_MANAGER_PANEL_TLS_INSECURE = "1";

  const fixture = buildAdoptExistingPairFixture();
  const config: RelayPairConfig = {
    ...fixture.config,
    entryAddresses: { ...fixture.config.entryAddresses, ipv4: "172.30.0.10", ipv6: "fd90::10" },
    exitAddresses: {
      ...fixture.config.exitAddresses,
      ipv4: "172.30.0.20",
      ipv6: "fd90::20",
      tlsName: "relay.test",
    },
    relayE2eDockerMode: true,
  };
  const secrets = fixture.secrets;
  const entryFiles = { ...fixture.entryFiles };
  const exitFiles = { ...fixture.exitFiles };

  const obfsA = secrets.hy2ObfsPassword ?? "obfs-password-alpha";
  exitFiles["/root/test-hy2/config.yaml"] = hy2SidecarYaml(obfsA, { [ORIG_HY2_USER]: ORIG_HY2_PASS });
  exitFiles["/root/test-hy2-b/config.yaml"] = `listen: :16443\nobfs:\n  type: salamander\n  password: ${secrets.hy2ObfsPasswordB ?? "obfs-password-beta"}\n`;
  mkdirSync(join(ROOT, "scripts/relay-e2e/.tmp"), { recursive: true });

  const sshExec = buildSshExecUsingSpawn();
  for (const [p, c] of Object.entries(entryFiles)) await uploadFile(sshExec, ENTRY, p, c);
  for (const [p, c] of Object.entries(exitFiles)) await uploadFile(sshExec, EXIT, p, c);

  await dockerExec("python3 /docker/seed-adopted-panel-db.py");
  await ensureAdoptedPanelLoopback();
  await startHostPanelStub();

  await dockerExecEntry("/docker/e2e-relay-activate.sh entry");
  await dockerExec("/docker/e2e-relay-activate.sh exit");

  const env = loadEnv();
  const dbPath = join(ROOT, "scripts/relay-e2e/.tmp/adopted-lifecycle.db");
  const db = new Database(dbPath);
  migrate(db);
  db.query("DELETE FROM users").run();
  db.query("INSERT INTO users (username, password_hash) VALUES (?, ?)").run(
    "admin",
    await hashPassword("e2e-admin"),
  );

  const encPass = await encryptVpnPassword(env.masterKey, "e2e");
  const mkProfile = (label: string, host: string, port: number) =>
    (
      db
        .query(
          `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
         VALUES (?, ?, ?, 'root', ?, ?, 'working') RETURNING id`,
        )
        .get(label, host, port, encPass.ciphertext, encPass.nonce) as { id: number }
    ).id;

  const entryId = mkProfile("adopted-entry", ENTRY.host, ENTRY.port);
  const exitId = mkProfile("adopted-exit", EXIT.host, EXIT.port);
  const enc = await encryptRelaySecrets(env.masterKey, secrets);
  const pair = db
    .query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get("adopted-lifecycle", entryId, exitId, JSON.stringify(config), enc.ciphertext, enc.nonce) as {
    id: number;
  };

  for (let i = 0; i < 120; i++) {
    const entryReady = await sshExec({
      ...ENTRY,
      remoteScript: "test -s /etc/vpn-relay/rathole-server.toml",
      timeoutMs: 10_000,
    });
    const exitReady = await sshExec({
      ...EXIT,
      remoteScript: "test -s /etc/vpn-relay/rathole-client.v4.toml",
      timeoutMs: 10_000,
    });
    if (entryReady.code === 0 && exitReady.code === 0) break;
    await Bun.sleep(500);
  }

  await relayImportLive({
    db,
    masterKey: env.masterKey,
    relayPairId: pair.id,
    sshExec,
    importSubscribers: true,
  });

  const app = createApp(db, env, { relay: { sshExec } });
  const server = Bun.serve({ port: 3101, fetch: app.fetch, idleTimeout: 255 });
  await Bun.sleep(300);

  const base = "http://127.0.0.1:3101/api";
  const jar: { cookie?: string } = {};
  async function api(path: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    if (jar.cookie) headers.set("cookie", jar.cookie);
    const res = await fetch(`${base}${path}`, { ...init, headers });
    const set = res.headers.get("set-cookie");
    if (set) jar.cookie = set.split(";")[0]!;
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* ignore */
    }
    return { res, json, text };
  }

  const login = await api("/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "e2e-admin" }),
  });
  if (!login.res.ok) throw new Error(`login: ${login.text}`);

  await waitForHostPanelStubLogin();

  const creds = await api(`/relay-pairs/${pair.id}/exit-panel-credentials`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      panelHostname: ADOPTED_PANEL_HOST,
      panelWebBasePath: "/",
      panelAdminUsername: "admin",
      panelAdminPassword: "admin",
      panelHttpsPort: Number(ADOPTED_PANEL_PORT),
    }),
  });
  if (!creds.res.ok) throw new Error(`exit-panel-credentials: ${creds.text}`);

  const apply1 = await applyRelayPair({
    db,
    masterKey: env.masterKey,
    relayPairId: pair.id,
    sshExec,
  });
  if (!apply1.noop) throw new Error(`expected import-first apply noop: ${JSON.stringify(apply1)}`);
  db.query(
    `UPDATE relay_pairs SET apply_status = 'applied', last_apply_error = NULL WHERE id = ?`,
  ).run(pair.id);

  const baselineFastExitSubs = await remoteSha(sshExec, EXIT, "/root/vpn-subs/subs-users.json");
  const baselinePanelForeign = panelForeignClientsDigestFromState();
  const baselineFastEntry = await remoteSha(sshExec, ENTRY, "/etc/vpn-relay/fast.json");

  if (!(await hy2Proof(ORIG_HY2_USER, ORIG_HY2_PASS))) {
    throw new Error("original hy2 proof failed before lifecycle");
  }
  await syncEntrySubs(sshExec);
  if (!(await xrayVisionProof(ORIG_TOKEN))) {
    throw new Error("original vision proof failed before lifecycle");
  }

  const addToken = "33333333-3333-4333-8333-333333333333";
  const addName = "Lifecycle-Adopted-Add";
  const add = await api(`/relay-pairs/${pair.id}/subscribers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ displayName: addName, token: addToken }),
  });
  if (!add.res.ok) throw new Error(`add subscriber: ${add.text}`);

  const newHy2User = addName;
  if (!(await hy2Proof(newHy2User, addToken))) throw new Error("hy2 proof failed for added subscriber");
  if (!(await hy2Proof(ORIG_HY2_USER, ORIG_HY2_PASS))) throw new Error("original hy2 lost after add");
  await syncEntrySubs(sshExec);
  if (!(await xrayVisionProof(addToken))) throw new Error("vision proof failed for added subscriber");
  if (panelForeignClientsDigestFromState() !== baselinePanelForeign) {
    throw new Error("foreign panel clients changed after add");
  }
  if ((await remoteSha(sshExec, EXIT, "/root/vpn-subs/subs-users.json")) === baselineFastExitSubs) {
    throw new Error("subs-users.json unchanged after add");
  }

  const subRow = await api(`/relay-pairs/${pair.id}/subscribers`);
  const added = (subRow.json as { subscribers?: { id: number; token: string }[] }).subscribers?.find(
    (s) => s.token === addToken,
  );
  if (!added) throw new Error("added subscriber missing");

  const rotate = await api(`/relay-pairs/${pair.id}/subscribers/${added.id}/rotate-token`, {
    method: "POST",
  });
  if (!rotate.res.ok) throw new Error(`rotate: ${rotate.text}`);
  const newToken = (rotate.json as { token: string }).token;

  if (await hy2Proof(addToken, addToken)) throw new Error("old token hy2 still works after rotate");
  if (!(await hy2Proof(newHy2User, newToken))) throw new Error("rotated hy2 proof failed");
  if (!(await hy2Proof(ORIG_HY2_USER, ORIG_HY2_PASS))) throw new Error("original hy2 lost after rotate");
  if (panelForeignClientsDigestFromState() !== baselinePanelForeign) {
    throw new Error("foreign panel clients changed after rotate");
  }

  const del = await api(`/relay-pairs/${pair.id}/subscribers/${added.id}`, { method: "DELETE" });
  if (!del.res.ok) throw new Error(`delete: ${del.text}`);

  if (await hy2Proof(newHy2User, newToken)) throw new Error("deleted subscriber hy2 still works");
  if (!(await hy2Proof(ORIG_HY2_USER, ORIG_HY2_PASS))) throw new Error("original hy2 lost after delete");
  if (panelForeignClientsDigestFromState() !== baselinePanelForeign) {
    throw new Error("foreign panel clients changed after delete");
  }
  if ((await remoteSha(sshExec, ENTRY, "/etc/vpn-relay/fast.json")) !== baselineFastEntry) {
    const fast = await sshExec({
      ...ENTRY,
      remoteScript: "cat /etc/vpn-relay/fast.json",
      timeoutMs: 30_000,
    });
    if (fast.stdout.split(`"${ORIG_HY2_USER}"`).length - 1 !== 1) {
      throw new Error("entry fast.json original user corrupted after delete");
    }
  }

  server.stop(true);
  db.close();
  stopHostPanelStub();
  console.log("adopted-subscriber-lifecycle-check OK");
}

if (import.meta.main) {
  main()
    .catch((e) => {
      console.error(e);
      process.exit(1);
    })
    .finally(() => {
      stopHostPanelStub();
    });
}