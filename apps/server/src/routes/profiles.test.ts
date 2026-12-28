import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { hashPassword } from "../auth/password";
import { createApp } from "../index";
import { migrate } from "../db/migrate";
import type { SshReachabilityCheckFn } from "../vpn/serverReachabilityProbe";

const masterKey = new Uint8Array(randomBytes(32));
const dbs: Database[] = [];

async function setupAuthedApp(options?: { serverStatusChecker?: SshReachabilityCheckFn }) {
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
        serverStatusChecker: options?.serverStatusChecker,
      },
    },
  );

  const loginRes = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "admin-pass-123" }),
  });
  expect(loginRes.status).toBe(200);
  const setCookie = loginRes.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0]!;
  return { db, app, cookie };
}

afterEach(() => {
  while (dbs.length > 0) {
    dbs.pop()!.close();
  }
});

describe("profiles routes", () => {
  test("creates, lists, updates, checks, and deletes a server without 3x-ui panel fields", async () => {
    const checker: SshReachabilityCheckFn = async ({ host }) =>
      host === "198.51.100.10"
        ? { reachable: true, latencyMs: 42 }
        : { reachable: false, error: "Connection timed out" };

    const { app, cookie } = await setupAuthedApp({ serverStatusChecker: checker });

    const createRes = await app.request("/api/profiles", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        label: "Entry RU",
        host: "198.51.100.10",
        sshPort: 22,
        sshUser: "root",
        sshPassword: "secret-password",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as Record<string, unknown>;
    expect(created.label).toBe("Entry RU");
    expect(created.host).toBe("198.51.100.10");
    expect(created.serverStatus).toBe("unknown");
    expect(created.serverLatencyMs).toBeNull();
    expect(created.serverStatusError).toBeNull();
    expect(created.serverStatusCheckedAt).toBeNull();
    expect(created).not.toHaveProperty("panelUrl");
    expect(created).not.toHaveProperty("panelReachability");
    expect(created).not.toHaveProperty("operationalStatus");

    const id = created.id as number;

    // Single server check
    const checkRes = await app.request(`/api/profiles/${id}/check`, {
      method: "POST",
      headers: { Cookie: cookie },
    });
    expect(checkRes.status).toBe(200);
    const checked = (await checkRes.json()) as {
      reachable: boolean;
      latencyMs?: number;
      checkedAt: string;
      profile: { serverStatus: string; serverLatencyMs: number | null; serverStatusError: string | null };
    };
    expect(checked.reachable).toBe(true);
    expect(checked.latencyMs).toBe(42);
    expect(checked.profile.serverStatus).toBe("online");
    expect(checked.profile.serverLatencyMs).toBe(42);
    expect(checked.profile.serverStatusError).toBeNull();

    // Update label only — keeps cached online status
    const patchLabelRes = await app.request(`/api/profiles/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ label: "Entry RU Renamed" }),
    });
    expect(patchLabelRes.status).toBe(200);
    const patchedLabel = (await patchLabelRes.json()) as { label: string; serverStatus: string };
    expect(patchedLabel.label).toBe("Entry RU Renamed");
    expect(patchedLabel.serverStatus).toBe("online");

    // Update host — resets server status to unknown
    const patchHostRes = await app.request(`/api/profiles/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ host: "198.51.100.99" }),
    });
    expect(patchHostRes.status).toBe(200);
    const patchedHost = (await patchHostRes.json()) as {
      host: string;
      serverStatus: string;
      serverLatencyMs: number | null;
    };
    expect(patchedHost.host).toBe("198.51.100.99");
    expect(patchedHost.serverStatus).toBe("unknown");
    expect(patchedHost.serverLatencyMs).toBeNull();

    // Check-all marks the updated unreachable host as unreachable
    const checkAllRes = await app.request("/api/profiles/check-all", {
      method: "POST",
      headers: { Cookie: cookie },
    });
    expect(checkAllRes.status).toBe(200);
    const checkAll = (await checkAllRes.json()) as {
      results: Array<{ profileId: number; reachable: boolean; error?: string }>;
      profiles: Array<{ id: number; serverStatus: string; serverStatusError: string | null }>;
    };
    expect(checkAll.results).toHaveLength(1);
    expect(checkAll.results[0]).toMatchObject({
      profileId: id,
      reachable: false,
      error: "Connection timed out",
    });
    expect(checkAll.profiles[0]?.serverStatus).toBe("unreachable");
    expect(checkAll.profiles[0]?.serverStatusError).toBe("Connection timed out");

    // Delete server
    const delRes = await app.request(`/api/profiles/${id}`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    expect(delRes.status).toBe(200);
  });

  test("removed 3x-ui endpoints return 404", async () => {
    const { app, cookie } = await setupAuthedApp();
    const createRes = await app.request("/api/profiles", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        label: "Exit DE",
        host: "198.51.100.50",
        sshPort: 22,
        sshUser: "root",
        sshPassword: "secret-password",
      }),
    });
    const { id } = (await createRes.json()) as { id: number };

    for (const [method, path] of [
      ["POST", `/api/profiles/${id}/setup`],
      ["POST", `/api/profiles/${id}/clear-server`],
      ["GET", `/api/profiles/${id}/panel-login`],
      ["POST", `/api/profiles/${id}/panel-reachability-check`],
      ["GET", `/api/profiles/${id}/setup-terminal`],
    ] as const) {
      const res = await app.request(path, { method, headers: { Cookie: cookie } });
      expect(res.status).toBe(404);
    }
  });

  test("delete returns 409 when used in a chain hop unless force=true", async () => {
    const { db, app, cookie } = await setupAuthedApp();
    const createRes = await app.request("/api/profiles", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        label: "Hop 1",
        host: "198.51.100.51",
        sshPort: 22,
        sshUser: "root",
        sshPassword: "secret-password",
      }),
    });
    const { id } = (await createRes.json()) as { id: number };

    const chain = db.query("INSERT INTO chains (name) VALUES ('c1')").run();
    db.query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 0, ?)").run(
      Number(chain.lastInsertRowid),
      id,
    );

    const conflictRes = await app.request(`/api/profiles/${id}`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    expect(conflictRes.status).toBe(409);

    const forceRes = await app.request(`/api/profiles/${id}?force=true`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    expect(forceRes.status).toBe(200);
  });

  test("SSH key create/update rules and DTO omits secrets", async () => {
    const TEST_ED25519_PRIVATE_KEY = `-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACADvDQpFkLoaKpdDOwPMPBc34eFkGHv+RvciBbVy6x5LwAAAJA0IPS0NCD0
tAAAAAtzc2gtZWQyNTUxOQAAACADvDQpFkLoaKpdDOwPMPBc34eFkGHv+RvciBbVy6x5Lw
AAAEDMrBF/N9y+2HZMNENAewXqelRfidA/oIg71Susc955zgO8NCkWQuhoql0M7A8w8Fzf
h4WQYe/5G9yIFtXLrHkvAAAADXVidW50dUBjdXJzb3I=
-----END OPENSSH PRIVATE KEY-----
`;

    const { app, cookie } = await setupAuthedApp();

    const bothRes = await app.request("/api/profiles", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        label: "Both",
        host: "198.51.100.60",
        sshPort: 22,
        sshUser: "root",
        sshPassword: "pw",
        sshPrivateKey: TEST_ED25519_PRIVATE_KEY,
      }),
    });
    expect(bothRes.status).toBe(400);

    const createKeyRes = await app.request("/api/profiles", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        label: "Key host",
        host: "198.51.100.61",
        sshPort: 22,
        sshUser: "root",
        sshPrivateKey: TEST_ED25519_PRIVATE_KEY,
      }),
    });
    expect(createKeyRes.status).toBe(201);
    const created = (await createKeyRes.json()) as Record<string, unknown>;
    expect(created.sshAuthMethod).toBe("key");
    expect(created).not.toHaveProperty("sshPassword");
    expect(created).not.toHaveProperty("sshPrivateKey");

    const id = created.id as number;

    const keepRes = await app.request(`/api/profiles/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ label: "Key host renamed" }),
    });
    expect(keepRes.status).toBe(200);

    const pwCreateRes = await app.request("/api/profiles", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        label: "Pw host",
        host: "198.51.100.62",
        sshPort: 22,
        sshUser: "root",
        sshPassword: "secret-password",
      }),
    });
    const pwProfile = (await pwCreateRes.json()) as { id: number };
    const switchKeyRes = await app.request(`/api/profiles/${pwProfile.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ sshPrivateKey: TEST_ED25519_PRIVATE_KEY }),
    });
    expect(switchKeyRes.status).toBe(200);
    const switched = (await switchKeyRes.json()) as { sshAuthMethod: string };
    expect(switched.sshAuthMethod).toBe("key");
  });
});
