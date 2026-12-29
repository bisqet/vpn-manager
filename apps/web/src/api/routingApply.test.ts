import { afterEach, describe, expect, mock, test } from "bun:test";
import { pollRoutingApplyJobUntilDone } from "./routingApply";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("pollRoutingApplyJobUntilDone", () => {
  test("retries transient fetch failures until job succeeds", async () => {
    let calls = 0;
    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (!url.includes("/api/routing/apply-jobs/")) {
        return new Response("not found", { status: 404 });
      }
      calls += 1;
      if (calls === 1) {
        throw new TypeError("Failed to fetch");
      }
      if (calls === 2) {
        return new Response(JSON.stringify({ status: "running", id: "raj_test" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          id: "raj_test",
          status: "succeeded",
          routingProfileId: 1,
          startedAt: new Date().toISOString(),
          appliedTo: "subscriptions_and_exit_sidecars",
          restartedUnits: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const statuses: string[] = [];
    const job = await pollRoutingApplyJobUntilDone("raj_test", {
      intervalMs: 5,
      timeoutMs: 5_000,
      onPollStatus: (hint) => statuses.push(hint),
    });

    expect(job.status).toBe("succeeded");
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(statuses.some((s) => s.includes("reconnecting"))).toBe(true);
  });
});