import type { Database } from "bun:sqlite";
import { getAppSettings } from "../db/appSettings";
import { isPrimaryPanel } from "./controlPlaneDb";
import { checkAndStampNodeOwner } from "./ownerFence";
import { resolveProfileSshConnection } from "./profileSshConn";
import type { SshExecFn } from "../vpn/sshExec";

let timer: ReturnType<typeof setInterval> | null = null;

export function startPanelFenceScheduler(db: Database, sshExec: SshExecFn, masterKey: Uint8Array): void {
  stopPanelFenceScheduler();
  const tick = async () => {
    if (!isPrimaryPanel(db)) return;
    const settings = getAppSettings(db);
    if (!settings.vpnSshEnabled) return;
    const rows = db.query<{ id: number }, []>(`SELECT id FROM vpn_profiles ORDER BY id`).all();
    for (const row of rows) {
      try {
        const ssh = await resolveProfileSshConnection(db, masterKey, row.id);
        await checkAndStampNodeOwner({
          db,
          sshExec,
          sshConfig: ssh,
          allowStamp: false,
        });
      } catch {
        /* unreachable nodes skipped */
      }
    }
  };
  timer = setInterval(() => {
    void tick().catch((e) => console.error("panel fence scheduler failed", e));
  }, 5 * 60_000);
}

export function stopPanelFenceScheduler(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}