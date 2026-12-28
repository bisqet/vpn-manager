import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import {
  bumpPanelEpoch,
  getPanelControlPlane,
  isPrimaryPanel,
  dismissLastPromote,
  recordLastPromote,
  recordLastTransfer,
  resolveLastPromoteForStatus,
  setPanelRole,
  setStandbyTargetProfile,
  setStandbyMirrorConfig,
  listStandbyMirrors,
  removeStandbyMirror,
  syncLegacyStandbyMirrorColumns,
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

  test("resolveLastPromoteForStatus hides stale success on standby", () => {
    const row = getPanelControlPlane(db);
    recordLastPromote(db, {
      at: new Date().toISOString(),
      jobId: "job-ok",
      durationMs: 1,
      steps: [],
      panelInstanceId: row.instance_id,
      panelEpoch: row.epoch,
      status: "ok",
      result: {},
    });
    setPanelRole(db, { role: "standby", standbySourceUrl: "https://p.example/" });
    expect(resolveLastPromoteForStatus(db)).toBeNull();
  });

  test("resolveLastPromoteForStatus shows failed promote on standby", () => {
    const row = getPanelControlPlane(db);
    setPanelRole(db, { role: "standby", standbySourceUrl: "https://p.example/" });
    recordLastPromote(db, {
      at: new Date().toISOString(),
      jobId: "job-fail",
      durationMs: 1,
      steps: [],
      panelInstanceId: row.instance_id,
      panelEpoch: getPanelControlPlane(db).epoch,
      status: "fail",
      result: { error: "boom" },
    });
    const visible = resolveLastPromoteForStatus(db);
    expect(visible?.jobId).toBe("job-fail");
    expect(visible?.status).toBe("fail");
  });

  test("resolveLastPromoteForStatus shows success only for matching primary epoch", () => {
    const before = getPanelControlPlane(db);
    const bumped = bumpPanelEpoch(db, { instanceId: "new-inst" });
    recordLastPromote(db, {
      at: new Date().toISOString(),
      jobId: "job-primary",
      durationMs: 1,
      steps: [],
      panelInstanceId: bumped.instance_id,
      panelEpoch: bumped.epoch,
      status: "ok",
      result: { warnings: [] },
    });
    expect(resolveLastPromoteForStatus(db)?.jobId).toBe("job-primary");
    bumpPanelEpoch(db, { instanceId: "new-inst" });
    expect(resolveLastPromoteForStatus(db)).toBeNull();
    void before;
  });

  test("dismissLastPromote clears only matching job id", () => {
    recordLastPromote(db, {
      at: new Date().toISOString(),
      jobId: "job-x",
      durationMs: 1,
      steps: [],
      panelInstanceId: getPanelControlPlane(db).instance_id,
      panelEpoch: 1,
      status: "fail",
      result: { error: "x" },
    });
    expect(dismissLastPromote(db, "job-y")).toBe(false);
    expect(dismissLastPromote(db, "job-x")).toBe(true);
    expect(getPanelControlPlane(db).last_promote_json).toBeNull();
  });

  test("panel_standby_mirrors dual-syncs legacy standby columns", () => {
    db.query(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('t', '198.51.100.2', 22, 'root', ?, ?)`,
    ).run(new Uint8Array(1), new Uint8Array(1));
    db.query(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('t2', '198.51.100.3', 22, 'root', ?, ?)`,
    ).run(new Uint8Array(1), new Uint8Array(1));
    setStandbyMirrorConfig(db, {
      targetProfileId: 1,
      panelUrl: "https://a.example.test:2053/",
      panelHost: "a.example.test",
      panelPort: 2053,
    });
    setStandbyMirrorConfig(db, {
      targetProfileId: 2,
      panelUrl: "https://b.example.test:2053/",
      panelHost: "b.example.test",
      panelPort: 2053,
    });
    expect(listStandbyMirrors(db)).toHaveLength(2);
    const row = getPanelControlPlane(db);
    expect(row.standby_target_profile_id).toBe(1);
    expect(row.standby_panel_url).toBe("https://a.example.test:2053/");
    removeStandbyMirror(db, 1);
    syncLegacyStandbyMirrorColumns(db);
    const after = getPanelControlPlane(db);
    expect(after.standby_target_profile_id).toBe(2);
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