import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SESSION_COOKIE } from "../auth/cookie";
import type { Env } from "../env";
import { withDefaultRelayConfig } from "../relay/defaults";
import {
  beginRoutingApplyJob,
  finishRoutingApplyJob,
  resetRoutingApplyJobsForTests,
} from "../relay/routingApplyJobs";
import { createApp } from "../index";
import { migrate } from "../db/migrate";
import { seedTestSession } from "../testHelpers/session";

const env: Env = {
  port: 3000,
  databasePath: ":memory:",
  masterKey: new Uint8Array(32).fill(9),
};

describe("routingRoutes", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    db.query("INSERT INTO users (username, password_hash) VALUES (?, ?)").run("alice", "hash");
    seedTestSession(db, { token: "session-token", userId: 1, expiresAt: Date.now() + 60_000 });
  });

  function authHeaders(contentType = false) {
    return {
      ...(contentType ? { "Content-Type": "application/json" } : {}),
      Cookie: `${SESSION_COOKIE}=session-token`,
    };
  }

  function seedVpnProfile() {
    const result = db
      .query(
        `INSERT INTO vpn_profiles (
          label,
          host,
          ssh_port,
          ssh_user,
          ssh_password_ciphertext,
          ssh_password_nonce
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run("Alpha", "alpha.example.com", 22, "root", new Uint8Array([1]), new Uint8Array([2]));
    return Number(result.lastInsertRowid);
  }

  function seedChain(name = "Primary chain") {
    const result = db.query("INSERT INTO chains (name) VALUES (?)").run(name);
    return Number(result.lastInsertRowid);
  }

  function seedHop(chainId: number, position: number, vpnProfileId: number) {
    const result = db
      .query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, ?, ?)")
      .run(chainId, position, vpnProfileId);
    return Number(result.lastInsertRowid);
  }

  function seedRoutingProfileForHop(
    chainHopId: number,
    defaultAction: "use_chain" | "direct" | "block" = "use_chain",
  ) {
    const result = db
      .query("INSERT INTO routing_profiles (name, chain_hop_id, default_action) VALUES (?, ?, ?)")
      .run(`hop ${chainHopId} routing`, chainHopId, defaultAction);
    return Number(result.lastInsertRowid);
  }

  function seedRule(
    routingProfileId: number,
    position: number,
    matchKind: "domain" | "cidr",
    matchValue: string,
    action: "direct" | "use_chain" | "block",
  ) {
    const result = db
      .query(
        "INSERT INTO rules (routing_profile_id, position, match_kind, match_value, action) VALUES (?, ?, ?, ?, ?)",
      )
      .run(routingProfileId, position, matchKind, matchValue, action);
    return Number(result.lastInsertRowid);
  }

  test("requires auth for routing routes", async () => {
    const app = createApp(db, env);

    const res = await app.request("/api/routing/by-hop/1");

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });
  });

  test("gets and patches routing profiles with ordered rules", async () => {
    const app = createApp(db, env);
    const vpnProfileId = seedVpnProfile();
    const chainId = seedChain();
    const hopId = seedHop(chainId, 0, vpnProfileId);
    const routingProfileId = seedRoutingProfileForHop(hopId);
    const firstRuleId = seedRule(routingProfileId, 0, "domain", ".example.com", "block");
    const secondRuleId = seedRule(routingProfileId, 1, "cidr", "10.0.0.0/8", "direct");

    const getRes = await app.request(`/api/routing/by-hop/${hopId}`, {
      headers: authHeaders(),
    });

    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({
      id: routingProfileId,
      name: `hop ${hopId} routing`,
      chainHopId: hopId,
      chainId,
      defaultAction: "use_chain",
      terminationMode: "exit_only",
      isTerminalHop: true,
      hopNetworkEnvironment: "auto",
      rules: [
        {
          id: firstRuleId,
          position: 0,
          matchKind: "domain",
          matchValue: ".example.com",
          action: "block",
        },
        {
          id: secondRuleId,
          position: 1,
          matchKind: "cidr",
          matchValue: "10.0.0.0/8",
          action: "direct",
        },
      ],
    });

    const patchRes = await app.request(`/api/routing/${routingProfileId}`, {
      method: "PATCH",
      headers: authHeaders(true),
      body: JSON.stringify({
        defaultAction: "direct",
        rules: [
          {
            matchKind: "domain",
            matchValue: " *.Example.COM ",
            action: "use_chain",
          },
          {
            matchKind: "cidr",
            matchValue: "192.168.0.0/16",
            action: "block",
          },
        ],
      }),
    });

    expect(patchRes.status).toBe(200);
    expect(await patchRes.json()).toEqual({
      id: routingProfileId,
      name: `hop ${hopId} routing`,
      chainHopId: hopId,
      chainId,
      defaultAction: "direct",
      terminationMode: "exit_only",
      isTerminalHop: true,
      hopNetworkEnvironment: "auto",
      rules: [
        {
          id: 3,
          position: 0,
          matchKind: "domain",
          matchValue: ".example.com",
          action: "use_chain",
        },
        {
          id: 4,
          position: 1,
          matchKind: "cidr",
          matchValue: "192.168.0.0/16",
          action: "block",
        },
      ],
    });

    expect(
      db
        .query<{ default_action: string }, [number]>(
          "SELECT default_action FROM routing_profiles WHERE id = ?",
        )
        .get(routingProfileId),
    ).toEqual({ default_action: "direct" });

    expect(
      db
        .query<
          { position: number; match_kind: string; match_value: string; action: string },
          [number]
        >(
          "SELECT position, match_kind, match_value, action FROM rules WHERE routing_profile_id = ? ORDER BY position ASC",
        )
        .all(routingProfileId),
    ).toEqual([
      {
        position: 0,
        match_kind: "domain",
        match_value: ".example.com",
        action: "use_chain",
      },
      {
        position: 1,
        match_kind: "cidr",
        match_value: "192.168.0.0/16",
        action: "block",
      },
    ]);
  });

  test("rejects invalid domain rules after normalization", async () => {
    const app = createApp(db, env);
    const vpnProfileId = seedVpnProfile();
    const chainId = seedChain();
    const hopId = seedHop(chainId, 0, vpnProfileId);
    const routingProfileId = seedRoutingProfileForHop(hopId);

    const res = await app.request(`/api/routing/${routingProfileId}`, {
      method: "PATCH",
      headers: authHeaders(true),
      body: JSON.stringify({
        defaultAction: "direct",
        rules: [
          {
            matchKind: "domain",
            matchValue: "example.com",
            action: "block",
          },
        ],
      }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "Domain rule must start with '.' after normalization (e.g. '.ru')",
    });
  });

  test("rejects invalid cidr rules", async () => {
    const app = createApp(db, env);
    const vpnProfileId = seedVpnProfile();
    const chainId = seedChain();
    const hopId = seedHop(chainId, 0, vpnProfileId);
    const routingProfileId = seedRoutingProfileForHop(hopId);

    const res = await app.request(`/api/routing/${routingProfileId}`, {
      method: "PATCH",
      headers: authHeaders(true),
      body: JSON.stringify({
        defaultAction: "direct",
        rules: [
          {
            matchKind: "cidr",
            matchValue: "not-a-cidr",
            action: "direct",
          },
        ],
      }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "CIDR must include a prefix length (e.g. 10.0.0.0/8 or 2001:db8::/32)",
    });
  });

  test("rejects use_chain defaultAction on terminal hop (two-hop chain)", async () => {
    const app = createApp(db, env);
    const vpnProfileId0 = seedVpnProfile();
    const vpnProfileId1 = seedVpnProfile();
    const chainId = seedChain();
    const hop0 = seedHop(chainId, 0, vpnProfileId0);
    const hop1 = seedHop(chainId, 1, vpnProfileId1);
    seedRoutingProfileForHop(hop0);
    const terminalRoutingProfileId = seedRoutingProfileForHop(hop1);

    const res = await app.request(`/api/routing/${terminalRoutingProfileId}`, {
      method: "PATCH",
      headers: authHeaders(true),
      body: JSON.stringify({
        defaultAction: "use_chain",
        rules: [
          {
            matchKind: "domain",
            matchValue: ".example.com",
            action: "direct",
          },
        ],
      }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "Terminal hop cannot use defaultAction use_chain; use direct or block.",
    });
  });

  test("allows block defaultAction on terminal hop with valid rules", async () => {
    const app = createApp(db, env);
    const vpnProfileId0 = seedVpnProfile();
    const vpnProfileId1 = seedVpnProfile();
    const chainId = seedChain();
    const hop0 = seedHop(chainId, 0, vpnProfileId0);
    const hop1 = seedHop(chainId, 1, vpnProfileId1);
    seedRoutingProfileForHop(hop0);
    const terminalRoutingProfileId = seedRoutingProfileForHop(hop1);

    const res = await app.request(`/api/routing/${terminalRoutingProfileId}`, {
      method: "PATCH",
      headers: authHeaders(true),
      body: JSON.stringify({
        defaultAction: "block",
        rules: [
          {
            matchKind: "domain",
            matchValue: ".example.com",
            action: "direct",
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { defaultAction: string };
    expect(body.defaultAction).toBe("block");
    expect(
      db
        .query<{ default_action: string }, [number]>(
          "SELECT default_action FROM routing_profiles WHERE id = ?",
        )
        .get(terminalRoutingProfileId),
    ).toEqual({ default_action: "block" });
  });

  test("allows use_chain defaultAction on non-terminal hop", async () => {
    const app = createApp(db, env);
    const vpnProfileId0 = seedVpnProfile();
    const vpnProfileId1 = seedVpnProfile();
    const chainId = seedChain();
    const hop0 = seedHop(chainId, 0, vpnProfileId0);
    const hop1 = seedHop(chainId, 1, vpnProfileId1);
    const firstHopRoutingProfileId = seedRoutingProfileForHop(hop0);
    seedRoutingProfileForHop(hop1);

    const res = await app.request(`/api/routing/${firstHopRoutingProfileId}`, {
      method: "PATCH",
      headers: authHeaders(true),
      body: JSON.stringify({
        defaultAction: "use_chain",
        rules: [
          {
            matchKind: "domain",
            matchValue: ".example.com",
            action: "direct",
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { defaultAction: string };
    expect(body.defaultAction).toBe("use_chain");
  });

  test("POST apply returns subscriptions_only without linked relay pair", async () => {
    const app = createApp(db, env);
    const vpnProfileId0 = seedVpnProfile();
    const vpnProfileId1 = seedVpnProfile();
    const chainId = seedChain();
    const hop0 = seedHop(chainId, 0, vpnProfileId0);
    const hop1 = seedHop(chainId, 1, vpnProfileId1);
    seedRoutingProfileForHop(hop0);
    const terminalRoutingProfileId = seedRoutingProfileForHop(hop1, "direct");

    const res = await app.request(`/api/routing/${terminalRoutingProfileId}/apply`, {
      method: "POST",
      headers: authHeaders(),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      appliedTo: "subscriptions_only",
      message:
        "Subscription rules are active immediately; no managed relay exit sidecars to reload.",
    });
  });

  test("POST apply accepts entry-hop routing profile", async () => {
    const app = createApp(db, env);
    const vpnProfileId0 = seedVpnProfile();
    const vpnProfileId1 = seedVpnProfile();
    const chainId = seedChain();
    const hop0 = seedHop(chainId, 0, vpnProfileId0);
    const hop1 = seedHop(chainId, 1, vpnProfileId1);
    const entryRoutingProfileId = seedRoutingProfileForHop(hop0);
    seedRoutingProfileForHop(hop1);

    const res = await app.request(`/api/routing/${entryRoutingProfileId}/apply`, {
      method: "POST",
      headers: authHeaders(),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, appliedTo: "subscriptions_only" });
  });

  test("PATCH terminationMode and hopNetworkEnvironment on entry hop", async () => {
    const app = createApp(db, env);
    const vpnProfileId0 = seedVpnProfile();
    const vpnProfileId1 = seedVpnProfile();
    const chainId = seedChain();
    const hop0 = seedHop(chainId, 0, vpnProfileId0);
    const hop1 = seedHop(chainId, 1, vpnProfileId1);
    const entryRoutingProfileId = seedRoutingProfileForHop(hop0);
    seedRoutingProfileForHop(hop1);
    db.query("UPDATE vpn_profiles SET network_environment = ? WHERE id = ?").run("censored", vpnProfileId0);

    const getRes = await app.request(`/api/routing/by-hop/${hop0}`, { headers: authHeaders() });
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      terminationMode: string;
      isTerminalHop: boolean;
      hopNetworkEnvironment: string;
    };
    expect(getBody.terminationMode).toBe("exit_only");
    expect(getBody.isTerminalHop).toBe(false);
    expect(getBody.hopNetworkEnvironment).toBe("censored");

    const patchRes = await app.request(`/api/routing/${entryRoutingProfileId}`, {
      method: "PATCH",
      headers: authHeaders(true),
      body: JSON.stringify({
        defaultAction: "use_chain",
        terminationMode: "early_terminate",
        rules: [],
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { terminationMode: string };
    expect(patched.terminationMode).toBe("early_terminate");
  });

  test("PATCH rejects early_terminate with defaultAction direct on entry hop", async () => {
    const app = createApp(db, env);
    const vpnProfileId0 = seedVpnProfile();
    const vpnProfileId1 = seedVpnProfile();
    const chainId = seedChain();
    const hop0 = seedHop(chainId, 0, vpnProfileId0);
    seedHop(chainId, 1, vpnProfileId1);
    const entryRoutingProfileId = seedRoutingProfileForHop(hop0);

    const res = await app.request(`/api/routing/${entryRoutingProfileId}`, {
      method: "PATCH",
      headers: authHeaders(true),
      body: JSON.stringify({
        defaultAction: "direct",
        terminationMode: "early_terminate",
        rules: [{ matchKind: "domain", matchValue: ".probe.test", action: "direct" }],
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("defaultAction direct");
  });

  test("PATCH rejects early_terminate on terminal hop", async () => {
    const app = createApp(db, env);
    const vpnProfileId0 = seedVpnProfile();
    const vpnProfileId1 = seedVpnProfile();
    const chainId = seedChain();
    const hop0 = seedHop(chainId, 0, vpnProfileId0);
    const hop1 = seedHop(chainId, 1, vpnProfileId1);
    seedRoutingProfileForHop(hop0);
    const terminalRoutingProfileId = seedRoutingProfileForHop(hop1);

    const res = await app.request(`/api/routing/${terminalRoutingProfileId}`, {
      method: "PATCH",
      headers: authHeaders(true),
      body: JSON.stringify({
        defaultAction: "direct",
        terminationMode: "early_terminate",
        rules: [],
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Terminal hop always terminates traffic on exit." });
  });

  test("GET apply-jobs returns tracked job state", async () => {
    resetRoutingApplyJobsForTests();
    const jobId = beginRoutingApplyJob(12);
    finishRoutingApplyJob(jobId, {
      ok: true,
      appliedTo: "subscriptions_and_exit_sidecars",
      reloadedUnits: [],
      skippedUnits: [],
    });
    const app = createApp(db, env);
    const res = await app.request(`/api/routing/apply-jobs/${jobId}`, { headers: authHeaders() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; restartedUnits?: string[] };
    expect(body.status).toBe("succeeded");
    expect(body.restartedUnits).toEqual([]);
  });

  test("GET apply-jobs returns 404 for unknown job", async () => {
    resetRoutingApplyJobsForTests();
    const app = createApp(db, env);
    const res = await app.request("/api/routing/apply-jobs/raj_unknown_job", {
      headers: authHeaders(),
    });
    expect(res.status).toBe(404);
  });

  test("POST apply returns 202 with jobId when exit sidecars are managed", async () => {
    const vpnProfileId0 = seedVpnProfile();
    const vpnProfileId1 = seedVpnProfile();
    const chainId = seedChain();
    const hop0 = seedHop(chainId, 0, vpnProfileId0);
    seedHop(chainId, 1, vpnProfileId1);
    const routingProfileId = seedRoutingProfileForHop(hop0);
    const relayConfig = withDefaultRelayConfig({
      name: "relay",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.20", tlsName: "exit.example.test" },
    });
    db.query(
      `INSERT INTO relay_pairs (
        name, entry_profile_id, exit_profile_id, config_json, apply_status, secrets_ciphertext, secrets_nonce
      ) VALUES (?, ?, ?, ?, 'applied', ?, ?)`,
    ).run(
      "relay",
      vpnProfileId0,
      vpnProfileId1,
      JSON.stringify(relayConfig),
      new Uint8Array([1]),
      new Uint8Array([2]),
    );

    const app = createApp(db, env);
    const res = await app.request(`/api/routing/${routingProfileId}/apply`, {
      method: "POST",
      headers: authHeaders(),
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { ok: boolean; jobId: string; status: string };
    expect(body.ok).toBe(true);
    expect(body.status).toBe("running");
    expect(body.jobId.length).toBeGreaterThan(4);
  });

  test("POST apply?sync=1 remains synchronous for subscriptions_only", async () => {
    const app = createApp(db, env);
    const vpnProfileId0 = seedVpnProfile();
    const vpnProfileId1 = seedVpnProfile();
    const chainId = seedChain();
    const hop0 = seedHop(chainId, 0, vpnProfileId0);
    const hop1 = seedHop(chainId, 1, vpnProfileId1);
    seedRoutingProfileForHop(hop0);
    const terminalRoutingProfileId = seedRoutingProfileForHop(hop1, "direct");

    const res = await app.request(`/api/routing/${terminalRoutingProfileId}/apply?sync=1`, {
      method: "POST",
      headers: authHeaders(),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, appliedTo: "subscriptions_only" });
  });
});
