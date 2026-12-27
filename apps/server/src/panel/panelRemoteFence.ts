import type { Database } from "bun:sqlite";
import { checkAndStampNodeOwner, PanelFencedError } from "./ownerFence";
import { isPrimaryPanel } from "./controlPlaneDb";
import { resolveProfileSshConnection } from "./profileSshConn";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";

export async function assertCanMutateRemoteNode(opts: {
  db: Database;
  sshExec: SshExecFn;
  ssh: ProfileSshTarget;
}): Promise<void> {
  if (!isPrimaryPanel(opts.db)) {
    throw new PanelFencedError({
      localEpoch: 0,
      remoteEpoch: 0,
      remoteInstanceId: "local",
      message: "Panel is not primary",
    });
  }
  try {
    await checkAndStampNodeOwner({
      db: opts.db,
      sshExec: opts.sshExec,
      sshConfig: opts.ssh,
      allowStamp: false,
    });
  } catch (e) {
    if (e instanceof PanelFencedError) throw e;
    return;
  }
}

export async function assertCanMutateProfile(
  db: Database,
  masterKey: Uint8Array,
  sshExec: SshExecFn,
  profileId: number,
): Promise<void> {
  try {
    const ssh = await resolveProfileSshConnection(db, masterKey, profileId);
    await assertCanMutateRemoteNode({ db, sshExec, ssh });
  } catch (e) {
    if (e instanceof PanelFencedError) throw e;
  }
}