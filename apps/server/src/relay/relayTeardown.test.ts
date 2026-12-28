import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { hashPassword } from "../auth/password";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { migrate } from "../db/migrate";
import { createApp } from "../index";
import type { SshExecArgs, SshExecFn } from "../vpn/sshExec";
import { withDefaultRelayConfig } from "./defaults";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import {
  buildChainTeardownPlan,
  buildChainTeardownScript,
  buildClearServerPlan,
  buildClearServerScript,
  pairTeardownScope,
  parseTeardownOutput,
  PROTECTED_UNITS,
  type PairTeardownScope,
} from "./relayTeardown";
import { backboneLinkKey, pairNamespace } from "./isolation";
import { allocatePortsForPair, releasePortsForPair } from "./portAllocator";
import { generateRelayPairSecrets } from "./keys";

const masterKey = new Uint8Array(randomBytes(32));
const dbs: Database[] = [];

afterEach(() => {
  while (dbs.length > 0) {
    dbs.pop()!.close();
  }
});

async function setupAuthedApp(opts?: { sshExec?: SshExecFn }) {
  const db = new Database(":memory:");
  migrate(db);
  dbs.push(db);

  const hash = await hashPassword("admin-pass-123");
  db.query("INSERT INTO users (username, password_hash) VALUES ('admin', ?)").run(hash);

  const app = createApp(
    db,
    { masterKey },
    {
      profiles: {
        sshExec: opts?.sshExec,
      },
      chains: {
        sshExec: opts?.sshExec,
      },
    },
  );

  const loginRes = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "admin-pass-123" }),
  });
  expect(loginRes.status).toBe(200);
  const cookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0]!;
  return { db, app, cookie };
}

