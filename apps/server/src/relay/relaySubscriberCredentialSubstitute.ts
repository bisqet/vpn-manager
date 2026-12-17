/**
 * In-place credential substitution for imported subscriber artifacts (rotate-token).
 */

export type CredentialReplacePair = { from: string; to: string };

export function credentialReplacePairs(
  previousToken: string,
  newToken: string,
  extra: CredentialReplacePair[] = [],
): CredentialReplacePair[] {
  const pairs: CredentialReplacePair[] = [];
  const push = (from: string, to: string) => {
    if (!from || from === to) return;
    pairs.push({ from, to });
  };
  push(previousToken, newToken);
  push(encodeURIComponent(previousToken), encodeURIComponent(newToken));
  for (const row of extra) push(row.from, row.to);
  return pairs;
}

export function substituteLinksB64Field(b64: string, pairs: CredentialReplacePair[]): string {
  if (!b64.trim() || pairs.length === 0) return b64;
  try {
    const decoded = Buffer.from(b64, "base64").toString("utf8");
    const next = substituteCredentialsInText(decoded, pairs);
    if (next === decoded) return b64;
    return Buffer.from(next, "utf8").toString("base64");
  } catch {
    return substituteCredentialsInText(b64, pairs);
  }
}

export function substituteCredentialsInText(text: string, pairs: CredentialReplacePair[]): string {
  let out = text;
  const sorted = [...pairs].sort((a, b) => b.from.length - a.from.length);
  for (const { from, to } of sorted) {
    if (!from || from === to) continue;
    out = out.split(from).join(to);
  }
  return out;
}

export function substituteCredentialsInJsonValue(value: unknown, pairs: CredentialReplacePair[]): unknown {
  if (pairs.length === 0) return value;
  if (typeof value === "string") return substituteCredentialsInText(value, pairs);
  if (Array.isArray(value)) return value.map((v) => substituteCredentialsInJsonValue(v, pairs));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = substituteCredentialsInJsonValue(v, pairs);
    }
    return out;
  }
  return value;
}