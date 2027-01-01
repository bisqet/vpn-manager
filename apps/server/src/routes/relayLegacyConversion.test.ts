import { describe, expect, test } from "bun:test";
import type { Context } from "hono";
import { mapLegacyConversionRouteError } from "./relayLegacyConversion";

function mockContext(): Context {
  return {
    json: (body: unknown, status?: number) =>
      new Response(JSON.stringify(body), {
        status: status ?? 200,
        headers: { "content-type": "application/json" },
      }),
  } as Context;
}

describe("mapLegacyConversionRouteError", () => {
  test("returns JSON 500 for non-fence errors (not status 0)", async () => {
    const res = mapLegacyConversionRouteError(
      mockContext(),
      new Error("SSH stdout exceeded capture limit"),
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("stdout exceeded");
  });

  test("returns 400 for obvious client errors", async () => {
    const res = mapLegacyConversionRouteError(
      mockContext(),
      new Error("pair is not a legacy tiered relay eligible for conversion"),
    );
    expect(res.status).toBe(400);
  });
});