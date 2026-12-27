import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { updateEnabledMgmtTunnelPanelHosts } from "./mgmtTunnelDb";

describe("updateEnabledMgmtTunnelPanelHosts", () => {
  test("updates enabled tunnel rows before bridge render", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE vpn_profile_mgmt_tunnels (
        id INTEGER PRIMARY KEY,
        profile_id INTEGER NOT NULL,
        mode TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        panel_host TEXT,
        updated_at TEXT
      );
    `);
    db.query(
      `INSERT INTO vpn_profile_mgmt_tunnels (profile_id, mode, enabled, panel_host) VALUES (1, 'cdn-ws', 1, 'old.example.test')`,
    ).run();
    db.query(
      `INSERT INTO vpn_profile_mgmt_tunnels (profile_id, mode, enabled, panel_host) VALUES (2, 'none', 1, 'stay.example.test')`,
    ).run();

    updateEnabledMgmtTunnelPanelHosts(db, "new-primary.example.test");

    const row = db
      .query<{ panel_host: string | null }, [number]>(
        `SELECT panel_host FROM vpn_profile_mgmt_tunnels WHERE profile_id = 1`,
      )
      .get(1);
    expect(row?.panel_host).toBe("new-primary.example.test");
    const skipped = db
      .query<{ panel_host: string | null }, [number]>(
        `SELECT panel_host FROM vpn_profile_mgmt_tunnels WHERE profile_id = 2`,
      )
      .get(2);
    expect(skipped?.panel_host).toBe("stay.example.test");
  });
});