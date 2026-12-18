import { readHy2UsersFromSnapshot } from "./entryFastJsonPatch";
import { hy2UserpassLineBounds } from "./relayHy2SidecarPatch";
import { panelImportedRowsForSubscriber } from "./relayPanelClientMerge";
import {
  credentialReplacePairs,
  type CredentialReplacePair,
} from "./relaySubscriberCredentialSubstitute";
import { hy2UserNameForRow } from "./relaySubscriberDesired";
import { tuicIdentityForSubscriber } from "./relayTuicSidecarPatch";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

function parseHy2UserpassYamlValue(rawVal: string, hy2UserName: string): string {
  let val = rawVal.trim();
  try {
    const parsed = JSON.parse(val) as unknown;
    if (typeof parsed === "string") val = parsed;
  } catch {
    val = val.replace(/^["']|["']$/g, "");
  }
  const prefix = `${hy2UserName}:`;
  if (val.startsWith(prefix)) {
    return val.slice(prefix.length);
  }
  return val;
}

function hy2PasswordFromYaml(raw: string, hy2UserName: string): string | null {
  const bounds = hy2UserpassLineBounds(raw);
  if (!bounds) return null;
  const body = raw.slice(bounds.bodyStart, bounds.bodyEnd);
  for (const line of body.split("\n")) {
    if (!line.trim() || !line.includes(":")) continue;
    const trimmed = line.trim();
    if (!trimmed.startsWith(`${hy2UserName}:`) && !trimmed.startsWith(`"${hy2UserName}":`)) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const rawVal = line.slice(colon + 1).trim();
    const password = parseHy2UserpassYamlValue(rawVal, hy2UserName);
    return password || null;
  }
  return null;
}

function sidecarPath(config: RelayPairConfig | undefined, slot: "hy2" | "hy2b" | "tuic"): string | undefined {
  return config?.adoption?.sidecarAdoptions?.find((a) => a.slot === slot)?.hostConfigPath;
}

/** Hy2 rotate `from` must not be `name:secret` → bare newToken (drops the username in hy2 URLs). */
export function hy2RotateCredentialFrom(raw: string, hy2UserName: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  const prefix = `${hy2UserName}:`;
  if (trimmed.startsWith(prefix)) {
    return trimmed.slice(prefix.length);
  }
  const colon = trimmed.indexOf(":");
  if (colon > 0 && colon < trimmed.length - 1) {
    return trimmed.slice(colon + 1);
  }
  return trimmed;
}

function pushHy2Password(
  push: (from: string, to: string) => void,
  raw: string | undefined,
  hy2UserName: string,
  newToken: string,
) {
  if (!raw?.trim()) return;
  const from = hy2RotateCredentialFrom(raw, hy2UserName);
  push(from, newToken);
}

export function collectRotateCredentialPairs(opts: {
  previousToken: string;
  newToken: string;
  displayName: string;
  secrets: RelayPairSecrets;
  config?: RelayPairConfig;
  onHostFiles?: Record<string, string>;
  preRotatePanelClientIds?: string[];
}): CredentialReplacePair[] {
  const extra: CredentialReplacePair[] = [];

  const hy2Name = hy2UserNameForRow(
    { display_name: opts.displayName, token: opts.newToken },
    opts.secrets,
    { previousToken: opts.previousToken },
  );

  const pushPlain = (from: string, to: string) => {
    if (from && from !== to) extra.push({ from, to });
  };

  if (opts.preRotatePanelClientIds?.length) {
    for (const id of opts.preRotatePanelClientIds) pushPlain(id, opts.newToken);
  } else {
    const imported = panelImportedRowsForSubscriber(
      { token: opts.newToken, displayName: opts.displayName },
      opts.secrets,
      { includePreviousToken: opts.previousToken },
    );
    for (const row of imported) {
      if (row.uuid) pushPlain(row.uuid, opts.newToken);
    }
  }

  const oldHy2 = opts.secrets.hy2EntryUserPasswords?.[hy2Name];
  if (oldHy2?.trim()) {
    pushHy2Password(pushPlain, oldHy2, hy2Name, opts.newToken);
  } else {
    pushPlain(opts.previousToken, opts.newToken);
  }

  const files = opts.onHostFiles ?? {};
  const fastRaw =
    files["/etc/vpn-relay/fast.json"] ?? opts.secrets.entryFastJsonSnapshot ?? "";
  if (fastRaw.trim()) {
    const users = readHy2UsersFromSnapshot(fastRaw);
    const entry = users?.find((u) => u.hy2UserName === hy2Name);
    if (entry?.password) pushHy2Password(pushPlain, entry.password, hy2Name, opts.newToken);
  }

  const inboundUsers = (
    opts.secrets.entryHy2FastInbound as { users?: { name?: string; password?: string }[] } | undefined
  )?.users;
  if (Array.isArray(inboundUsers)) {
    for (const u of inboundUsers) {
      if (u.name === hy2Name && u.password) {
        pushHy2Password(pushPlain, u.password, hy2Name, opts.newToken);
      }
    }
  }

  for (const slot of ["hy2", "hy2b"] as const) {
    const path = sidecarPath(opts.config, slot);
    if (!path) continue;
    const raw = files[path];
    if (!raw?.trim()) continue;
    const pw = hy2PasswordFromYaml(raw, hy2Name);
    if (pw) pushHy2Password(pushPlain, pw, hy2Name, opts.newToken);
  }

  const tuicPath = sidecarPath(opts.config, "tuic");
  const tuicRaw = tuicPath ? files[tuicPath] : undefined;
  if (tuicRaw?.trim()) {
    const identity = tuicIdentityForSubscriber(
      { display_name: opts.displayName, token: opts.newToken },
      tuicRaw,
      opts.previousToken,
    );
    try {
      const doc = JSON.parse(tuicRaw) as { inbounds?: { users?: { name?: string; uuid?: string; password?: string }[] }[] };
      const list = doc.inbounds?.[0]?.users;
      const match = Array.isArray(list)
        ? list.find(
            (u) =>
              u.name === identity ||
              u.uuid === opts.previousToken ||
              u.password === opts.previousToken ||
              u.uuid === opts.newToken,
          )
        : undefined;
      if (match?.uuid) pushPlain(match.uuid, opts.newToken);
      if (match?.password && match.password !== match.uuid) pushPlain(match.password, opts.newToken);
    } catch {
      /* ignore */
    }
  }

  return credentialReplacePairs(opts.previousToken, opts.newToken, extra);
}

export function v3PanelEmailForFlowGroup(baseEmail: string, flow: string, groupIndex: number): string {
  if (groupIndex === 0) return baseEmail;
  const at = baseEmail.lastIndexOf("@");
  const local = at >= 0 ? baseEmail.slice(0, at) : baseEmail;
  const domain = at >= 0 ? baseEmail.slice(at + 1) : "relay.local";
  const slug =
    flow.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || `g${groupIndex}`;
  return `${local}-${slug}@${domain}`;
}