import { apiFetch } from "./client";

export const panelTransferStatusQueryKey = ["panel-transfer", "status"] as const;

export type StandbyMirrorStatus = {
  targetProfileId: number;
  panelUrl: string;
  panelHost: string;
  panelPort: number;
  syncIntervalMin: number;
  lastSyncAt: string | null;
  lastSyncStatus: "ok" | "error" | null;
  lastSyncError: string | null;
};

export type PanelTransferActiveJob = {
  id: string;
  kind: PanelTransferJob["kind"];
};

export type PanelTransferStatus = {
  instanceId: string;
  role: "primary" | "standby";
  epoch: number;
  standbySourceUrl: string | null;
  lastFencedAt: string | null;
  lastFencedReason: string | null;
  lastTransfer: {
    at: string;
    targetProfileId: number;
    targetHost: string;
    newPanelUrl: string;
    previousEpoch: number;
    newEpoch: number;
    targetInstanceId: string;
  } | null;
  lastPromote: {
    at: string;
    jobId: string;
    durationMs: number;
    steps: TransferStep[];
    result: unknown;
    panelInstanceId: string;
    panelEpoch: number;
    status: "ok" | "fail";
  } | null;
  activeJob: PanelTransferActiveJob | null;
  standbyMirror: StandbyMirrorStatus | null;
};

export type PreflightCheck = {
  id: string;
  label: string;
  status: "ok" | "warn" | "fail";
  detail: string;
};

export type PanelTransferPreflight = {
  ok: boolean;
  checks: PreflightCheck[];
  missingTools: string[];
  existingPanel: {
    detected: boolean;
    serviceActive: boolean | null;
    sqlitePresent: boolean;
    optDirPresent: boolean;
    remoteInstanceId: string | null;
    remoteRole: string | null;
    remoteEpoch: number | null;
  };
  recommendedPanelUrl: string;
  targetHost: string;
  targetPanelPort: number;
  warnings: string[];
  dnsReminders: string[];
};

export type TransferStep = {
  step: string;
  status: "running" | "ok" | "skipped" | "fail" | "warning";
  detail: string;
  durationMs: number;
  at?: string;
  node?: { profileId: number; label: string };
};

export type PanelTransferJob = {
  id: string;
  kind: "transfer" | "standby_configure" | "switch_primary" | "promote";
  status: "running" | "ok" | "fail";
  steps: TransferStep[];
  result?: unknown;
  errorDetail?: string;
  startedAt: string;
  finishedAt?: string;
  pendingRetireSource?: boolean;
  retireAcknowledged?: boolean;
};

export function fetchPanelTransferStatus() {
  return apiFetch<PanelTransferStatus>("/api/panel-transfer/status");
}

export function postPanelTransferPreflight(body: {
  targetProfileId: number;
  targetPanelHost?: string;
  targetPanelPort?: number;
}) {
  return apiFetch<PanelTransferPreflight>("/api/panel-transfer/preflight", {
    method: "POST",
    body,
  });
}

export function postPanelTransferExecute(body: {
  targetProfileId: number;
  conflictStrategy?: "abort" | "backup_and_replace";
  targetPanelHost?: string;
  targetPanelPort?: number;
  retireSource?: boolean;
  updateMgmtTunnels?: boolean;
}) {
  return apiFetch<{ jobId: string; status: "running" }>("/api/panel-transfer/execute", {
    method: "POST",
    body,
  });
}

export function fetchPanelTransferJob(jobId: string) {
  return apiFetch<PanelTransferJob>(`/api/panel-transfer/jobs/${encodeURIComponent(jobId)}`);
}

export function postPanelTransferAcknowledgeRetire(jobId: string) {
  return apiFetch<{ ok: true; job: PanelTransferJob }>(
    `/api/panel-transfer/jobs/${encodeURIComponent(jobId)}/acknowledge-retire`,
    { method: "POST", body: {} },
  );
}

export async function pollPanelTransferJobUntilDone(
  jobId: string,
  opts?: { intervalMs?: number; timeoutMs?: number },
): Promise<PanelTransferJob> {
  const intervalMs = opts?.intervalMs ?? 1500;
  const maxWaitMs = opts?.timeoutMs ?? 3_600_000;
  const stallMs = 180_000;
  const started = Date.now();
  let lastStepCount = 0;
  let lastProgressAt = Date.now();
  for (;;) {
    const job = await fetchPanelTransferJob(jobId);
    if (job.status !== "running") return job;
    if (job.steps.length > lastStepCount) {
      lastStepCount = job.steps.length;
      lastProgressAt = Date.now();
    }
    const elapsed = Date.now() - started;
    const stalledFor = Date.now() - lastProgressAt;
    if (elapsed > maxWaitMs && stalledFor > stallMs) {
      throw new Error("Panel transfer job timed out (no step progress)");
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export function postPanelTransferPromote(body?: { instanceId?: string }) {
  return apiFetch<{ jobId: string; status: "running" }>("/api/panel-transfer/promote", {
    method: "POST",
    body: body ?? {},
  });
}

export function postDismissLastPromote(jobId: string) {
  return apiFetch<{ ok: true }>("/api/panel-transfer/last-promote/dismiss", {
    method: "POST",
    body: { jobId },
  });
}

export function postStandbyMirrorConfigure(body: {
  targetProfileId: number;
  targetPanelHost?: string;
  targetPanelPort?: number;
  conflictStrategy?: "abort" | "backup_and_replace";
  syncIntervalMin?: number;
}) {
  return apiFetch<{ jobId: string; status: "running" }>("/api/panel-transfer/standby/configure", {
    method: "POST",
    body,
  });
}

export function deleteStandbyMirror() {
  return apiFetch<{ ok: true; standbyMirror: null }>("/api/panel-transfer/standby", {
    method: "DELETE",
  });
}

export function postStandbySyncNow() {
  return apiFetch<{ jobId?: string; status?: "running" }>("/api/panel-transfer/standby/sync-now", {
    method: "POST",
    body: {},
  });
}

export function postSwitchPrimaryToStandby() {
  return apiFetch<{ jobId: string; status: "running" }>("/api/panel-transfer/standby/switch-primary", {
    method: "POST",
    body: {},
  });
}