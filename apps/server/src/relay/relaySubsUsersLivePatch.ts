import type { RelaySubscriberMutation } from "./relaySubscriberDesired";

function findJsonStringValue(raw: string, key: string, value: string): number {
  const pattern = new RegExp(`"${key}"\\s*:\\s*"${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`);
  return raw.search(pattern);
}

export function isCompactSubsUsersJson(liveRaw: string): boolean {
  return !/\n/.test(liveRaw.trim());
}

/** In-place token update for array-format subs-users.json; preserves formatting and links. */
export function patchSubsUsersJsonTokenInPlace(
  liveRaw: string,
  previousToken: string,
  newToken: string,
): string | null {
  const at = findJsonStringValue(liveRaw, "token", previousToken);
  if (at < 0) return null;
  const before = liveRaw.slice(0, at);
  const after = liveRaw.slice(at);
  const replaced = after.replace(
    new RegExp(`^"token"\\s*:\\s*"${previousToken.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`),
    `"token": ${JSON.stringify(newToken)}`,
  );
  if (replaced === after) return null;
  return before + replaced;
}

export function subsUsersEntryKeysFromLive(liveRaw: string): Set<string> | null {
  try {
    const doc = JSON.parse(liveRaw) as unknown;
    if (!Array.isArray(doc) || doc.length === 0) return null;
    const keys = new Set<string>();
    for (const row of doc) {
      if (row && typeof row === "object") {
        for (const k of Object.keys(row as Record<string, unknown>)) keys.add(k);
      }
    }
    return keys;
  } catch {
    return null;
  }
}

export function appendSubsUsersEntry(
  liveRaw: string,
  entry: Record<string, unknown>,
): string | null {
  const keys = subsUsersEntryKeysFromLive(liveRaw);
  if (!keys) return null;
  const filtered: Record<string, unknown> = {};
  for (const k of keys) {
    if (k in entry) filtered[k] = entry[k];
  }
  const trimmed = liveRaw.trimEnd();
  if (!trimmed.endsWith("]")) return null;
  if (isCompactSubsUsersJson(liveRaw)) {
    const inner = trimmed.slice(0, -1).trimEnd();
    const needsComma = inner.length > 1 && inner.endsWith("}");
    const addition = `${needsComma ? "," : ""}${JSON.stringify(filtered)}`;
    return `${inner}${addition}]`;
  }
  const inner = trimmed.slice(0, -1).trimEnd();
  const needsComma = inner.endsWith("}") || inner.endsWith("]");
  const addition = `${needsComma ? "," : ""}\n  ${JSON.stringify(filtered, null, 2).replace(/\n/g, "\n  ")}\n]`;
  return `${inner}${addition}\n`;
}

export function removeSubsUsersEntryByToken(liveRaw: string, token: string): string | null {
  if (isCompactSubsUsersJson(liveRaw)) {
    try {
      const arr = JSON.parse(liveRaw) as Record<string, unknown>[];
      if (!Array.isArray(arr)) return null;
      const next = arr.filter((u) => String(u.token ?? "") !== token);
      if (next.length === arr.length) return null;
      return JSON.stringify(next);
    } catch {
      return null;
    }
  }

  const tokenNeedle = `"token": ${JSON.stringify(token)}`;
  const at = liveRaw.indexOf(tokenNeedle);
  if (at >= 0) {
    let start = liveRaw.lastIndexOf("\n  {", at);
    if (start < 0) start = liveRaw.indexOf("[{");
    let end = liveRaw.indexOf("\n  }", at);
    if (end >= 0) {
      end += "\n  }".length;
      const slice = liveRaw.slice(start, end);
      if (slice.includes(tokenNeedle)) {
        let next = liveRaw.slice(0, start) + liveRaw.slice(end);
        next = next.replace(/,\s*\n\s*]/, "\n]");
        next = next.replace(/\[\s*,/, "[");
        return next === liveRaw ? null : next;
      }
    }
  }
  try {
    const arr = JSON.parse(liveRaw) as Record<string, unknown>[];
    if (!Array.isArray(arr)) return null;
    const next = arr.filter((u) => String(u.token ?? "") !== token);
    if (next.length === arr.length) return null;
    const hadPretty = /\n\s+".+":/.test(liveRaw);
    if (!hadPretty) return `${JSON.stringify(next)}`;
    return `${JSON.stringify(next, null, 2)}\n`;
  } catch {
    return null;
  }
}

export function minimalSubsUsersAddEntry(
  row: { display_name: string; token: string },
  links: string[],
  keys: Set<string>,
  emails?: string[],
): Record<string, unknown> {
  const resolvedEmails =
    emails && emails.length > 0
      ? emails
      : row.display_name.includes("@")
        ? [row.display_name]
        : [`${row.display_name}@relay.local`];
  const base: Record<string, unknown> = {
    name: row.display_name,
    token: row.token,
    emails: resolvedEmails,
    links,
  };
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    if (k in base) out[k] = base[k as keyof typeof base];
    else if (k === "xray") out[k] = {};
    else if (k === "singbox") out[k] = {};
    else if (k === "clash") out[k] = null;
  }
  return out;
}

export function patchSubsUsersForMutation(
  liveRaw: string,
  row: { display_name: string; token: string },
  mutation: RelaySubscriberMutation,
  linksForAdd: string[],
  emailsForAdd?: string[],
): string | null {
  if (mutation.kind === "rotate") {
    return patchSubsUsersJsonTokenInPlace(liveRaw, mutation.previousToken, row.token);
  }
  if (mutation.kind === "remove") {
    return removeSubsUsersEntryByToken(liveRaw, row.token);
  }
  if (mutation.kind === "add") {
    const keys = subsUsersEntryKeysFromLive(liveRaw);
    if (!keys) return null;
    const entry = minimalSubsUsersAddEntry(row, linksForAdd, keys, emailsForAdd);
    return appendSubsUsersEntry(liveRaw, entry);
  }
  return null;
}