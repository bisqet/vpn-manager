/**
 * Minimal edits to sing-box TUIC sidecar JSON (users map keyed by name/uuid).
 */

type TuicUsersMap = Record<string, { name?: string; uuid?: string; password?: string }>;

function tuicUsersMap(raw: string): TuicUsersMap | null {
  try {
    const doc = JSON.parse(raw) as { inbounds?: { users?: unknown }[] };
    const users = doc.inbounds?.[0]?.users;
    if (!users || typeof users !== "object" || Array.isArray(users)) return null;
    return users as TuicUsersMap;
  } catch {
    return null;
  }
}

export function findTuicUserKey(
  users: TuicUsersMap,
  identity: string,
  previousToken?: string,
): string | null {
  if (users[identity]) return identity;
  for (const [key, row] of Object.entries(users)) {
    if (row.name === identity || row.uuid === identity || row.password === identity) return key;
    if (
      previousToken &&
      (row.name === previousToken || row.uuid === previousToken || row.password === previousToken)
    ) {
      return key;
    }
  }
  return null;
}

export function tuicIdentityForSubscriber(
  row: { display_name: string; token: string },
  tuicRaw?: string,
): string {
  if (tuicRaw) {
    const users = tuicUsersMap(tuicRaw);
    if (users) {
      const key = findTuicUserKey(users, row.token);
      if (key) return key;
      for (const [key, entry] of Object.entries(users)) {
        if (entry.password === row.token || entry.uuid === row.token) return key;
      }
    }
  }
  if (row.display_name && !row.display_name.includes("@")) return row.display_name;
  return row.token;
}

export function patchTuicConfigUserInPlace(
  raw: string,
  identity: string,
  token: string,
  mode: "add" | "remove" | "rotate",
  previousToken?: string,
): string | null {
  let doc: { inbounds?: { users?: TuicUsersMap }[] };
  try {
    doc = JSON.parse(raw) as typeof doc;
  } catch {
    return null;
  }
  const inbound = doc.inbounds?.[0];
  if (!inbound) return null;
  const users: TuicUsersMap = { ...(inbound.users ?? {}) };
  if (typeof users !== "object" || Array.isArray(users)) return null;

  const existingKey = findTuicUserKey(users, identity, previousToken);

  if (mode === "remove") {
    if (!existingKey) return null;
    delete users[existingKey];
    inbound.users = users;
    const next = `${JSON.stringify(doc, null, 2)}\n`;
    return next === raw || next.trim() === raw.trim() ? null : next;
  }

  if (mode === "rotate") {
    if (!existingKey) return null;
    const row = users[existingKey]!;
  const newKey = identity !== existingKey ? identity : existingKey;
    if (identity !== existingKey) {
      delete users[existingKey];
    }
    users[newKey] = { ...row, name: identity, uuid: token, password: token };
    inbound.users = users;
    const next = `${JSON.stringify(doc, null, 2)}\n`;
    return next === raw || next.trim() === raw.trim() ? null : next;
  }

  if (mode === "add") {
    if (existingKey) return null;
    users[identity] = { name: identity, uuid: token, password: token };
    inbound.users = users;
    const next = `${JSON.stringify(doc, null, 2)}\n`;
    return next === raw || next.trim() === raw.trim() ? null : next;
  }

  return null;
}