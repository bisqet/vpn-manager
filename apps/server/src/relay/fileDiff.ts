export type FileDiffEntry = {
  path: string;
  status: "added" | "removed" | "changed" | "same";
  /** When changed: functional (behavior) vs cosmetic (whitespace, key order, comments) */
  changeKind?: "functional" | "cosmetic";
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

function stripShellComments(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const trimmed = line.trimStart();
      if (trimmed.startsWith("#")) return "";
      const hash = line.indexOf(" #");
      return hash >= 0 ? line.slice(0, hash).trimEnd() : line;
    })
    .join("\n");
}

/** Normalize file bodies so adoption dry-run ignores formatting-only drift. */
export function normalizeFileContentForDiff(path: string, content: string): string {
  let c = content.replace(/\r\n/g, "\n");
  if (path.endsWith(".json")) {
    try {
      return `${JSON.stringify(JSON.parse(c), null, 2)}\n`;
    } catch {
      /* keep raw */
    }
  }
  if (path.endsWith(".sh") || path.includes(".service") || path.endsWith(".nft")) {
    c = stripShellComments(c);
  }
  return c.trimEnd() + "\n";
}

function lcsLength(a: string[], b: string[]): number[][] {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i]![j] = a[i - 1] === b[j - 1] ? dp[i - 1]![j - 1]! + 1 : Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
    }
  }
  return dp;
}

function unifiedDiffPreviewLcs(desired: string, actual: string, maxLines = 48): string {
  const d = redactForDiff(desired).split("\n");
  const a = redactForDiff(actual).split("\n");
  const dp = lcsLength(d, a);
  const lines: string[] = [];
  let i = d.length;
  let j = a.length;
  const hunks: { type: "-" | "+"; line: string }[] = [];
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && d[i - 1] === a[j - 1]) {
      i--;
      j--;
      continue;
    }
    if (j > 0 && (i === 0 || dp[i]![j - 1]! >= dp[i - 1]![j]!)) {
      hunks.push({ type: "+", line: a[j - 1]! });
      j--;
    } else if (i > 0) {
      hunks.push({ type: "-", line: d[i - 1]! });
      i--;
    }
  }
  hunks.reverse();
  for (const h of hunks) {
    if (lines.length >= maxLines) break;
    lines.push(`${h.type} ${h.line}`);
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
      out.push({ path, status: "removed", changeKind: "functional" });
      continue;
    }
    if (a === undefined) {
      out.push({ path, status: "added", changeKind: "functional" });
      continue;
    }
    if (d === a) {
      out.push({ path, status: "same" });
      continue;
    }
    const nd = normalizeFileContentForDiff(path, d);
    const na = normalizeFileContentForDiff(path, a);
    if (nd === na) {
      out.push({ path, status: "same" });
      continue;
    }
    const cosmeticOnly = false;
    out.push({
      path,
      status: "changed",
      changeKind: cosmeticOnly ? "cosmetic" : "functional",
      preview: opts?.includePreview !== false ? unifiedDiffPreviewLcs(d, a) : "content differs",
    });
  }
  return out;
}

export function diffHasChanges(entries: FileDiffEntry[]): boolean {
  return entries.some((e) => e.status !== "same");
}

export function diffHasFunctionalChanges(entries: FileDiffEntry[]): boolean {
  return entries.some((e) => e.status !== "same" && e.changeKind !== "cosmetic");
}