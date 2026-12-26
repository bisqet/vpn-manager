import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import {
  bumpPanelEpoch,
  getPanelControlPlane,
  isPrimaryPanel,
  recordLastTransfer,
  setPanelRole,
  setStandbyTargetProfile,
} from "./controlPlaneDb";

describe("controlPlaneDb", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db);
  });

  test("auto-seeds singleton primary row", () => {
    const row = getPanelControlPlane(db);
    expect(row.id).toBe(1);
    expect(row.role).toBe("primary");
    expect(row.epoch).toBe(1);
    expect(row.instance_id.length).toBeGreaterThan(10);
    expect(isPrimaryPanel(db)).toBe(true);
  });

  test("setPanelRole switches to standby with fenced metadata", () => {
    setPanelRole(db, {
      role: "standby",
      standbySourceUrl: "https://panel.example.test/",
      lastFencedReason: "test fence",
    });
    const row = getPanelControlPlane(db);
    expect(row.role).toBe("standby");
    expect(row.standby_source_url).toBe("https://panel.example.test/");
    expect(row.last_fenced_reason).toBe("test fence");
    expect(row.last_fenced_at).not.toBeNull();
    expect(isPrimaryPanel(db)).toBe(false);
  });

  test("bumpPanelEpoch increments and clears standby fields", () => {
    setPanelRole(db, {
      role: "standby",
      standbySourceUrl: "https://old.example.test/",
      lastFencedReason: "split brain",
    });
    const bumped = bumpPanelEpoch(db, { instanceId: "new-instance-id" });
    expect(bumped.epoch).toBe(2);
    expect(bumped.role).toBe("primary");
    expect(bumped.instance_id).toBe("new-instance-id");
    expect(bumped.standby_source_url).toBeNull();
    expect(bumped.last_fenced_reason).toBeNull();
  });

  test("recordLastTransfer and standby target profile", () => {
    db.query(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('t', '198.51.100.2', 22, 'root', ?, ?)`,
    ).run(new Uint8Array(1), new Uint8Array(1));
    recordLastTransfer(db, {
      at: new Date(0).toISOString(),
      targetProfileId: 1,
      targetHost: "198.51.100.2",
      newPanelUrl: "https://198-51-100-2.sslip.io:2053/",
      previousEpoch: 1,
      newEpoch: 2,
      targetInstanceId: "abc",
    });
    setStandbyTargetProfile(db, 1);
    const row = getPanelControlPlane(db);
    expect(row.standby_target_profile_id).toBe(1);
    expect(row.last_transfer_json).toContain("newPanelUrl");
  });
});