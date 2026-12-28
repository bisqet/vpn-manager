import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SESSION_COOKIE } from "../auth/cookie";
import { migrate } from "../db/migrate";
import { createApp } from "../index";
import { allocatePortsForPair } from "../relay/portAllocator";
import { withDefaultRelayConfig } from "../relay/defaults";
import { usesXrayTieredBackbone } from "../relay/xrayTieredBackbone/transport";
import { seedTestSession } from "../testHelpers/session";

const masterKey = crypto.getRandomValues(new Uint8Array(32));

function authedHeaders() {
  return { Cookie: `${SESSION_COOKIE}=session-token` };
}

describe("POST /api/relay-pairs/:id/rotate-ports", () => {
  test("rejects legacy pairs without allocatedPorts", async () => {
    const db = new Database(":memory:");
    migrate(db);
    db.query(`INSERT INTO users (username, password_hash) VALUES ('admin', 'hash')`).run();
    seedTestSession(db, { token: "session-token", userId: 1, expiresAt: Date.now() + 3_600_000 });
    db.run(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (1, 'e', '127.0.0.1', 22, 'root', X'', X''), (2, 'x', '127.0.0.2', 22, 'root', X'', X'')`,
    );
    const config = withDefaultRelayConfig({
      name: "legacy",
      entryAddresses: { ipv4: "198.51.100.1" },
      exitAddresses: { ipv4: "198.51.100.2" },
    });
    db.run(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES (1, 'legacy', 1, 2, ?, X'', X'')`,
      [JSON.stringify(config)],
    );
    const app = createApp(db, { masterKey, staticDir: null });
    const res = await app.request("/api/relay-pairs/1/rotate-ports", {
      method: "POST",
      headers: authedHeaders(),
    });
    expect(res.status).toBe(400);
  });

  test("rotates public ports for isolated pair and persists allocatedPorts", async () => {
    const db = new Database(":memory:");
    migrate(db);
    db.query(`INSERT INTO users (username, password_hash) VALUES ('admin', 'hash')`).run();
    seedTestSession(db, { token: "session-token", userId: 1, expiresAt: Date.now() + 3_600_000 });
    db.run(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (1, 'e', '127.0.0.1', 22, 'root', X'', X''), (2, 'x', '127.0.0.2', 22, 'root', X'', X'')`,
    );
    db.run(`INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json) VALUES (5, 'iso', 1, 2, '{}')`);
    const allocated = allocatePortsForPair(db, { pairId: 5, entryProfileId: 1, exitProfileId: 2, shareBackbone: false });
    const base = withDefaultRelayConfig({
      name: "iso",
      entryAddresses: { ipv4: "198.51.100.1" },
      exitAddresses: { ipv4: "198.51.100.2" },
      allocatedPorts: allocated,
    });
    expect(usesXrayTieredBackbone(base)).toBe(true);
    db.run(`UPDATE relay_pairs SET config_json = ? WHERE id = 5`, [JSON.stringify(base)]);
    const hy2Before = allocated.entry.hy2!.port;

    const app = createApp(db, { masterKey, staticDir: null });
    const res = await app.request("/api/relay-pairs/5/rotate-ports", {
      method: "POST",
      headers: authedHeaders(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { allocatedPorts: typeof allocated };
    expect(body.allocatedPorts.entry.hy2?.port).not.toBe(hy2Before);
    const row = db.query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = 5").get(5)!;
    const persisted = JSON.parse(row.config_json) as { allocatedPorts: typeof allocated };
    expect(persisted.allocatedPorts.entry.hy2?.port).toBe(body.allocatedPorts.entry.hy2?.port);
  });
});