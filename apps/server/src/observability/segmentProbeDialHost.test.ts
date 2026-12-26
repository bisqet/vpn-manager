import { describe, expect, test } from "bun:test";
import { segmentProbeDialHost } from "./segmentProbeDialHost";

describe("segmentProbeDialHost", () => {
  test("uses raw host IP even when panel_hostname is sslip.io", () => {
    expect(
      segmentProbeDialHost({
        host: "203.0.113.44",
        panel_hostname: "203-0-113-44.sslip.io",
      }),
    ).toBe("203.0.113.44");
  });

  test("trims host", () => {
    expect(
      segmentProbeDialHost({
        host: "  198.51.100.2  ",
        panel_hostname: "panel.example.com",
      }),
    ).toBe("198.51.100.2");
  });
});