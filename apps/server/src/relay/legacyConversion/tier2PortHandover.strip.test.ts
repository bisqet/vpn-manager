import { describe, expect, test } from "bun:test";
import { stripTier2InboundFromLegacyExitXrayJson } from "./tier2PortHandover";

function withTier2At(inbounds: unknown[], index: number): string {
  const tier2 = {
    tag: "tier2-xhttp-in",
    listen: "127.0.0.1",
    port: 12083,
    streamSettings: { xhttpSettings: { path: "/cdn-cgi/trace" } },
  };
  const list = [...inbounds];
  list.splice(index, 0, tier2);
  return `${JSON.stringify({ inbounds: list }, null, 2)}\n`;
}

function assertOnlyTier2Removed(originalText: string, strippedText: string): void {
  const original = JSON.parse(originalText) as { inbounds: { tag?: string }[] };
  const stripped = JSON.parse(strippedText) as { inbounds: { tag?: string }[] };
  const tier2Idx = original.inbounds.findIndex((i) => i.tag === "tier2-xhttp-in");
  expect(tier2Idx).toBeGreaterThanOrEqual(0);
  const tier2 = original.inbounds[tier2Idx]!;
  const rebuilt = { ...stripped, inbounds: [...stripped.inbounds] };
  rebuilt.inbounds.splice(tier2Idx, 0, tier2);
  expect(rebuilt).toEqual(original);
}

describe("stripTier2InboundFromLegacyExitXrayJson", () => {
  const other = [
    { tag: "tier1-reality-in", listen: "0.0.0.0", port: 24789 },
    { tag: "free1-ss2022-in", listen: "0.0.0.0", port: 24444 },
    { tag: "free2-vless-tls-in", listen: "0.0.0.0", port: 24555 },
  ];

  test("tier2 first, middle, last inbound (render order)", () => {
    for (const index of [0, 1, 2, 3]) {
      const raw = withTier2At(other, index);
      const stripped = stripTier2InboundFromLegacyExitXrayJson(raw);
      expect(() => JSON.parse(stripped)).not.toThrow();
      expect(stripped).not.toContain("tier2-xhttp-in");
      assertOnlyTier2Removed(raw, stripped);
    }
    const backboneOrder = `${JSON.stringify(
      {
        inbounds: [
          { tag: "tier1-reality-in", port: 1 },
          { tag: "tier2-xhttp-in", port: 12083 },
          { tag: "free1-ss2022-in", port: 2 },
          { tag: "free2-vless-tls-in", port: 3 },
        ],
      },
      null,
      2,
    )}\n`;
    const strippedOrder = stripTier2InboundFromLegacyExitXrayJson(backboneOrder);
    assertOnlyTier2Removed(backboneOrder, strippedOrder);
  });

  test("refuses strip when multiple tier2-xhttp-in inbounds exist", () => {
    const dup = `${JSON.stringify(
      {
        inbounds: [
          { tag: "tier2-xhttp-in", port: 12083 },
          { tag: "tier2-xhttp-in", port: 12084 },
        ],
      },
      null,
      2,
    )}\n`;
    expect(() => stripTier2InboundFromLegacyExitXrayJson(dup)).toThrow(/multiple tier2-xhttp-in/);
  });

  test("compact one-line JSON", () => {
    const compact =
      '{"inbounds":[{"tag":"tier1-reality-in","port":1},{"tag":"tier2-xhttp-in","port":12083},{"tag":"free1-ss2022-in","port":2}]}\n';
    const stripped = stripTier2InboundFromLegacyExitXrayJson(compact);
    expect(stripped.endsWith("\n")).toBe(true);
    assertOnlyTier2Removed(compact, stripped);
  });
});