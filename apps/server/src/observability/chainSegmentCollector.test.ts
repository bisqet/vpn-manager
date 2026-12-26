import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { syncChainSegmentTunnelProbes } from "./chainSegmentCollector";

function seedProfile(
  db: Database,
  label: string,
  host: string,
  panelHostname: string,
): number {
  const res = db
    .query(
      `INSERT INTO vpn_profiles (label, host, panel_hostname, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (?, ?, ?, 22, 'root', ?, ?)`,
    )
    .run(label, host, panelHostname, new Uint8Array([1]), new Uint8Array([2]));
  return Number(res.lastInsertRowid);
}

describe("syncChainSegmentTunnelProbes", () => {
  test("dials raw profile host instead of panel_hostname sslip.io", async () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);

    const entryId = seedProfile(db, "entry", "198.51.100.1", "");
    const exitId = seedProfile(db, "exit", "203.0.113.50", "203-0-113-50.sslip.io");

    const chainInsert = db.query(`INSERT INTO chains (name) VALUES ('test-chain')`).run();
    const chainId = Number(chainInsert.lastInsertRowid);

    db.query(`INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 0, ?)`).run(
      chainId,
      entryId,
    );
    db.query(`INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 1, ?)`).run(
      chainId,
      exitId,
    );

    const dialed: Array<{ host: string; port: number }> = [];
    const result = await syncChainSegmentTunnelProbes(db, {
      async tcpConnect(host, port) {
        dialed.push({ host, port });
        return { ok: true, latencyMs: 12 };
      },
    });

    expect(result.probed).toBe(1);
    expect(dialed).toEqual([{ host: "203.0.113.50", port: 443 }]);
  });
});