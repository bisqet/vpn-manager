import type { Database } from "bun:sqlite";
import { getAppSettings } from "../db/appSettings";
import { isPrimaryPanel, getStandbyMirror } from "./controlPlaneDb";
import { panelTransferJobBusy } from "./panelTransferJobs";
import { configureStandbyMirror, type StandbySyncDeps } from "./standbySync";
import { tryResolveLocalPanelIdentity } from "./panelIdentity";
import { panelIdentityPathFromDeps } from "./panelIdentity";

export type AutoStandbyQueueStatus = {
  activeProfileId: number | null;
  pendingProfileIds: number[];
  recentResults: Array<{
    profileId: number;
    status: "ok" | "skipped" | "error";
    detail?: string;
    at: string;
  }>;
};

const MAX_RECENT = 20;
const BUSY_BACKOFF_MS = 5_000;
const MAX_BUSY_WAITS = 24;

let activeProfileId: number | null = null;
const pending: number[] = [];
const recentResults: AutoStandbyQueueStatus["recentResults"] = [];
let workerRunning = false;

function pushRecent(entry: AutoStandbyQueueStatus["recentResults"][number]) {
  recentResults.unshift(entry);
  while (recentResults.length > MAX_RECENT) {
    recentResults.pop();
  }
}

export function getAutoStandbyQueueStatus(): AutoStandbyQueueStatus {
  return {
    activeProfileId,
    pendingProfileIds: [...pending],
    recentResults: [...recentResults],
  };
}

export function resetAutoStandbyQueueForTests(): void {
  activeProfileId = null;
  pending.length = 0;
  recentResults.length = 0;
  workerRunning = false;
}

function schedulePump(): void {
  if (workerRunning) return;
  workerRunning = true;
  void pump().finally(() => {
    workerRunning = false;
    if (pending.length > 0) schedulePump();
  });
}

async function pump(): Promise<void> {
  while (pending.length > 0) {
    let busyWaits = 0;
    while (panelTransferJobBusy()) {
      busyWaits += 1;
      if (busyWaits > MAX_BUSY_WAITS) {
        const profileId = pending.shift()!;
        pushRecent({
          profileId,
          status: "error",
          detail: "panel transfer job busy for too long",
          at: new Date().toISOString(),
        });
        break;
      }
      await new Promise((r) => setTimeout(r, BUSY_BACKOFF_MS));
    }
    if (busyWaits > MAX_BUSY_WAITS) continue;

    const profileId = pending.shift()!;
    activeProfileId = profileId;
    try {
      await processOne(activeContext.db, activeContext.deps, profileId);
    } finally {
      activeProfileId = null;
    }
  }
}

const activeContext: { db: Database; deps: StandbySyncDeps } = {
  db: null as unknown as Database,
  deps: null as unknown as StandbySyncDeps,
};

async function processOne(db: Database, deps: StandbySyncDeps, profileId: number): Promise<void> {
  const at = new Date().toISOString();
  if (!isPrimaryPanel(db)) {
    pushRecent({ profileId, status: "skipped", detail: "not primary panel", at });
    return;
  }
  if (!getAppSettings(db).autoStandbyOnNewServer) {
    pushRecent({ profileId, status: "skipped", detail: "auto standby disabled", at });
    return;
  }
  const exists = db
    .query<{ id: number }, [number]>(`SELECT id FROM vpn_profiles WHERE id = ?`)
    .get(profileId);
  if (!exists) {
    pushRecent({ profileId, status: "skipped", detail: "profile deleted", at });
    return;
  }
  if (getStandbyMirror(db, profileId)) {
    pushRecent({ profileId, status: "skipped", detail: "already a standby mirror", at });
    return;
  }
  const identityPath = panelIdentityPathFromDeps(deps);
  const localIdentity = await tryResolveLocalPanelIdentity(db, {
    masterKey: deps.masterKey,
    sshExec: deps.sshExec,
    localExec: (args) => deps.localExec({ ...args, cmd: args.cmd }),
    panelIdentityPath: identityPath,
  });
  if (localIdentity?.profileId === profileId) {
    pushRecent({ profileId, status: "skipped", detail: "cannot mirror local primary profile", at });
    return;
  }

  const result = await configureStandbyMirror(db, deps, {
    targetProfileId: profileId,
    conflictStrategy: "abort",
    bootstrapMissingDeps: true,
    autoProvisioned: true,
  });
  if (result.ok) {
    pushRecent({ profileId, status: "ok", at });
    return;
  }
  const detail = result.detail ?? result.code;
  const status =
    result.code === "EXISTING_PANEL_DETECTED" || result.code === "PREFLIGHT_FAILED"
      ? "skipped"
      : "error";
  pushRecent({ profileId, status, detail, at });
}

export function enqueueAutoStandbyProvision(
  db: Database,
  deps: StandbySyncDeps,
  profileId: number,
): void {
  activeContext.db = db;
  activeContext.deps = deps;
  if (pending.includes(profileId) || activeProfileId === profileId) {
    return;
  }
  pending.push(profileId);
  schedulePump();
}