import { describe, expect, test } from "bun:test";
import { parseExitHealthProbeOutput } from "./healthProbe";

test("parseExitHealthProbeOutput", () => {
  const p = parseExitHealthProbeOutput("BACKBONE=v6\nV6_OK=1\nV4_OK=1\nDETAIL=ok\n");
  expect(p.backboneActive).toBe("v6");
  expect(p.backboneV6Healthy).toBe(true);
});