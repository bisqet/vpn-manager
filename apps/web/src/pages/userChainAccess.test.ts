import { describe, expect, test } from "bun:test";
import {
  buildChainAccessPatchBody,
  chainIdsEqual,
  diffChainIds,
  hasChainIdDiff,
  normalizeChainIds,
} from "./userChainAccess";

describe("userChainAccess", () => {
  test("normalizeChainIds deduplicates and sorts", () => {
    expect(normalizeChainIds([3, 1, 2, 2])).toEqual([1, 2, 3]);
  });

  test("diffChainIds reports added and removed ids", () => {
    expect(diffChainIds([1, 2], [2, 3])).toEqual({ added: [3], removed: [1] });
  });

  test("buildChainAccessPatchBody returns null when unchanged", () => {
    expect(buildChainAccessPatchBody([2, 1], [1, 2])).toBeNull();
  });

  test("buildChainAccessPatchBody returns normalized chainIds when changed", () => {
    expect(buildChainAccessPatchBody([1], [1, 3])).toEqual({ chainIds: [1, 3] });
  });

  test("hasChainIdDiff and chainIdsEqual agree", () => {
    expect(hasChainIdDiff([1], [1, 2])).toBe(true);
    expect(chainIdsEqual([1, 2], [2, 1])).toBe(true);
  });
});