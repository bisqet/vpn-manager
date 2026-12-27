import type { Database } from "bun:sqlite";
import { getAppSettings } from "../db/appSettings";
import { isPrimaryPanel } from "./controlPlaneDb";
import { assertCanMutateProfile } from "./panelRemoteFence";
import { panelTransferJobBusy } from "./panelTransferJobs";
import type { SshExecFn } from "../vpn/sshExec";

let timer: ReturnType<typeof setInterval> | null = null;
let tickInFlight = false;

export async function panelFenceSchedulerTick(
  db: Database,
  sshExec: SshExecFn,
  masterKey: Uint8Array,
): Promise<void> {
  if (!isPrimaryPanel(db)) {
    stopPanelFenceScheduler();
    return;
  }
  if (panelTransferJobBusy()) return;
  const settings = getAppSettings(db);
  if (!settings.vpnSshEnabled) return;
  const rows = db.query<{ id: number }, []>(`SELECT id FROM vpn_profiles ORDER BY id`).all();
  for (const row of rows) {
    try {
      await assertCanMutateProfile(db, masterKey, sshExec, row.id);
    } catch {
      /* fencing errors propagate from assertCanMutateProfile only as PanelFencedError */
    }
  }
}

/** Run one scheduler tick if not skipped. Returns false when skipped (busy or in-flight). */
export async function tryPanelFenceSchedulerRun(
  db: Database,
  sshExec: SshExecFn,
  masterKey: Uint8Array,
): Promise<boolean> {
  if (!isPrimaryPanel(db)) {
    stopPanelFenceScheduler();
    return false;
  }
  if (panelTransferJobBusy()) return false;
  if (tickInFlight) return false;
  tickInFlight = true;
  try {
    await panelFenceSchedulerTick(db, sshExec, masterKey);
    return true;
  } catch (e) {
    console.error("panel fence scheduler failed", e);
    return true;
  } finally {
    tickInFlight = false;
  }
}

export function startPanelFenceScheduler(db: Database, sshExec: SshExecFn, masterKey: Uint8Array): void {
  stopPanelFenceScheduler();
  timer = setInterval(() => {
    void tryPanelFenceSchedulerRun(db, sshExec, masterKey);
  }, 5 * 60_000);
}

export function stopPanelFenceScheduler(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  tickInFlight = false;
}

export function panelFenceSchedulerTickInFlight(): boolean {
  return tickInFlight;
}

/** Test-only: simulate an in-flight tick without running SSH. */
export function setPanelFenceSchedulerTickInFlightForTests(value: boolean): void {
  tickInFlight = value;
}