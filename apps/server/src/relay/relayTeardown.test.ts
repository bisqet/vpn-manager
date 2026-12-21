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
  parseTeardownOutput,
  PROTECTED_UNITS,
} from "./relayTeardown";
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
    expect(sshCalls).toHaveLength(1);
    expect(sshCalls[0]!.host).toBe("198.51.100.10");
    expect(sshCalls[0]!.remoteScript).toContain("# vpn-manager clear-server teardown");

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
    expect(sshCalls).toHaveLength(2);

    const entryHost = body.teardown.hosts.find((h) => h.side === "entry")!;
    const exitHost = body.teardown.hosts.find((h) => h.side === "exit")!;
    expect(entryHost.ok).toBe(true);
    expect(exitHost.ok).toBe(false);
    expect(exitHost.error).toContain("Connection refused");

    // Exit script must include the pair's slugged CDN service
    const exitCall = sshCalls.find((c) => c.host === "198.51.100.20")!;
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
