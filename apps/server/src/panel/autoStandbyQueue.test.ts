import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { putTestAppSettings } from "../db/appSettings";
import { upsertStandbyMirror } from "./controlPlaneDb";
import {
  enqueueAutoStandbyProvision,
  getAutoStandbyQueueStatus,
  resetAutoStandbyQueueForTests,
} from "./autoStandbyQueue";
import { defaultPanelTransferDeps } from "./panelTransfer";

describe("autoStandbyQueue", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db);
    resetAutoStandbyQueueForTests();
    putTestAppSettings(db, {
      acmeEmail: "",
      vpnSshEnabled: true,
      sshKnownHostsFile: null,
      autoStandbyOnNewServer: true,
    });
    db.run(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('a', '198.51.100.2', 22, 'root', ?, ?)`,
      [new Uint8Array(1), new Uint8Array(1)],
    );
  });

  test("skips when auto standby disabled", async () => {
    putTestAppSettings(db, {
      acmeEmail: "",
      vpnSshEnabled: true,
      sshKnownHostsFile: null,
      autoStandbyOnNewServer: false,
    });
    const deps = defaultPanelTransferDeps({
      masterKey: new Uint8Array(32),
      sshExec: async () => ({ code: 1, stdout: "", stderr: "" }),
      localExec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      databasePath: ":memory:",
    });
    enqueueAutoStandbyProvision(db, deps, 1);
    await new Promise((r) => setTimeout(r, 50));
    const status = getAutoStandbyQueueStatus();
    expect(status.recentResults[0]?.status).toBe("skipped");
  });

  test("skips profile already configured as standby mirror", async () => {
    upsertStandbyMirror(db, {
      targetProfileId: 1,
      panelUrl: "https://198-51-100-2.sslip.io:2053/",
      panelHost: "198-51-100-2.sslip.io",
      panelPort: 2053,
    });
    const deps = defaultPanelTransferDeps({
      masterKey: new Uint8Array(32),
      sshExec: async () => ({ code: 1, stdout: "", stderr: "" }),
      localExec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      databasePath: ":memory:",
    });
    enqueueAutoStandbyProvision(db, deps, 1);
    await new Promise((r) => setTimeout(r, 50));
    expect(getAutoStandbyQueueStatus().recentResults[0]?.status).toBe("skipped");
  });
});