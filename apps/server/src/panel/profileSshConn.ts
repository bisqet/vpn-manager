import type { Database } from "bun:sqlite";
import { decryptSshCredential } from "../vpn/sshCredential";
import {
  buildProfileSshTarget,
  resolveProfileSshEndpoint,
  type ProfileSshTarget,
} from "../vpn/mgmtTunnelTransport";
import type { LocalPortProbeFn } from "../vpn/mgmtTunnelTransport";

export type ProfileRow = {
  id: number;
  label: string;
  host: string;
  ssh_port: number;
  ssh_user: string;
  ssh_password_ciphertext: Uint8Array;
  ssh_password_nonce: Uint8Array;
};

export function getVpnProfileRow(db: Database, profileId: number): ProfileRow | null {
  return db
    .query<ProfileRow, [number]>(
      `SELECT id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce
       FROM vpn_profiles WHERE id = ?`,
    )
    .get(profileId);
}

export async function resolveProfileSshConnection(
  db: Database,
  masterKey: Uint8Array,
  profileId: number,
  opts?: { probeLocalPort?: LocalPortProbeFn },
): Promise<ProfileSshTarget> {
  const p = getVpnProfileRow(db, profileId);
  if (!p) {
    throw new Error("Profile not found");
  }
  const credential = await decryptSshCredential(
    masterKey,
    p.ssh_password_ciphertext,
    p.ssh_password_nonce,
  );
  const endpoint = await resolveProfileSshEndpoint(
    db,
    profileId,
    { host: p.host, port: p.ssh_port },
    opts,
  );
  return buildProfileSshTarget(endpoint, {
    host: p.host,
    port: p.ssh_port,
    user: p.ssh_user,
    credential,
  });
}