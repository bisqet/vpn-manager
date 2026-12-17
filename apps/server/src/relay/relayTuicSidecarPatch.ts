/**
 * sing-box TUIC sidecar JSON: users as array or object map.
 */

export type TuicUserRow = { name?: string; uuid?: string; password?: string };

type TuicUsersShape =
  | { kind: "array"; users: TuicUserRow[] }
  | { kind: "map"; users: Record<string, TuicUserRow> };

function parseTuicUsersShape(raw: string): TuicUsersShape | null {
  try {
    const doc = JSON.parse(raw) as { inbounds?: { users?: unknown }[] };
    const users = doc.inbounds?.[0]?.users;
    if (Array.isArray(users)) return { kind: "array", users: users as TuicUserRow[] };
    if (users && typeof users === "object") return { kind: "map", users: users as Record<string, TuicUserRow> };
    return null;
  } catch {
    return null;
  }
}

export function findTuicUserIndex(
  users: TuicUserRow[],
  identity: string,
  previousToken?: string,
): number {
  return users.findIndex(
    (u) =>
      u.name === identity ||
      (previousToken && (u.name === previousToken || u.uuid === previousToken || u.password === previousToken)) ||
      u.uuid === identity ||
      u.password === identity,
  );
}

export function findTuicUserKey(
  users: Record<string, TuicUserRow>,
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
  previousToken?: string,
): string {
  if (tuicRaw) {
    const shape = parseTuicUsersShape(tuicRaw);
    if (shape?.kind === "array") {
      const idx = findTuicUserIndex(shape.users, row.token, previousToken);
      if (idx >= 0) return shape.users[idx]?.name ?? row.display_name;
      for (const u of shape.users) {
        if (u.password === row.token || u.uuid === row.token) return u.name ?? row.display_name;
      }
      const byName = shape.users.find((u) => u.name && u.name === row.display_name);
      if (byName?.name) return byName.name;
    } else if (shape?.kind === "map") {
      const key = findTuicUserKey(shape.users, row.token, previousToken);
      if (key) return shape.users[key]?.name ?? key;
    }
  }
  if (row.display_name && !row.display_name.includes("@")) return row.display_name;
  return row.token;
}

function stringifyTuicDoc(doc: unknown, compact: boolean): string {
  if (compact) return `${JSON.stringify(doc)}`;
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export function patchTuicConfigUserInPlace(
  raw: string,
  identity: string,
  token: string,
  mode: "add" | "remove" | "rotate",
  previousToken?: string,
): string | null {
  let doc: { inbounds?: { users?: unknown }[] };
  try {
    doc = JSON.parse(raw) as typeof doc;
  } catch {
    return null;
  }
  const inbound = doc.inbounds?.[0];
  if (!inbound) return null;
  const compact = isCompactTuicJson(raw);
  const users = inbound.users;

  if (Array.isArray(users)) {
    const list = [...users] as TuicUserRow[];
    const idx = findTuicUserIndex(list, identity, previousToken);
    if (mode === "remove") {
      if (idx < 0) return null;
      list.splice(idx, 1);
    } else if (mode === "rotate") {
      if (idx < 0) return null;
      const row = list[idx]!;
      list[idx] = { ...row, name: identity, uuid: token, password: token };
    } else {
      if (idx >= 0) return null;
      list.push({ name: identity, uuid: token, password: token });
    }
    inbound.users = list;
    const next = `${stringifyTuicDoc(doc, compact)}${compact ? "" : ""}`;
    return next === raw || next.trim() === raw.trim() ? null : next.endsWith("\n") || compact ? next : `${next}\n`;
  }

  if (users && typeof users === "object") {
    const map = { ...(users as Record<string, TuicUserRow>) };
    const existingKey = findTuicUserKey(map, identity, previousToken);
    if (mode === "remove") {
      if (!existingKey) return null;
      delete map[existingKey];
    } else if (mode === "rotate") {
      if (!existingKey) return null;
      const row = map[existingKey]!;
      const newKey = identity !== existingKey ? identity : existingKey;
      if (identity !== existingKey) delete map[existingKey];
      map[newKey] = { ...row, name: identity, uuid: token, password: token };
    } else {
      if (existingKey) return null;
      map[identity] = { name: identity, uuid: token, password: token };
    }
    inbound.users = map;
    const next = stringifyTuicDoc(doc, compact);
    return next === raw || next.trim() === raw.trim() ? null : next.endsWith("\n") || compact ? next : `${next}\n`;
  }

  return null;
}

export function isCompactTuicJson(raw: string): boolean {
  return !/\n/.test(raw.trim());
}