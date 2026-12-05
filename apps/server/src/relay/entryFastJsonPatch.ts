import type { RelayPairSecrets } from "./types";

export type EntryFastSubscriber = { token: string; disabled: boolean };

/** Patch only hy2-fast (and similar per-user) inbounds in an adopted entry fast.json snapshot. */
export function patchEntryFastJsonForSubscribers(
  snapshot: string,
  subscribers: EntryFastSubscriber[],
  secrets: RelayPairSecrets,
): { text: string; secrets: RelayPairSecrets } {
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(snapshot) as Record<string, unknown>;
  } catch {
    return { text: snapshot, secrets };
  }
  const inbounds = doc.inbounds;
  if (!Array.isArray(inbounds)) return { text: snapshot, secrets };

  const nextSecrets: RelayPairSecrets = {
    ...secrets,
    hy2EntryUserPasswords: { ...(secrets.hy2EntryUserPasswords ?? {}) },
  };

  const hy2 = inbounds.find(
    (i) =>
      i &&
      typeof i === "object" &&
      ((i as { tag?: string }).tag === "hy2-fast" || (i as { type?: string }).type === "hysteria2"),
  ) as { users?: { name?: string; password?: string }[] } | undefined;

  if (hy2) {
    const users: { name: string; password: string }[] = [];
    for (const s of subscribers) {
      if (s.disabled) continue;
      let password = nextSecrets.hy2EntryUserPasswords[s.token];
      if (!password) {
        password = s.token;
        nextSecrets.hy2EntryUserPasswords[s.token] = password;
      }
      users.push({ name: s.token, password });
    }
    hy2.users = users;
  }

  return { text: `${JSON.stringify(doc, null, 2)}\n`, secrets: nextSecrets };
}