import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { migrate } from "../db/migrate";
import { prepareDatabaseForRuntime } from "../db/client";
import { setPanelRole } from "./controlPlaneDb";
import {
  defaultPanelTransferDeps,
  promoteStandbyPanel,
  type TransferStepLog,
} from "./panelTransfer";
import type { SshExecFn } from "../vpn/sshExec";

const masterKey = new Uint8Array(32).fill(4);

describe("promoteStandbyPanel", () => {
  test("records non-empty promote steps including promote_finished", async () => {
    const capturedSteps: TransferStepLog[] = [];
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    prepareDatabaseForRuntime(db, masterKey);
    setPanelRole(db, { role: "standby", standbySourceUrl: "https://198.51.100.2:2053/panel/" });
    db.query(`UPDATE app_settings SET vpn_ssh_enabled = 0 WHERE id = 1`).run();

    const configDir = join("/tmp", `promote-run-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(configDir, { recursive: true });
    const identityPath = join(configDir, "panel-identity.json");
    await writeFile(
      identityPath,
      JSON.stringify({
        panelUrl: "https://198-51-100-1.sslip.io:2053/e2epanel/",
        profileId: null,
      }),
      "utf8",
    );

    const sshExec: SshExecFn = async () => ({ code: 0, stdout: "{}", stderr: "" });
    const deps = defaultPanelTransferDeps({
      sshExec,
      databasePath: ":memory:",
      masterKey,
      panelIdentityPath: identityPath,
      onStepRecorded: (s) => capturedSteps.push(s),
    });

    const result = await promoteStandbyPanel(db, deps, { jobId: "ptj_test" });
    expect(result.steps.length).toBeGreaterThan(3);
    expect(result.steps.some((s) => s.step === "promote_finished" && s.status === "ok")).toBe(true);
    expect(capturedSteps.length).toBeGreaterThan(0);
  });
});