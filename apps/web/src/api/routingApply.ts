import { apiFetch } from "./client";

export type RoutingApplyImmediateResponse =
  | { ok: true; appliedTo: "subscriptions_only"; message: string }
  | { ok: true; appliedTo: "subscriptions_and_exit_sidecars"; reloadedUnits: string[] };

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
  error?: string;
};

export type RoutingApplyOutcome = RoutingApplyImmediateResponse;

export function postRoutingApply(routingProfileId: number) {
  return apiFetch<RoutingApplyAsyncStartResponse | RoutingApplyImmediateResponse>(
    `/api/routing/${routingProfileId}/apply`,
    { method: "POST" },
  );
}

export function fetchRoutingApplyJob(jobId: string) {
  return apiFetch<RoutingApplyJob>(`/api/routing/apply-jobs/${encodeURIComponent(jobId)}`);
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

export type RoutingApplyPollCallbacks = {
  onPollStatus?: (hint: string) => void;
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
    try {
      const job = await fetchRoutingApplyJob(jobId);
      if (job.status === "succeeded" || job.status === "failed") {
        return job;
      }
    } catch (error) {
      if (!isTransientFetchFailure(error)) {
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
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export async function applyRoutingProfileToServers(
  routingProfileId: number,
  opts?: RoutingApplyPollCallbacks,
): Promise<RoutingApplyOutcome> {
  const started = await postRoutingApply(routingProfileId);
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
    };
  }
  throw new Error("Routing apply started without a job id");
}