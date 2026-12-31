import type { RoutingExitApplyResult } from "./relayRoutingExitApply";

export type RoutingApplyJobStatus = "running" | "succeeded" | "failed";

export type RoutingApplyJob = {
  id: string;
  status: RoutingApplyJobStatus;
  routingProfileId: number;
  startedAt: string;
  finishedAt?: string;
  appliedTo?: "subscriptions_only" | "subscriptions_and_exit_sidecars";
  restartedUnits?: string[];
  skippedUnits?: string[];
  error?: string;
};

const jobs = new Map<string, RoutingApplyJob>();
const PRUNE_AFTER_MS = 60 * 60 * 1000;

function pruneFinishedJobs() {
  const cutoff = Date.now() - PRUNE_AFTER_MS;
  for (const [id, job] of jobs) {
    if (job.status === "running") continue;
    const finished = job.finishedAt ? Date.parse(job.finishedAt) : 0;
    if (finished > 0 && finished < cutoff) {
      jobs.delete(id);
    }
  }
}

export function beginRoutingApplyJob(routingProfileId: number): string {
  pruneFinishedJobs();
  const id = `raj_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  jobs.set(id, {
    id,
    status: "running",
    routingProfileId,
    startedAt: new Date().toISOString(),
  });
  return id;
}

export function finishRoutingApplyJob(id: string, result: RoutingExitApplyResult) {
  const job = jobs.get(id);
  if (!job) return;
  job.status = "succeeded";
  job.finishedAt = new Date().toISOString();
  job.appliedTo = result.appliedTo;
  if (result.appliedTo === "subscriptions_and_exit_sidecars") {
    job.restartedUnits = result.reloadedUnits;
    job.skippedUnits = result.skippedUnits;
  }
}

export function failRoutingApplyJob(id: string, error: string) {
  const job = jobs.get(id);
  if (!job) return;
  job.status = "failed";
  job.finishedAt = new Date().toISOString();
  job.error = error;
}

export function getRoutingApplyJob(id: string): RoutingApplyJob | null {
  pruneFinishedJobs();
  return jobs.get(id) ?? null;
}

/** Test helper */
export function resetRoutingApplyJobsForTests() {
  jobs.clear();
}