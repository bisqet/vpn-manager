import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { getAppSettings, patchAppSettings } from "../db/appSettings";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { highestOwnerEpochOnReachableProfiles } from "./panelIdentity";
import type { EpochProbeNodeResult } from "./panelIdentity";

describe("highestOwnerEpochOnReachableProfiles", () => {
  test("does not emit probe callbacks after the global deadline", async () => {
    const db = new Database(":memory:");
    migrate(db);
    patchAppSettings(db, { vpnSshEnabled: true });
    const masterKey = new Uint8Array(32).fill(6);
    const enc = await encryptVpnPassword(masterKey, "pw");
    db.query(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('slow', '198.51.100.1', 22, 'root', ?, ?)`,
    ).run(enc.ciphertext, enc.nonce);
    expect(getAppSettings(db).vpnSshEnabled).toBe(true);

    const events: EpochProbeNodeResult[] = [];
    await highestOwnerEpochOnReachableProfiles({
      db,
      masterKey,
      sshExec: async () => {
        await new Promise((r) => setTimeout(r, 200));
        return { code: 0, stdout: '{"epoch":99}', stderr: "" };
      },
      overallDeadlineMs: 40,
      onNodeProbed: (_node, result) => {
        events.push(result);
      },
    });
    expect(events.some((e) => e.detail.includes("epoch probe deadline"))).toBe(true);
    expect(events.some((e) => e.epoch === 99)).toBe(false);
  });
});