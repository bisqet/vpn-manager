import { describe, expect, test } from "bun:test";
import type { Chain, ChainHop } from "./chains";
import { CHAIN_HOP_KEYS, CHAIN_LIST_ITEM_KEYS } from "./chains";

function sortedKeys(obj: Record<string, unknown>): string[] {
  return Object.keys(obj).sort();
}

const sampleHop = {
  id: 1,
  position: 0,
  vpnProfileId: 10,
  label: "entry-hop",
} satisfies ChainHop;

const sampleChain = {
  id: 1,
  name: "Test chain",
  vpnProfileIds: [10, 20],
  enabledRelayProfileKinds: null,
  hops: [
    sampleHop,
    { id: 2, position: 1, vpnProfileId: 20, label: "exit-hop" },
  ],
} satisfies Chain;

describe("chains API contract (web)", () => {
  test("fixture chain and hop shapes match GET /api/chains key sets", () => {
    expect(sortedKeys(sampleChain)).toEqual([...CHAIN_LIST_ITEM_KEYS].sort());
    expect(sortedKeys(sampleHop)).toEqual([...CHAIN_HOP_KEYS].sort());
  });
});