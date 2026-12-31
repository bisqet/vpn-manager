import { ApiError, apiFetch } from "./client";

export type RoutingApplyImmediateResponse =
  | { ok: true; appliedTo: "subscriptions_only"; message: string }
  | {
      ok: true;
      appliedTo: "subscriptions_and_exit_sidecars";
      reloadedUnits: string[];
      skippedUnits: string[];
    };

export type RoutingApplyAsyncStartResponse = {
  ok: true;
  jobId: string;
  status: "running";
};

export type RoutingApplyJob = {
  id: string;
  status: "running" | "succeeded" | "failed";
  routingProfileId: number;
  startedAt: string;
  finishedAt?: string;
  appliedTo?: "subscriptions_only" | "subscriptions_and_exit_sidecars";
  restartedUnits?: string[];
  skippedUnits?: string[];
  error?: string;
};

export type RoutingApplyOutcome = RoutingApplyImmediateResponse;

export function postRoutingApply(routingProfileId: number, init?: { signal?: AbortSignal }) {
  return apiFetch<RoutingApplyAsyncStartResponse | RoutingApplyImmediateResponse>(
    `/api/routing/${routingProfileId}/apply`,
    { method: "POST", signal: init?.signal },
  );
}

export function fetchRoutingApplyJob(jobId: string, init?: { signal?: AbortSignal }) {
  return apiFetch<RoutingApplyJob>(`/api/routing/apply-jobs/${encodeURIComponent(jobId)}`, {
    signal: init?.signal,
  });
}

function isTransientFetchFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const msg = error.message.toLowerCase();
  return (
    msg.includes("failed to fetch") ||
    msg.includes("networkerror") ||
    msg.includes("load failed") ||
    msg.includes("network request failed") ||
    msg.includes("connection reset") ||
    msg.includes("err_connection")
  );
}

export function isTransientRoutingApplyPollError(error: unknown): boolean {
  if (isTransientFetchFailure(error)) return true;
  if (error instanceof ApiError && (error.status === 502 || error.status === 503 || error.status === 504)) {
    return true;
  }
  return false;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export type RoutingApplyPollCallbacks = {
  onPollStatus?: (hint: string) => void;
  signal?: AbortSignal;
};

export async function pollRoutingApplyJobUntilDone(
  jobId: string,
  opts?: { intervalMs?: number; timeoutMs?: number } & RoutingApplyPollCallbacks,
): Promise<RoutingApplyJob> {
  const intervalMs = opts?.intervalMs ?? 1500;
  const timeoutMs = opts?.timeoutMs ?? 120_000;
  const started = Date.now();
  let reconnectHintShown = false;

  for (;;) {
    if (opts?.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    try {
      const job = await fetchRoutingApplyJob(jobId, { signal: opts?.signal });
      if (job.status === "succeeded" || job.status === "failed") {
        return job;
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        throw error;
      }
      if (!isTransientRoutingApplyPollError(error)) {
        throw error;
      }
      if (!reconnectHintShown) {
        reconnectHintShown = true;
        opts?.onPollStatus?.("Applying… (reconnecting if your VPN restarted)");
      }
    }

    if (Date.now() - started > timeoutMs) {
      throw new Error("Routing apply timed out while waiting for exit sidecars to reload.");
    }
    await delay(intervalMs, opts?.signal);
  }
}

export async function applyRoutingProfileToServers(
  routingProfileId: number,
  opts?: RoutingApplyPollCallbacks,
): Promise<RoutingApplyOutcome> {
  const started = await postRoutingApply(routingProfileId, { signal: opts?.signal });
  if (!("jobId" in started)) {
    return started;
  }
  if (started.jobId) {
    opts?.onPollStatus?.("Applying routing to exit sidecars…");
    const job = await pollRoutingApplyJobUntilDone(started.jobId, opts);
    if (job.status === "failed") {
      throw new Error(job.error ?? "Failed to apply routing to servers");
    }
    if (job.appliedTo === "subscriptions_only") {
      return {
        ok: true,
        appliedTo: "subscriptions_only",
        message:
          "Subscription rules are active immediately; no managed relay exit sidecars to reload.",
      };
    }
    return {
      ok: true,
      appliedTo: "subscriptions_and_exit_sidecars",
      reloadedUnits: job.restartedUnits ?? [],
      skippedUnits: job.skippedUnits ?? [],
    };
  }
  throw new Error("Routing apply started without a job id");
}

export function isRoutingApplyAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}