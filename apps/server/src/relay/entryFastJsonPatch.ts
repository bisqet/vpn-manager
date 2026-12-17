import type { RelayPairSecrets } from "./types";

export type EntryFastHy2Subscriber = {
  /** hy2-fast user `name` (import identity), not necessarily DB token */
  hy2UserName: string;
  password: string;
};

export type EntryFastJsonPatchMutation =
  | { kind: "add"; subscriber: EntryFastHy2Subscriber }
  | { kind: "remove"; hy2UserName: string }
  | { kind: "rotate"; hy2UserName: string; newPassword: string }
  | { kind: "sync"; subscribers: EntryFastHy2Subscriber[] };

function detectJsonFormat(snapshot: string): { indent: string; endsWithNewline: boolean } {
  const m = snapshot.match(/\n([ \t]+)"/);
  const indent = m?.[1] ?? "  ";
  return { indent, endsWithNewline: snapshot.endsWith("\n") };
}

function hy2UsersBlockBounds(
  snapshot: string,
): { usersKey: number; arrayStart: number; arrayEnd: number; innerIndent: string } | null {
  const usersRe =
    /("tag"\s*:\s*"hy2-fast"[\s\S]*?"users"\s*:\s*)\[/m;
  const altRe =
    /("type"\s*:\s*"hysteria2"[\s\S]*?"users"\s*:\s*)\[/m;
  const m = usersRe.exec(snapshot) ?? altRe.exec(snapshot);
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
  const indent = lineBefore.match(/^(\s*)/)?.[1] ?? "  ";
  return { usersKey: m.index, arrayStart, arrayEnd, innerIndent: `${indent}  ` };
}

function formatHy2UserObject(innerIndent: string, u: EntryFastHy2Subscriber): string {
  const pad = `${innerIndent}  `;
  return `${innerIndent}{\n${pad}"name": ${JSON.stringify(u.hy2UserName)},\n${pad}"password": ${JSON.stringify(u.password)}\n${innerIndent}}`;
}

function spliceHy2UserObject(
  snapshot: string,
  mutation: Exclude<EntryFastJsonPatchMutation, { kind: "sync" }>,
): string | null {
  const bounds = hy2UsersBlockBounds(snapshot);
  if (!bounds) return null;
  const arrayBody = snapshot.slice(bounds.arrayStart, bounds.arrayEnd);
  const hy2UserName =
    mutation.kind === "remove"
      ? mutation.hy2UserName
      : mutation.kind === "rotate"
        ? mutation.hy2UserName
        : mutation.subscriber.hy2UserName;

  const objRe = new RegExp(
    `${bounds.innerIndent}\\{[\\s\\S]*?"name"\\s*:\\s*${JSON.stringify(hy2UserName)}[\\s\\S]*?\\}(\\s*,)?`,
    "m",
  );

  if (mutation.kind === "remove") {
    const nameNeedle = `"name": ${JSON.stringify(hy2UserName)}`;
    const nameAt = arrayBody.indexOf(nameNeedle);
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
    return snapshot.slice(0, bounds.arrayStart) + nextBody + snapshot.slice(bounds.arrayEnd);
  }

  if (mutation.kind === "rotate") {
    const nameNeedle = `"name": ${JSON.stringify(hy2UserName)}`;
    const nameAt = arrayBody.indexOf(nameNeedle);
    if (nameAt < 0) return null;
    const open = arrayBody.lastIndexOf("{", nameAt);
    const close = arrayBody.indexOf("}", nameAt);
    if (open < 0 || close < 0) return null;
    const objText = arrayBody.slice(open, close + 1);
    const pwRe = /("password"\s*:\s*)"[^"]*"/;
    if (!pwRe.test(objText)) return null;
    const newObj = objText.replace(pwRe, `$1${JSON.stringify(mutation.newPassword)}`);
    return (
      snapshot.slice(0, bounds.arrayStart) +
      arrayBody.slice(0, open) +
      newObj +
      arrayBody.slice(close + 1) +
      snapshot.slice(bounds.arrayEnd)
    );
  }

  if (mutation.kind === "add") {
    if (objRe.test(arrayBody)) return null;
    const trimmed = arrayBody.trim();
    const addition = formatHy2UserObject(bounds.innerIndent, mutation.subscriber);
    const nextBody = trimmed.length === 0 ? `\n${addition}\n${bounds.innerIndent.slice(2)}` : `${arrayBody.replace(/\s*$/, "")},\n${addition}\n${bounds.innerIndent.slice(2)}`;
    return snapshot.slice(0, bounds.arrayStart) + nextBody + snapshot.slice(bounds.arrayEnd);
  }

  return null;
}

function hy2UsersMatch(
  current: EntryFastHy2Subscriber[],
  desired: EntryFastHy2Subscriber[],
): boolean {
  if (current.length !== desired.length) return false;
  for (let i = 0; i < current.length; i++) {
    const a = current[i]!;
    const b = desired[i]!;
    if (a.hy2UserName !== b.hy2UserName || a.password !== b.password) return false;
  }
  return true;
}

export function readHy2UsersFromSnapshot(snapshot: string): EntryFastHy2Subscriber[] | null {
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(snapshot) as Record<string, unknown>;
  } catch {
    return null;
  }
  const inbounds = doc.inbounds;
  if (!Array.isArray(inbounds)) return null;
  const hy2 = inbounds.find(
    (i) =>
      i &&
      typeof i === "object" &&
      ((i as { tag?: string }).tag === "hy2-fast" || (i as { type?: string }).type === "hysteria2"),
  ) as { users?: { name?: string; password?: string }[] } | undefined;
  if (!hy2?.users) return [];
  const out: EntryFastHy2Subscriber[] = [];
  for (const u of hy2.users) {
    if (u?.name && u.password) out.push({ hy2UserName: u.name, password: u.password });
  }
  return out;
}

/**
 * Minimal hy2-fast user edits on an adopted entry fast.json snapshot.
 * Returns the original bytes when the user set already matches.
 */
export function patchEntryFastJsonHy2Users(
  snapshot: string,
  mutation: EntryFastJsonPatchMutation,
  secrets: RelayPairSecrets,
): { text: string; secrets: RelayPairSecrets; changed: boolean } {
  const current = readHy2UsersFromSnapshot(snapshot);
  if (current === null) return { text: snapshot, secrets, changed: false };

  let desired = [...current];
  const nextSecrets: RelayPairSecrets = {
    ...secrets,
    hy2EntryUserPasswords: { ...(secrets.hy2EntryUserPasswords ?? {}) },
  };

  switch (mutation.kind) {
    case "sync":
      desired = mutation.subscribers;
      break;
    case "add":
      if (!desired.some((u) => u.hy2UserName === mutation.subscriber.hy2UserName)) {
        desired.push(mutation.subscriber);
      }
      nextSecrets.hy2EntryUserPasswords[mutation.subscriber.hy2UserName] = mutation.subscriber.password;
      break;
    case "remove":
      desired = desired.filter((u) => u.hy2UserName !== mutation.hy2UserName);
      break;
    case "rotate":
      desired = desired.map((u) =>
        u.hy2UserName === mutation.hy2UserName ? { ...u, password: mutation.newPassword } : u,
      );
      nextSecrets.hy2EntryUserPasswords[mutation.hy2UserName] = mutation.newPassword;
      break;
    default: {
      const _exhaustive: never = mutation;
      return { text: snapshot, secrets, changed: false };
    }
  }

  if (hy2UsersMatch(current, desired)) {
    return { text: snapshot, secrets: nextSecrets, changed: false };
  }

  if (mutation.kind !== "sync") {
    const spliced = spliceHy2UserObject(snapshot, mutation);
    if (spliced && spliced !== snapshot) {
      for (const u of desired) {
        nextSecrets.hy2EntryUserPasswords[u.hy2UserName] = u.password;
      }
      return { text: spliced, secrets: nextSecrets, changed: true };
    }
  }

  return { text: snapshot, secrets: nextSecrets, changed: false };
}

/** @deprecated Use patchEntryFastJsonHy2Users on explicit subscriber apply only. */
export function patchEntryFastJsonForSubscribers(
  snapshot: string,
  subscribers: { token: string; disabled: boolean; hy2UserName?: string }[],
  secrets: RelayPairSecrets,
): { text: string; secrets: RelayPairSecrets } {
  const enabled = subscribers
    .filter((s) => !s.disabled)
    .map((s) => {
      const hy2UserName = s.hy2UserName ?? s.token;
      const password = secrets.hy2EntryUserPasswords?.[hy2UserName] ?? s.token;
      return { hy2UserName, password };
    });
  const r = patchEntryFastJsonHy2Users(snapshot, { kind: "sync", subscribers: enabled }, secrets);
  return { text: r.text, secrets: r.secrets };
}