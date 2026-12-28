import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { getPanelControlPlane, setPanelRole } from "./controlPlaneDb";
import {
  OWNER_JSON_PATH,
  PanelFencedError,
  checkAndStampNodeOwner,
} from "./ownerFence";
import type { SshExecFn } from "../vpn/sshExec";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";

describe("ownerFence", () => {
  let db: Database;
  const sshTarget: ProfileSshTarget = {
    host: "198.51.100.10",
    port: 22,
    user: "root",
    credential: { kind: "password", password: "test" },
    viaTunnel: false,
    direct: { host: "198.51.100.10", port: 22 },
  };

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db);
    db.query(`UPDATE app_settings SET vpn_ssh_enabled = 1 WHERE id = 1`).run();
  });

  function sshWithOwner(owner: { instanceId: string; epoch: number } | null): SshExecFn {
    return async ({ remoteScript }) => {
      if (remoteScript.includes("cat " + OWNER_JSON_PATH) || remoteScript.includes("cat /etc/vpn-manager/owner.json")) {
        if (!owner) return { code: 0, stdout: "{}", stderr: "" };
        return {
          code: 0,
          stdout: JSON.stringify({ ...owner, updatedAt: new Date(0).toISOString() }),
          stderr: "",
        };
      }
      if (remoteScript.includes("mv -f")) {
        return { code: 0, stdout: remoteScript, stderr: "" };
      }
      return { code: 0, stdout: "ok", stderr: "" };
    };
  }

  test("remote higher epoch fences local panel", async () => {
    const local = getPanelControlPlane(db);
    const sshExec = sshWithOwner({ instanceId: "remote-a", epoch: local.epoch + 2 });
    await expect(
      checkAndStampNodeOwner({ db, sshExec, sshConfig: sshTarget, allowStamp: false }),
    ).rejects.toBeInstanceOf(PanelFencedError);
    expect(getPanelControlPlane(db).role).toBe("standby");
  });

  test("same epoch different instanceId fences local panel", async () => {
    const local = getPanelControlPlane(db);
    const sshExec = sshWithOwner({ instanceId: "other-instance", epoch: local.epoch });
    await expect(
      checkAndStampNodeOwner({ db, sshExec, sshConfig: sshTarget, allowStamp: false }),
    ).rejects.toBeInstanceOf(PanelFencedError);
  });

  test("stamp succeeds when remote is absent or lower epoch", async () => {
    const sshExec = sshWithOwner(null);
    const stamped = await checkAndStampNodeOwner({
      db,
      sshExec,
      sshConfig: sshTarget,
      allowStamp: true,
    });
    expect(stamped?.instanceId).toBe(getPanelControlPlane(db).instance_id);
    setPanelRole(db, { role: "primary" });
  });

  test("remote stamp with same instance_id and epoch does not fence", async () => {
    const local = getPanelControlPlane(db);
    setPanelRole(db, { role: "primary" });
    const sshExec = sshWithOwner({ instanceId: local.instance_id, epoch: local.epoch });
    await expect(
      checkAndStampNodeOwner({ db, sshExec, sshConfig: sshTarget, allowStamp: false }),
    ).resolves.toBeDefined();
    expect(getPanelControlPlane(db).role).toBe("primary");
  });

  test("checkAndStampNodeOwner twice with allowStamp true keeps panel primary", async () => {
    const local = getPanelControlPlane(db);
    setPanelRole(db, { role: "primary" });
    const sshExec = sshWithOwner({ instanceId: local.instance_id, epoch: local.epoch });
    await checkAndStampNodeOwner({ db, sshExec, sshConfig: sshTarget, allowStamp: true });
    expect(getPanelControlPlane(db).role).toBe("primary");
    await checkAndStampNodeOwner({ db, sshExec, sshConfig: sshTarget, allowStamp: true });
    expect(getPanelControlPlane(db).role).toBe("primary");
  });
});