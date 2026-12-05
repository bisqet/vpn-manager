export type FileDiffEntry = {
  path: string;
  status: "added" | "removed" | "changed" | "same";
  preview?: string;
};

const REDACT_PATTERNS: RegExp[] = [
  /"password"\s*:\s*"[^"]+"/g,
  /"private_key"\s*:\s*"[^"]+"/g,
  /"pre_shared_key"\s*:\s*"[^"]+"/g,
  /default_token\s*=\s*"[^"]+"/g,
  /local_private_key\s*=\s*"[^"]+"/g,
  /remote_public_key\s*=\s*"[^"]+"/g,
  /KEY='[^']+'/g,
  /password:\s*\S+/g,
];

function redactForDiff(text: string): string {
  let out = text;
  for (const re of REDACT_PATTERNS) {
    out = out.replace(re, (m) => m.replace(/[^:=\s]+$/u, "***"));
  }
  return out;
}

function unifiedDiffPreview(desired: string, actual: string, maxLines = 48): string {
  const d = redactForDiff(desired).split("\n");
  const a = redactForDiff(actual).split("\n");
  const lines: string[] = [];
  const n = Math.max(d.length, a.length);
  for (let i = 0; i < n && lines.length < maxLines; i++) {
    const dl = d[i];
    const al = a[i];
    if (dl === al) continue;
    if (dl !== undefined) lines.push(`- ${dl}`);
    if (al !== undefined) lines.push(`+ ${al}`);
  }
  if (lines.length === 0) return "content differs (cosmetic normalization only)";
  return lines.join("\n");
}

export function diffFileMaps(
  desired: Record<string, string>,
  actual: Record<string, string>,
  opts?: { includePreview?: boolean },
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
    out.push({
      path,
      status: "changed",
      preview: opts?.includePreview !== false ? unifiedDiffPreview(d, a) : "content differs",
    });
  }
  return out;
}

export function diffHasChanges(entries: FileDiffEntry[]): boolean {
  return entries.some((e) => e.status !== "same");
}