export type ChainIdDiff = {
  added: number[];
  removed: number[];
};

export function normalizeChainIds(chainIds: number[]): number[] {
  return [...new Set(chainIds)].sort((a, b) => a - b);
}

export function chainIdsEqual(a: number[], b: number[]): boolean {
  const na = normalizeChainIds(a);
  const nb = normalizeChainIds(b);
  if (na.length !== nb.length) return false;
  return na.every((id, idx) => id === nb[idx]);
}

export function diffChainIds(baseline: number[], draft: number[]): ChainIdDiff {
  const baseSet = new Set(baseline);
  const draftSet = new Set(draft);
  return {
    added: draft.filter((id) => !baseSet.has(id)),
    removed: baseline.filter((id) => !draftSet.has(id)),
  };
}

export function hasChainIdDiff(baseline: number[], draft: number[]): boolean {
  const { added, removed } = diffChainIds(baseline, draft);
  return added.length > 0 || removed.length > 0;
}

/** Build PATCH body for chain access: only includes chainIds when the draft differs from baseline. */
export function buildChainAccessPatchBody(
  baseline: number[],
  draft: number[],
): { chainIds: number[] } | null {
  if (!hasChainIdDiff(baseline, draft)) return null;
  return { chainIds: normalizeChainIds(draft) };
}