describe("relayTeardown plans & scripts", () => {
  test("per-chain Entry teardown stops only entry managed units and never touches SSH or protected units", () => {
    const config = withDefaultRelayConfig({
      name: "demo-pair",
      entryAddresses: { ipv4: "198.51.100.10" },
      exitAddresses: { ipv4: "198.51.100.20" },
    });

    const plan = buildChainTeardownPlan(config, "entry", 2222);
    expect(plan.side).toBe("entry");
    expect(plan.units).toContain("vpn-relay.service");
    expect(plan.units).toContain("vpn-fast.service");
    expect(plan.units).toContain("vpn-backbone-watch.service");
    expect(plan.units).toContain("vpn-backbone-watch.timer");
    expect(plan.units).toContain("vpn-sub-sync.service");
    expect(plan.units).toContain("vpn-sub-sync.timer");
    expect(plan.units).not.toContain("test-hy2.service");
    expect(plan.units).not.toContain("test-tuic.service");

    const script = buildChainTeardownScript(config, "entry", 2222);
    expect(script).toContain("vpn-relay.service");
    expect(script).toContain("vpn-fast.service");
    expect(script).toContain("/etc/vpn-relay");
    expect(script).toContain("/var/lib/vpn-subs");
    expect(script).toContain("nginx -t");
    expect(script).toContain("systemctl reload nginx");
    expect(script).toContain('"$port" = "2222"');
    expect(script).toContain("systemctl daemon-reload");

    for (const protectedUnit of PROTECTED_UNITS) {
      expect(plan.units).not.toContain(protectedUnit);
      expect(script).not.toContain(`'${protectedUnit}'`);
    }
  });

  test("per-chain Exit teardown includes slugged xray-cdn-<slug>.service but NEVER bare xray-cdn.service", () => {
    const withSlug = withDefaultRelayConfig({
      name: "demo-slug",
      entryAddresses: { ipv4: "198.51.100.10" },
      exitAddresses: { ipv4: "198.51.100.20" },
      cdnFallback: {
        enabled: true,
        cdnHost: "cdn.example.test",
        originHost: "origin.example.test",
        serviceName: "xray-cdn-alpha",
      },
    });

    const slugPlan = buildChainTeardownPlan(withSlug, "exit", 22);
    expect(slugPlan.units).toContain("test-hy2.service");
    expect(slugPlan.units).toContain("test-hy2-b.service");
    expect(slugPlan.units).toContain("test-tuic.service");
    expect(slugPlan.units).toContain("test-vless-vision.service");
    expect(slugPlan.units).toContain("test-xray-exit.service");
    expect(slugPlan.units).toContain("test-selfsteal.service");
    expect(slugPlan.units).toContain("xray-cdn-alpha.service");
    expect(slugPlan.units).not.toContain("xray-cdn.service");

    const withBare = withDefaultRelayConfig({
      name: "demo-bare",
      entryAddresses: { ipv4: "198.51.100.10" },
      exitAddresses: { ipv4: "198.51.100.20" },
      cdnFallback: {
        enabled: true,
        cdnHost: "cdn.example.test",
        originHost: "origin.example.test",
        serviceName: "xray-cdn",
      },
    });

    const barePlan = buildChainTeardownPlan(withBare, "exit", 22);
    expect(barePlan.units).not.toContain("xray-cdn.service");

    const exitScript = buildChainTeardownScript(withSlug, "exit", 22);
    expect(exitScript).toContain("'xray-cdn-alpha.service'");
    expect(exitScript).toContain("ip ruexit_awg");
    expect(exitScript).toContain("inet vpn_ruexit");
    expect(exitScript).toContain("/opt/vpn-manager/test-*");
    expect(exitScript).not.toContain("rm -rf '/opt/vpn-manager'");
  });

  test("exit teardown can append managed CDN shell before nginx cleanup", () => {
    const script = buildChainTeardownScript(null, "exit", 22, undefined, {
      exitAppendShell: "# vpn-manager embedded CDN teardown\nnginx -t",
    });
    expect(script).toContain("embedded CDN teardown");
    expect(script.indexOf("embedded CDN teardown")).toBeLessThan(script.indexOf("nginx_removed"));
  });

  test("Clear server script NEVER touches protected services, /opt/vpn-manager root, or SSH", () => {
    const plan = buildClearServerPlan({
      id: 1,
      label: "Test VPS",
      host: "198.51.100.30",
      sshPort: 2200,
    });
    const script = buildClearServerScript({ sshPort: 2200 });

    // Protected units must never be in static unit loop
    for (const protectedUnit of [
      "vpn-manager.service",
      "nginx.service",
      "xray-cdn.service",
      "cdn-quota-guard.service",
      "cdn-quota-guard.timer",
      "ssh.service",
      "sshd.service",
    ]) {
      expect(plan.units).not.toContain(protectedUnit);
      expect(script).not.toContain(`'${protectedUnit}'`);
    }

    // Dynamic xray-cdn-*.service scan must require Description=.*vpn-manager and skip bare xray-cdn.service
    expect(script).toContain("/etc/systemd/system/xray-cdn-*.service");
    expect(script).toContain('[ "$unit" = "xray-cdn.service" ]');
    expect(script).toContain("grep -qiE '^Description=.*vpn-manager'");

    // Must never delete /opt/vpn-manager itself, only /opt/vpn-manager/test-*
    expect(script).toContain("/opt/vpn-manager/test-*");
    expect(script).not.toContain("rm -rf '/opt/vpn-manager'");

    // Must never stop nginx or touch SSH port
    expect(script).not.toContain("systemctl stop nginx");
    expect(script).toContain('"$port" = "2200"');
    expect(script).toContain("(22|2200)/tcp|OpenSSH");
    expect(script).toContain("systemctl daemon-reload");
  });

  test("isolated pair teardown touches only p<id> units and transactional nginx remove", () => {
    const db = new Database(":memory:");
    migrate(db);
    dbs.push(db);
    db.run(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (10, 'e', '127.0.0.1', 22, 'root', X'', X''), (20, 'x', '127.0.0.2', 22, 'root', X'', X'')`,
    );
    db.run(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json)
       VALUES (1, 'pair-a', 10, 20, '{}')`,
    );
    const allocated = allocatePortsForPair(db, {
      pairId: 1,
      entryProfileId: 10,
      exitProfileId: 20,
      shareBackbone: true,
    });
    const config = withDefaultRelayConfig({
      name: "pair-a",
      shareBackbone: true,
      entryAddresses: { ipv4: "198.51.100.10" },
      exitAddresses: { ipv4: "198.51.100.20" },
      allocatedPorts: allocated,
    });
    const scope: PairTeardownScope = {
      pairId: 1,
      entryProfileId: 10,
      exitProfileId: 20,
      includeSharedBackbone: false,
    };
    const plan = buildChainTeardownPlan(config, "entry", 22, scope);
    expect(plan.units).toContain("vpn-relay-p1-entry.service");
    expect(plan.units).not.toContain("vpn-backbone-bb-10-20.service");
    expect(plan.units).not.toContain("vpn-relay-p2-entry.service");
    const script = buildChainTeardownScript(config, "entry", 22, scope);
    expect(script).toContain("vpn-relay-p1-entry.service");
    expect(script).not.toContain("vpn-relay-p2-entry.service");
    expect(script).not.toContain("vpn-backbone-bb-10-20.service");
    expect(script).toContain("trap rollback ERR");
    expect(script).toContain("/etc/nginx/snippets/vpn-subs-p1.conf");
  });

  test("shared backbone removed only when includeSharedBackbone is true", () => {
    const db = new Database(":memory:");
    migrate(db);
    dbs.push(db);
    db.run(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (10, 'e', '127.0.0.1', 22, 'root', X'', X''), (20, 'x', '127.0.0.2', 22, 'root', X'', X'')`,
    );
    db.run(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json)
       VALUES (2, 'pair-b', 10, 20, '{}')`,
    );
    const allocated = allocatePortsForPair(db, {
      pairId: 2,
      entryProfileId: 10,
      exitProfileId: 20,
      shareBackbone: true,
    });
    const config = withDefaultRelayConfig({
      name: "pair-b",
      shareBackbone: true,
      entryAddresses: { ipv4: "198.51.100.10" },
      exitAddresses: { ipv4: "198.51.100.20" },
      allocatedPorts: allocated,
    });
    const keptScope: PairTeardownScope = {
      pairId: 2,
      entryProfileId: 10,
      exitProfileId: 20,
      includeSharedBackbone: false,
    };
    const lastScope: PairTeardownScope = {
      pairId: 2,
      entryProfileId: 10,
      exitProfileId: 20,
      includeSharedBackbone: true,
    };
    const keptPlan = buildChainTeardownPlan(config, "entry", 22, keptScope);
    const lastPlan = buildChainTeardownPlan(config, "entry", 22, lastScope);
    expect(keptPlan.units).not.toContain("vpn-backbone-bb-10-20.service");
    expect(lastPlan.units).toContain("vpn-backbone-bb-10-20.service");
  });

  test("non-shared backbone torn down with pair (dedicated bb namespace)", () => {
    const db = new Database(":memory:");
    migrate(db);
    dbs.push(db);
    db.run(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (10, 'e', '127.0.0.1', 22, 'root', X'', X''), (20, 'x', '127.0.0.2', 22, 'root', X'', X'')`,
    );
    db.run(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json)
       VALUES (3, 'solo', 10, 20, '{}')`,
    );
    const allocated = allocatePortsForPair(db, {
      pairId: 3,
      entryProfileId: 10,
      exitProfileId: 20,
      shareBackbone: false,
    });
    const config = withDefaultRelayConfig({
      name: "solo",
      shareBackbone: false,
      entryAddresses: { ipv4: "198.51.100.10" },
      exitAddresses: { ipv4: "198.51.100.20" },
      allocatedPorts: allocated,
    });
    const scope: PairTeardownScope = {
      pairId: 3,
      entryProfileId: 10,
      exitProfileId: 20,
      includeSharedBackbone: true,
    };
    const plan = buildChainTeardownPlan(config, "entry", 22, scope);
    expect(plan.units).toContain(`vpn-backbone-${pairNamespace(3)}.service`);
  });

  test("pairTeardownScope + port release preserve shared backbone allocations for sibling pair", async () => {
    const db = new Database(":memory:");
    migrate(db);
    dbs.push(db);
    const entry = 1;
    const exit = 2;
    db.run(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (?, 'e', '127.0.0.1', 22, 'root', X'', X'')`,
      [entry],
    );
    db.run(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (?, 'x', '127.0.0.2', 22, 'root', X'', X'')`,
      [exit],
    );
    db.run(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, apply_status)
       VALUES (1, 'a', ?, ?, ?, 'applied')`,
      [entry, exit, JSON.stringify({ shareBackbone: true })],
    );
    const decoyExit = 3;
    db.run(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (?, 'decoy', '127.0.0.3', 22, 'root', X'', X'')`,
      [decoyExit],
    );
    db.run(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, apply_status)
       VALUES (2, 'b', ?, ?, ?, 'applied')`,
      [entry, decoyExit, JSON.stringify({ shareBackbone: true })],
    );
    allocatePortsForPair(db, { pairId: 1, entryProfileId: entry, exitProfileId: exit, shareBackbone: true });
    allocatePortsForPair(db, { pairId: 2, entryProfileId: entry, exitProfileId: exit, shareBackbone: true });

    const scope1 = pairTeardownScope(db, 1, entry, exit, { shareBackbone: true } as ReturnType<
      typeof withDefaultRelayConfig
    >);
    expect(scope1.includeSharedBackbone).toBe(false);

    releasePortsForPair(db, 1, {
      releaseSharedBackboneIfUnused: scope1.includeSharedBackbone,
      entryProfileId: entry,
      exitProfileId: exit,
    });
    const bbKey = backboneLinkKey(entry, exit);
    expect(
      db.query<{ c: number }, [string]>(`SELECT COUNT(*) AS c FROM host_port_allocations WHERE backbone_link_key = ?`).get(
        bbKey,
      )!.c,
    ).toBeGreaterThan(0);

    db.run(`DELETE FROM relay_pairs WHERE id = 1`);
    const scope2 = pairTeardownScope(db, 2, entry, exit, { shareBackbone: true } as ReturnType<
      typeof withDefaultRelayConfig
    >);
    expect(scope2.includeSharedBackbone).toBe(true);
    releasePortsForPair(db, 2, {
      releaseSharedBackboneIfUnused: scope2.includeSharedBackbone,
      entryProfileId: entry,
      exitProfileId: exit,
    });
    expect(
      db.query<{ c: number }, [string]>(`SELECT COUNT(*) AS c FROM host_port_allocations WHERE backbone_link_key = ?`).get(
        bbKey,
      )!.c,
    ).toBe(0);
  });

  test("parseTeardownOutput extracts structured counts and warnings", () => {
    const out = [
      "STOPPED_UNIT:vpn-relay.service",
      "STOPPED_UNIT:vpn-fast.service",
      "REMOVED_PATH:/etc/vpn-relay",
      "CLOSED_FW:nft delete table ip ruexit_awg",
      "WARNING:nginx config test failed",
      "TEARDOWN_DONE",
    ].join("\n");
    const parsed = parseTeardownOutput(out, "");
    expect(parsed).toEqual({
      stoppedUnits: ["vpn-relay.service", "vpn-fast.service"],
      removedPaths: ["/etc/vpn-relay"],
      closedFirewall: ["nft delete table ip ruexit_awg"],
      warnings: ["nginx config test failed"],
    });
  });
});

describe("Clear server & Chain teardown API routes", () => {
  test("POST /api/profiles/:id/clear with dryRun=true returns plan without calling SSH", async () => {
    const sshCalls: SshExecArgs[] = [];
    const sshExec: SshExecFn = async (args) => {
      sshCalls.push(args);
      return { code: 0, stdout: "TEARDOWN_DONE\n", stderr: "" };
    };
    const { db, app, cookie } = await setupAuthedApp({ sshExec });

    const enc = await encryptVpnPassword(masterKey, "secret-pw");
    const inserted = db
      .query(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get("Test Server", "198.51.100.10", 22, "root", enc.ciphertext, enc.nonce) as { id: number };

    const dryRes = await app.request(`/api/profiles/${inserted.id}/clear`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ dryRun: true }),
    });
    expect(dryRes.status).toBe(200);
    const dryBody = (await dryRes.json()) as {
      ok: boolean;
      dryRun: boolean;
      plan: { profileId: number; units: string[]; protectedUnits: string[] };
    };
    expect(dryBody.ok).toBe(true);
    expect(dryBody.dryRun).toBe(true);
    expect(dryBody.plan.profileId).toBe(inserted.id);
    expect(dryBody.plan.units).toContain("vpn-relay.service");
    expect(dryBody.plan.protectedUnits).toContain("vpn-manager.service");
    expect(sshCalls).toHaveLength(0);

    // GET /clear-plan alias
    const planRes = await app.request(`/api/profiles/${inserted.id}/clear-plan`, {
      headers: { Cookie: cookie },
    });
    expect(planRes.status).toBe(200);
    expect(sshCalls).toHaveLength(0);
  });

  test("POST /api/profiles/:id/clear executes Clear server script via SSH and returns summary", async () => {
    const sshCalls: SshExecArgs[] = [];
    const sshExec: SshExecFn = async (args) => {
      sshCalls.push(args);
      if (args.remoteScript.includes("/etc/vpn-manager/owner.json")) {
        return { code: 0, stdout: "{}", stderr: "" };
      }
      return {
        code: 0,
        stdout: [
          "STOPPED_UNIT:vpn-relay.service",
          "REMOVED_PATH:/etc/vpn-relay",
          "CLOSED_FW:nft delete table ip ruexit_awg",
          "TEARDOWN_DONE",
        ].join("\n"),
        stderr: "",
      };
    };
    const { db, app, cookie } = await setupAuthedApp({ sshExec });

    const enc = await encryptVpnPassword(masterKey, "secret-pw");
    const inserted = db
      .query(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get("Test Server", "198.51.100.10", 22, "root", enc.ciphertext, enc.nonce) as { id: number };

    const res = await app.request(`/api/profiles/${inserted.id}/clear`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    expect(sshCalls.length).toBeGreaterThanOrEqual(1);
    const teardownCall = sshCalls.find((c) =>
      c.remoteScript.includes("# vpn-manager clear-server teardown"),
    );
    expect(teardownCall).toBeDefined();
    expect(teardownCall!.host).toBe("198.51.100.10");

    const body = (await res.json()) as {
      ok: boolean;
      dryRun: boolean;
      result: { stoppedUnits: string[]; removedPaths: string[]; closedFirewall: string[] };
    };
    expect(body.ok).toBe(true);
    expect(body.dryRun).toBe(false);
    expect(body.result.stoppedUnits).toEqual(["vpn-relay.service"]);
    expect(body.result.removedPaths).toEqual(["/etc/vpn-relay"]);
    expect(body.result.closedFirewall).toEqual(["nft delete table ip ruexit_awg"]);
  });

  test("DELETE /api/chains/:id?cleanupServers=1 runs Entry & Exit teardown and deletes chain + relay_pair", async () => {
    const sshCalls: SshExecArgs[] = [];
    const sshExec: SshExecFn = async (args) => {
      sshCalls.push(args);
      if (args.remoteScript.includes("owner.json")) {
        return { code: 0, stdout: "{}", stderr: "" };
      }
      if (args.host === "198.51.100.20") {
        throw new Error("Connection refused");
      }
      return {
        code: 0,
        stdout: "STOPPED_UNIT:vpn-relay.service\nREMOVED_PATH:/etc/vpn-relay\nTEARDOWN_DONE\n",
        stderr: "",
      };
    };
    const { db, app, cookie } = await setupAuthedApp({ sshExec });

    const enc = await encryptVpnPassword(masterKey, "secret-pw");
    const entry = db
      .query(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get("Entry", "198.51.100.10", 22, "root", enc.ciphertext, enc.nonce) as { id: number };
    const exit = db
      .query(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get("Exit", "198.51.100.20", 22, "root", enc.ciphertext, enc.nonce) as { id: number };

    const chain = db
      .query("INSERT INTO chains (name) VALUES (?) RETURNING id")
      .get("RU->DE") as { id: number };
    db.query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 0, ?)").run(
      chain.id,
      entry.id,
    );
    db.query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 1, ?)").run(
      chain.id,
      exit.id,
    );

    const cfg = withDefaultRelayConfig({
      name: "RU->DE",
      entryAddresses: { ipv4: "198.51.100.10" },
      exitAddresses: { ipv4: "198.51.100.20" },
      cdnFallback: {
        enabled: true,
        cdnHost: "cdn.example.test",
        originHost: "origin.example.test",
        serviceName: "xray-cdn-pair1",
      },
    });
    const secrets = await generateRelayPairSecrets();
    const encSec = await encryptRelaySecrets(masterKey, secrets);
    db.query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("RU->DE", entry.id, exit.id, JSON.stringify(cfg), encSec.ciphertext, encSec.nonce);

    const res = await app.request(`/api/chains/${chain.id}?cleanupServers=1`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      teardown: {
        attempted: boolean;
        hosts: Array<{ side: string; host: string; ok: boolean; error?: string }>;
      };
    };
    expect(body.ok).toBe(true);
    expect(body.teardown.attempted).toBe(true);
    expect(body.teardown.hosts).toHaveLength(2);
    expect(sshCalls.length).toBeGreaterThanOrEqual(2);

    const entryHost = body.teardown.hosts.find((h) => h.side === "entry")!;
    const exitHost = body.teardown.hosts.find((h) => h.side === "exit")!;
    expect(entryHost.ok).toBe(true);
    expect(exitHost.ok).toBe(false);
    expect(exitHost.error).toContain("Connection refused");

    // Exit script must include the pair's slugged CDN service
    const exitCall = sshCalls.find(
      (c) => c.host === "198.51.100.20" && c.remoteScript.includes("xray-cdn-pair1"),
    )!;
    expect(exitCall.remoteScript).toContain("'xray-cdn-pair1.service'");

    // DB records are still deleted even though exit was unreachable
    expect(db.query("SELECT id FROM chains WHERE id = ?").get(chain.id)).toBeNull();
    expect(db.query("SELECT id FROM relay_pairs WHERE entry_profile_id = ?").get(entry.id)).toBeNull();
  });

  test("DELETE /api/chains/:id without cleanupServers deletes DB-only without SSH", async () => {
    const sshCalls: SshExecArgs[] = [];
    const sshExec: SshExecFn = async (args) => {
      sshCalls.push(args);
      return { code: 0, stdout: "TEARDOWN_DONE\n", stderr: "" };
    };
    const { db, app, cookie } = await setupAuthedApp({ sshExec });

    const chain = db
      .query("INSERT INTO chains (name) VALUES (?) RETURNING id")
      .get("DB-only") as { id: number };

    const res = await app.request(`/api/chains/${chain.id}`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(200);
    expect(sshCalls).toHaveLength(0);
    expect(db.query("SELECT id FROM chains WHERE id = ?").get(chain.id)).toBeNull();
  });
});
