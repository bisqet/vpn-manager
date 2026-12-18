export type FileDiffEntry = {
  path: string;
  status: "added" | "removed" | "changed" | "same";
  /** When changed: functional (behavior) vs cosmetic (whitespace, key order, comments) */
  changeKind?: "functional" | "cosmetic";
  preview?: string;
};

/** Base64-ish strings (incl. padding) long enough to be key material. */
const BASE64_BLOB = /[A-Za-z0-9+/]{16,}={0,2}/g;

export function redactForDiff(text: string): string {
  let out = text;
  out = out.replace(
    /"((?:private_key|pre_shared_key|password|[^"]*(?:obfs|token|psk|uuid|shortId|short_id|secret|synckey)[^"]*))"\s*:\s*"([A-Za-z0-9+/]+={0,2})"/gi,
    '"$1": "***"',
  );
  out = out.replace(
    /([a-zA-Z0-9_-]*(?:private_key|pre_shared_key|password|obfs|token|psk|uuid|shortId|short_id)[a-zA-Z0-9_-]*)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*'|\S+)/gi,
    "$1=***",
  );
  out = out.replace(/(password:\s*)(\S+)/gi, "$1***");
  out = out.replace(/^(\s+)[0-9a-f]{32}(\s+1;)$/gm, "$1***$2");
  out = out.replace(BASE64_BLOB, (m) => {
    if (m.length >= 20 && /^[A-Za-z0-9+/]+=*$/.test(m)) return "***";
    return m;
  });
  return out;
}

function stripShellComments(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const trimmed = line.trimStart();
      if (trimmed.startsWith("#") && !trimmed.startsWith("#!")) return "";
      const hash = line.indexOf(" #");
      return hash >= 0 ? line.slice(0, hash).trimEnd() : line;
    })
    .join("\n");
}

function stripOptionalShebang(text: string): string {
  const lines = text.split("\n");
  if (lines[0]?.startsWith("#!")) return lines.slice(1).join("\n").trim();
  return text.trim();
}

function stableJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableJsonValue);
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    const keys = Object.keys(o).sort();
    const out: Record<string, unknown> = {};
    for (const k of keys) out[k] = stableJsonValue(o[k]);
    return out;
  }
  return value;
}

function stableJsonStringify(text: string): string | null {
  try {
    return JSON.stringify(stableJsonValue(JSON.parse(text)));
  } catch {
    return null;
  }
}

function joinShellContinuations(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let acc = "";
  for (const line of lines) {
    const trimmedEnd = line.trimEnd();
    if (acc) {
      acc += ` ${line.trim()}`;
      if (!trimmedEnd.endsWith("\\")) {
        out.push(acc.replace(/\\$/, "").trim());
        acc = "";
      }
      continue;
    }
    if (trimmedEnd.endsWith("\\")) {
      acc = `${trimmedEnd.slice(0, -1).trim()} `;
      continue;
    }
    out.push(line);
  }
  if (acc) out.push(acc.trim());
  return out.join("\n");
}

function findMatchingBrace(text: string, openBrace: number): number {
  let depth = 1;
  for (let i = openBrace + 1; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return text.length - 1;
}

function collapseDirectiveWhitespace(directive: string): string {
  return directive.replace(/\s+/g, " ").trim();
}

function normalizeNginxBlockInner(inner: string): string {
  const parts: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /\s/.test(inner[i]!)) i++;
    if (i >= inner.length) break;
    if (inner.slice(i).match(/^location\s/)) {
      const open = inner.indexOf("{", i);
      const close = findMatchingBrace(inner, open);
      parts.push(collapseDirectiveWhitespace(inner.slice(i, close + 1)));
      i = close + 1;
      continue;
    }
    const semi = inner.indexOf(";", i);
    if (semi < 0) break;
    parts.push(collapseDirectiveWhitespace(inner.slice(i, semi + 1)));
    i = semi + 1;
  }
  parts.sort();
  return parts.map((p) => `  ${p}`).join("\n");
}

