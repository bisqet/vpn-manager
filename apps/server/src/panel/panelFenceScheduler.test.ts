import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { setPanelRole } from "./controlPlaneDb";
import {
  panelFenceSchedulerTick,
  panelFenceSchedulerTickInFlight,
  startPanelFenceScheduler,
  stopPanelFenceScheduler,
  tryPanelFenceSchedulerRun,
  setPanelFenceSchedulerTickInFlightForTests,
} from "./panelFenceScheduler";
import { beginPanelTransferJob, finishPanelTransferJob } from "./panelTransferJobs";
import type { SshExecFn } from "../vpn/sshExec";

const masterKey = new Uint8Array(32).fill(5);

describe("panelFenceScheduler", () => {
  let db: Database;
  const sshExec: SshExecFn = async () => ({ code: 255, stdout: "", stderr: "down" });

  beforeEach(async () => {
    stopPanelFenceScheduler();
    db = new Database(":memory:");
    migrate(db);
    db.query(`UPDATE app_settings SET vpn_ssh_enabled = 1 WHERE id = 1`).run();
    const enc = await encryptVpnPassword(masterKey, "pw");
    db.query(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('n', '10.0.0.1', 22, 'root', ?, ?)`,
    ).run(enc.ciphertext, enc.nonce);
  });

  afterEach(() => {
    stopPanelFenceScheduler();
  });

  test("tick stops scheduler when panel is no longer primary", async () => {
    startPanelFenceScheduler(db, sshExec, masterKey);
    setPanelRole(db, { role: "standby", lastFencedReason: "test" });
    await panelFenceSchedulerTick(db, sshExec, masterKey);
    startPanelFenceScheduler(db, sshExec, masterKey);
    stopPanelFenceScheduler();
    expect(panelFenceSchedulerTickInFlight()).toBe(false);
  });

  test("tryPanelFenceSchedulerRun skips while panel transfer job is busy", async () => {
    const jobId = beginPanelTransferJob("promote");
    const ran = await tryPanelFenceSchedulerRun(db, sshExec, masterKey);
    expect(ran).toBe(false);
    finishPanelTransferJob(jobId, {}, true);
    const ranAfter = await tryPanelFenceSchedulerRun(db, sshExec, masterKey);
    expect(ranAfter).toBe(true);
  });

  test("tryPanelFenceSchedulerRun skips while previous tick is in flight", async () => {
    setPanelFenceSchedulerTickInFlightForTests(true);
    const skipped = await tryPanelFenceSchedulerRun(db, sshExec, masterKey);
    expect(skipped).toBe(false);
    setPanelFenceSchedulerTickInFlightForTests(false);
    const ran = await tryPanelFenceSchedulerRun(db, sshExec, masterKey);
    expect(ran).toBe(true);
  });
});