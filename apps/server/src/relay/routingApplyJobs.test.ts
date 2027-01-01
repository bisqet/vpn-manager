import { afterEach, describe, expect, test } from "bun:test";
import {
  beginRoutingApplyJob,
  failRoutingApplyJob,
  finishRoutingApplyJob,
  getRoutingApplyJob,
  resetRoutingApplyJobsForTests,
} from "./routingApplyJobs";

describe("routingApplyJobs", () => {
  afterEach(() => {
    resetRoutingApplyJobsForTests();
  });

  test("tracks running → succeeded with restarted units", () => {
    const jobId = beginRoutingApplyJob(42);
    const running = getRoutingApplyJob(jobId);
    expect(running?.status).toBe("running");
    expect(running?.routingProfileId).toBe(42);

    finishRoutingApplyJob(jobId, {
      ok: true,
      appliedTo: "subscriptions_and_exit_sidecars",
      reloadedUnits: ["test-hy2.service"],
      skippedUnits: ["test-tuic.service"],
    });

    const done = getRoutingApplyJob(jobId);
    expect(done?.status).toBe("succeeded");
    expect(done?.appliedTo).toBe("subscriptions_and_exit_sidecars");
    expect(done?.restartedUnits).toEqual(["test-hy2.service"]);
    expect(done?.skippedUnits).toEqual(["test-tuic.service"]);
    expect(done?.finishedAt).toBeDefined();
  });

  test("tracks failed jobs with error text", () => {
    const jobId = beginRoutingApplyJob(7);
    failRoutingApplyJob(jobId, "SSH is not configured");
    expect(getRoutingApplyJob(jobId)?.status).toBe("failed");
    expect(getRoutingApplyJob(jobId)?.error).toBe("SSH is not configured");
  });
});