import type { TransferStepLog } from "./panelTransfer";

export type PanelTransferJobStatus = "running" | "ok" | "fail";

export type PanelTransferJob = {
  id: string;
  kind: "transfer" | "standby_configure" | "switch_primary";
  status: PanelTransferJobStatus;
  steps: TransferStepLog[];
  result?: unknown;
  errorDetail?: string;
  startedAt: string;
  finishedAt?: string;
};

let activeJobId: string | null = null;
const jobs = new Map<string, PanelTransferJob>();

export function panelTransferJobBusy(): boolean {
  return activeJobId != null;
}

export function beginPanelTransferJob(kind: PanelTransferJob["kind"]): string {
  if (activeJobId) {
    throw new Error("PANEL_TRANSFER_BUSY");
  }
  const id = `ptj_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  activeJobId = id;
  jobs.set(id, {
    id,
    kind,
    status: "running",
    steps: [],
    startedAt: new Date().toISOString(),
  });
  return id;
}

export function appendPanelTransferJobSteps(id: string, steps: TransferStepLog[]) {
  const job = jobs.get(id);
  if (!job) return;
  job.steps = steps;
}

export function finishPanelTransferJob(id: string, result: unknown, ok: boolean, detail?: string) {
  const job = jobs.get(id);
  if (!job) return;
  job.status = ok ? "ok" : "fail";
  job.result = result;
  job.errorDetail = detail;
  job.finishedAt = new Date().toISOString();
  if (activeJobId === id) activeJobId = null;
}

export function failPanelTransferJob(id: string, detail: string) {
  finishPanelTransferJob(id, null, false, detail);
}

export function getPanelTransferJob(id: string): PanelTransferJob | null {
  return jobs.get(id) ?? null;
}