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

function serializeHy2Users(users: EntryFastHy2Subscriber[], indent: string): string {
  if (users.length === 0) return "[]";
  const inner = indent + indent;
  const lines = users.map(
    (u) =>
      `${inner}{\n${inner}${indent}"name": ${JSON.stringify(u.hy2UserName)},\n${inner}${indent}"password": ${JSON.stringify(u.password)}\n${inner}}`,
  );
  return `[\n${lines.join(",\n")}\n${indent}]`;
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

function readHy2UsersFromSnapshot(snapshot: string): EntryFastHy2Subscriber[] | null {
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

  const usersJson = serializeHy2Users(desired, detectJsonFormat(snapshot).indent);
  const usersRe =
    /("tag"\s*:\s*"hy2-fast"[\s\S]*?"users"\s*:\s*)\[[\s\S]*?\](\s*[,}])/m;
  const altRe =
    /("type"\s*:\s*"hysteria2"[\s\S]*?"users"\s*:\s*)\[[\s\S]*?\](\s*[,}])/m;
  const re = usersRe.test(snapshot) ? usersRe : altRe;
  usersRe.lastIndex = 0;
  altRe.lastIndex = 0;
  if (!re.test(snapshot)) {
    return { text: snapshot, secrets, changed: false };
  }
  re.lastIndex = 0;
  const { endsWithNewline } = detectJsonFormat(snapshot);
  const patched = snapshot.replace(re, `$1${usersJson}$2`);
  const text = endsWithNewline ? patched : `${patched}\n`;
  for (const u of desired) {
    nextSecrets.hy2EntryUserPasswords[u.hy2UserName] = u.password;
  }
  return { text, secrets: nextSecrets, changed: true };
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