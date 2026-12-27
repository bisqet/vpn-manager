import type { TransferStepLog } from "./panelTransfer";

export type PanelTransferJobStatus = "running" | "ok" | "fail";

export type PanelTransferJob = {
  id: string;
  kind: "transfer" | "standby_configure" | "switch_primary" | "promote";
  status: PanelTransferJobStatus;
  steps: TransferStepLog[];
  result?: unknown;
  errorDetail?: string;
  startedAt: string;
  finishedAt?: string;
  /** When set, source retirement runs after the client polls this job (or retireAfterMs elapses). */
  pendingRetireSource?: boolean;
  retireAcknowledged?: boolean;
};

let activeJobId: string | null = null;
const jobs = new Map<string, PanelTransferJob>();
const retireTimers = new Map<string, ReturnType<typeof setTimeout>>();

const DEFAULT_RETIRE_FALLBACK_MS = 300_000;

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

export function pushPanelTransferJobStep(id: string, step: TransferStepLog) {
  const job = jobs.get(id);
  if (!job) return;
  job.steps.push(step);
}

/** @deprecated prefer pushPanelTransferJobStep for live progress */
export function appendPanelTransferJobSteps(id: string, steps: TransferStepLog[]) {
  const job = jobs.get(id);
  if (!job) return;
  job.steps = steps;
}

export type RetireSourceFn = () => Promise<void>;

let retireSourceHandler: RetireSourceFn | null = null;

export function setPanelTransferRetireSourceHandler(fn: RetireSourceFn | null) {
  retireSourceHandler = fn;
}

export function finishPanelTransferJob(
  id: string,
  result: unknown,
  ok: boolean,
  detail?: string,
  opts?: { pendingRetireSource?: boolean },
) {
  const job = jobs.get(id);
  if (!job) return;
  job.status = ok ? "ok" : "fail";
  job.result = result;
  job.errorDetail = detail;
  job.finishedAt = new Date().toISOString();
  if (ok && opts?.pendingRetireSource) {
    job.pendingRetireSource = true;
    const timer = setTimeout(() => {
      void runPendingRetire(id);
    }, DEFAULT_RETIRE_FALLBACK_MS);
    retireTimers.set(id, timer);
    return;
  }
  if (activeJobId === id) activeJobId = null;
}

/** Client explicitly acknowledged final transfer result; retire source when requested. */
export async function acknowledgePanelTransferJobRetire(id: string): Promise<void> {
  const job = jobs.get(id);
  if (!job || job.status !== "ok" || !job.pendingRetireSource || job.retireAcknowledged) {
    return;
  }
  job.retireAcknowledged = true;
  await runPendingRetire(id);
}

async function runPendingRetire(id: string) {
  const timer = retireTimers.get(id);
  if (timer) {
    clearTimeout(timer);
    retireTimers.delete(id);
  }
  const job = jobs.get(id);
  if (!job?.pendingRetireSource) return;
  job.pendingRetireSource = false;
  if (retireSourceHandler) {
    try {
      await retireSourceHandler();
    } catch {
      /* best-effort */
    }
  }
  if (activeJobId === id) activeJobId = null;
}

export function failPanelTransferJob(id: string, detail: string) {
  finishPanelTransferJob(id, null, false, detail);
}

export function getPanelTransferJob(id: string): PanelTransferJob | null {
  return jobs.get(id) ?? null;
}

export function getActivePanelTransferJob(): { id: string; kind: PanelTransferJob["kind"] } | null {
  if (!activeJobId) return null;
  const job = jobs.get(activeJobId);
  if (!job || job.status !== "running") return null;
  return { id: job.id, kind: job.kind };
}