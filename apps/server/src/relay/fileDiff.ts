export type FileDiffEntry = {
  path: string;
  status: "added" | "removed" | "changed" | "same";
  preview?: string;
};

export function diffFileMaps(
  desired: Record<string, string>,
  actual: Record<string, string>,
): FileDiffEntry[] {
  const paths = new Set([...Object.keys(desired), ...Object.keys(actual)]);
  const out: FileDiffEntry[] = [];
  for (const path of [...paths].sort()) {
    const d = desired[path];
    const a = actual[path];
    if (d === undefined) {
      out.push({ path, status: "removed" });
      continue;
    }
    if (a === undefined) {
      out.push({ path, status: "added" });
      continue;
    }
    if (d === a) {
      out.push({ path, status: "same" });
      continue;
    }
    out.push({ path, status: "changed", preview: "content differs" });
  }
  return out;
}

export function diffHasChanges(entries: FileDiffEntry[]): boolean {
  return entries.some((e) => e.status !== "same");
}