function normalizeNginxConf(text: string): string {
  const noComments = text.replace(/\r\n/g, "\n").replace(/#.*$/gm, "");
  const blocks: string[] = [];
  let pos = 0;
  while (pos < noComments.length) {
    const idx = noComments.indexOf("server", pos);
    if (idx < 0) break;
    const open = noComments.indexOf("{", idx);
    if (open < 0) break;
    const close = findMatchingBrace(noComments, open);
    const inner = noComments.slice(open + 1, close);
    blocks.push(`server {\n${normalizeNginxBlockInner(inner)}\n}`);
    pos = close + 1;
  }
  return blocks.join("\n");
}

function normalizeSystemdUnit(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => !line.startsWith("Description="))
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
}

/** Normalize file bodies so adoption dry-run ignores formatting-only drift. */
export function normalizeFileContentForDiff(path: string, content: string): string {
  let c = content.replace(/\r\n/g, "\n");
  if (path.endsWith(".json")) {
    const stable = stableJsonStringify(c);
    if (stable) return `${JSON.stringify(JSON.parse(stable), null, 2)}\n`;
  }
  if (path.endsWith(".sh") || path.includes(".service") || path.endsWith(".timer") || path.endsWith(".nft")) {
    c = stripShellComments(c);
    c = joinShellContinuations(c);
  }
  if (path.endsWith(".service") || path.endsWith(".timer")) {
    return `${normalizeSystemdUnit(c)}\n`;
  }
  if (path.includes("nginx") && path.endsWith(".conf")) {
    return `${normalizeNginxConf(c).trimEnd()}\n`;
  }
  return c.trimEnd() + "\n";
}

function normalizeTrailingNewlineOnly(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n*$/, "\n");
}

/** Strict compare for apply uploads (trailing-newline normalization only). */
export function relayApplyContentEqual(path: string, desired: string, actual: string | undefined): boolean {
  void path;
  if (actual === undefined) return false;
  if (actual === desired) return true;
  return normalizeTrailingNewlineOnly(desired) === normalizeTrailingNewlineOnly(actual);
}

/** Keep live bytes when regeneration matches apply semantics (idempotent re-apply). */
export function relayApplyPreferActualContent(
  path: string,
  desired: string,
  actual: string | undefined,
): string {
  if (actual === undefined) return desired;
  if (relayApplyContentEqual(path, desired, actual)) return desired;
  if (semanticallyEqual(path, desired, actual)) return actual;
  return desired;
}

function semanticallyEqual(path: string, a: string, b: string): boolean {
  const na = normalizeFileContentForDiff(path, a);
  const nb = normalizeFileContentForDiff(path, b);
  if (na === nb) return true;
  if (path.endsWith(".json")) {
    const sa = stableJsonStringify(na);
    const sb = stableJsonStringify(nb);
    if (sa && sb && sa === sb) return true;
  }
  if (path.endsWith(".service") || path.endsWith(".timer")) {
    return normalizeSystemdUnit(na) === normalizeSystemdUnit(nb);
  }
  if (path.includes("nginx") && path.endsWith(".conf")) {
    return normalizeNginxConf(na) === normalizeNginxConf(nb);
  }
  if (path.endsWith(".sh")) {
    const normShell = (t: string) =>
      stripOptionalShebang(joinShellContinuations(stripShellComments(t)))
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
        .join("\n");
    return normShell(na) === normShell(nb);
  }
  if (path.endsWith(".toml")) {
    const sortToml = (t: string) =>
      t
        .split("\n")
        .map((l) => l.trimEnd())
        .filter((l) => l.trim().length > 0 && !l.trim().startsWith("#"))
        .sort()
        .join("\n");
    return sortToml(na) === sortToml(nb);
  }
  const collapse = (t: string) => t.replace(/\s+/g, " ").trim();
  return collapse(na) === collapse(nb);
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
    const cosmeticOnly = semanticallyEqual(path, d, a);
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