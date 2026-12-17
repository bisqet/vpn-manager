/**
 * sing-box TUIC sidecar JSON: users as array or object map (minimal in-place edits).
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

export function isCompactTuicJson(raw: string): boolean {
  return !/\n/.test(raw.trim());
}

function detectJsonIndent(snapshot: string): number {
  const m = snapshot.match(/\n([ \t]+)"/);
  if (!m?.[1]) return 2;
  return m[1].length;
}

function tuicUsersArrayBounds(snapshot: string): { arrayStart: number; arrayEnd: number; innerIndent: string } | null {
  const m = /"users"\s*:\s*\[/.exec(snapshot);
  if (!m) return null;
  const arrayStart = m.index + m[0].length;
  let depth = 1;
  let i = arrayStart;
  let inStr: string | null = null;
  let esc = false;
  for (; i < snapshot.length; i++) {
    const ch = snapshot[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      continue;
    }
    if (ch === "[") depth += 1;
    if (ch === "]") {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  if (depth !== 0) return null;
  const arrayEnd = i;
  const lineBefore = snapshot.slice(0, arrayStart).split("\n").pop() ?? "";
  const indent = lineBefore.match(/^(\s*)/)?.[1] ?? " ";
  return { arrayStart, arrayEnd, innerIndent: `${indent} ` };
}

function spliceTuicUserInArray(
  snapshot: string,
  identity: string,
  token: string,
  mode: "add" | "remove" | "rotate",
  previousToken?: string,
): string | null {
  const bounds = tuicUsersArrayBounds(snapshot);
  if (!bounds) return null;
  const arrayBody = snapshot.slice(bounds.arrayStart, bounds.arrayEnd);
  const nameAt = (() => {
    const re = new RegExp(`"name"\\s*:\\s*${JSON.stringify(identity).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
    const m = re.exec(arrayBody);
    if (m?.index != null && m.index >= 0) return m.index;
    if (previousToken) {
      const idx = arrayBody.indexOf(JSON.stringify(previousToken));
      if (idx >= 0) return idx;
    }
    return -1;
  })();

  if (mode === "remove") {
    if (nameAt < 0) return null;
    const open = arrayBody.lastIndexOf("{", nameAt);
    let close = arrayBody.indexOf("}", nameAt);
    if (open < 0 || close < 0) return null;
    let removeFrom = open;
    let removeTo = close + 1;
    let before = open - 1;
    while (before >= 0 && (arrayBody[before] === " " || arrayBody[before] === "\n")) before -= 1;
    let after = close + 1;
    while (after < arrayBody.length && (arrayBody[after] === " " || arrayBody[after] === "\n")) after += 1;
    const hasCommaBefore = before >= 0 && arrayBody[before] === ",";
    const hasCommaAfter = after < arrayBody.length && arrayBody[after] === ",";
    if (hasCommaBefore && hasCommaAfter) {
      removeFrom = open;
      removeTo = after + 1;
    } else if (hasCommaBefore) {
      removeFrom = before;
    } else if (hasCommaAfter) {
      removeTo = after + 1;
    }
    let nextBody = arrayBody.slice(0, removeFrom) + arrayBody.slice(removeTo);
    nextBody = nextBody.replace(/,\s*,/g, ",").replace(/,\s*]/g, "]");
    const next = snapshot.slice(0, bounds.arrayStart) + nextBody + snapshot.slice(bounds.arrayEnd);
    return next === snapshot ? null : next;
  }

  if (mode === "rotate") {
    if (nameAt < 0) return null;
    const searchAt = nameAt;
    const open = arrayBody.lastIndexOf("{", searchAt);
    const close = arrayBody.indexOf("}", searchAt);
    if (open < 0 || close < 0) return null;
    let objText = arrayBody.slice(open, close + 1);
    if (objText.includes('"uuid"')) {
      objText = objText.replace(/"uuid"\s*:\s*"[^"]*"/, `"uuid": ${JSON.stringify(token)}`);
    }
    if (objText.includes('"password"')) {
      objText = objText.replace(/"password"\s*:\s*"[^"]*"/, `"password": ${JSON.stringify(token)}`);
    }
  return (
      snapshot.slice(0, bounds.arrayStart) +
      arrayBody.slice(0, open) +
      objText +
      arrayBody.slice(close + 1) +
      snapshot.slice(bounds.arrayEnd)
    );
  }

  if (mode === "add") {
    if (nameAt >= 0) return null;
    const addition = `${bounds.innerIndent}{\n${bounds.innerIndent} "name": ${JSON.stringify(identity)},\n${bounds.innerIndent} "uuid": ${JSON.stringify(token)},\n${bounds.innerIndent} "password": ${JSON.stringify(token)}\n${bounds.innerIndent}}`;
    const trimmed = arrayBody.trim();
    const nextBody =
      trimmed.length === 0
        ? `\n${addition}\n${bounds.innerIndent.slice(1)}`
        : `${arrayBody.replace(/\s*$/, "")},\n${addition}\n${bounds.innerIndent.slice(1)}`;
    return snapshot.slice(0, bounds.arrayStart) + nextBody + snapshot.slice(bounds.arrayEnd);
  }

  return null;
}

function stringifyTuicDoc(doc: unknown, raw: string): string {
  if (isCompactTuicJson(raw)) return `${JSON.stringify(doc)}`;
  const spaces = detectJsonIndent(raw);
  const body = JSON.stringify(doc, null, spaces);
  return raw.endsWith("\n") ? `${body}\n` : body;
}

export function patchTuicConfigUserInPlace(
  raw: string,
  identity: string,
  token: string,
  mode: "add" | "remove" | "rotate",
  previousToken?: string,
): string | null {
  const arrayInPlace = spliceTuicUserInArray(raw, identity, token, mode, previousToken);
  if (arrayInPlace && arrayInPlace !== raw) return arrayInPlace;

  let doc: { inbounds?: { users?: unknown }[] };
  try {
    doc = JSON.parse(raw) as typeof doc;
  } catch {
    return null;
  }
  const inbound = doc.inbounds?.[0];
  if (!inbound) return null;
  const users = inbound.users;

  if (users && typeof users === "object" && !Array.isArray(users)) {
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
    const next = stringifyTuicDoc(doc, raw);
    return next === raw || next.trim() === raw.trim() ? null : next;
  }

  return null;
}