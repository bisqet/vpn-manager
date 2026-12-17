import { randomSubId } from "../xui/realityKeyMaterial";
import type { PanelInboundClient } from "./relayPanelInboundBuild";
import type { RelayPairSecrets } from "./types";

const CLIENT_EMAIL_PREFIX = "vpnmgr-sub-";

export function subscriberEmailsForPanel(
  sub: { token: string; displayName: string },
  secrets: RelayPairSecrets,
): Set<string> {
  const emails = new Set<string>();
  const fromMap = secrets.subscriberPanelEmailsByToken?.[sub.token.toLowerCase()];
  if (fromMap?.length) {
    for (const e of fromMap) emails.add(e.toLowerCase());
    return emails;
  }
  for (const row of secrets.panelImportedClients ?? []) {
    if (
      row.subscriberToken?.toLowerCase() === sub.token.toLowerCase() ||
      row.uuid?.toLowerCase() === sub.token.toLowerCase()
    ) {
      emails.add(row.email.toLowerCase());
    }
  }
  if (emails.size === 0 && sub.displayName.includes("@")) emails.add(sub.displayName.toLowerCase());
  return emails;
}

export function panelImportedRowsForSubscriber(
  sub: { token: string; displayName: string },
  secrets: RelayPairSecrets,
  opts?: { includePreviousToken?: string },
): NonNullable<RelayPairSecrets["panelImportedClients"]> {
  const tokens = new Set<string>([sub.token.toLowerCase()]);
  if (opts?.includePreviousToken) tokens.add(opts.includePreviousToken.toLowerCase());
  const emailSet = new Set<string>();
  for (const t of tokens) {
    const mapped = secrets.subscriberPanelEmailsByToken?.[t];
    if (mapped) for (const e of mapped) emailSet.add(e.toLowerCase());
  }
  const rows = secrets.panelImportedClients ?? [];
  return rows.filter((r) => {
    if (r.subscriberToken && tokens.has(r.subscriberToken.toLowerCase())) return true;
    if (r.uuid && tokens.has(r.uuid.toLowerCase())) return true;
    if (emailSet.size > 0 && emailSet.has(r.email.toLowerCase())) return true;
    return false;
  });
}

export function panelEmailsForSubscriber(
  sub: { token: string; displayName: string },
  secrets: RelayPairSecrets,
  opts?: { includePreviousToken?: string },
): string[] {
  const imported = panelImportedRowsForSubscriber(sub, secrets, opts);
  const emails = new Set<string>(imported.map((r) => r.email).filter(Boolean));
  if (emails.size === 0) emails.add(panelEmailForSubscriber(sub, secrets));
  return [...emails];
}

export function legacyPanelEmailForInbound(
  sub: { token: string; displayName: string },
  adopt: { catalogTag: string; existingInboundTag: string; existingInboundId: number },
  secrets: RelayPairSecrets,
): string {
  const imported = panelImportedRowsForSubscriber(sub, secrets).find(
    (r) => r.inboundId === adopt.existingInboundId,
  );
  if (imported?.email) return imported.email;
  const tag = adopt.existingInboundTag || adopt.catalogTag;
  const slug = tag.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 24);
  return `${CLIENT_EMAIL_PREFIX}${sub.token.slice(0, 12)}-${slug}@relay.local`;
}

export function appendPanelImportedClientsForSubscriber(
  secrets: RelayPairSecrets,
  subscriberToken: string,
  created: NonNullable<RelayPairSecrets["panelImportedClients"]>,
): RelayPairSecrets {
  const tokenLc = subscriberToken.toLowerCase();
  const existing = secrets.panelImportedClients ?? [];
  const seen = new Set(existing.map((r) => `${r.inboundId}:${r.email.toLowerCase()}`));
  const merged = [...existing];
  for (const row of created) {
    const key = `${row.inboundId}:${row.email.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({ ...row, subscriberToken: row.subscriberToken ?? subscriberToken, uuid: row.uuid ?? subscriberToken });
  }
  const emailsByToken = { ...(secrets.subscriberPanelEmailsByToken ?? {}) };
  const prior = new Set((emailsByToken[tokenLc] ?? []).map((e) => e.toLowerCase()));
  for (const row of created) prior.add(row.email.toLowerCase());
  emailsByToken[tokenLc] = [...prior].map((e) => {
    const orig = created.find((r) => r.email.toLowerCase() === e)?.email;
    return orig ?? e;
  });
  return { ...secrets, panelImportedClients: merged, subscriberPanelEmailsByToken: emailsByToken };
}

export function inboundIdsForImportedSubscriber(
  sub: { token: string; displayName?: string },
  secrets: RelayPairSecrets,
): number[] {
  const rows = panelImportedRowsForSubscriber(
    { token: sub.token, displayName: sub.displayName ?? "" },
    secrets,
  );
  return [...new Set(rows.map((c) => c.inboundId))];
}

export function inboundIdsForNewSubscriber(
  config: { adoption?: { subscriberDefaultPanelInboundTags?: string[]; panelInboundAdoptions?: { catalogTag: string; existingInboundId: number }[] } },
): number[] {
  const tags = config.adoption?.subscriberDefaultPanelInboundTags ?? [];
  const adoptions = config.adoption?.panelInboundAdoptions ?? [];
  if (tags.length === 0) return [];
  return adoptions.filter((a) => tags.includes(a.catalogTag)).map((a) => a.existingInboundId);
}

export function rotatePanelImportedClientTokens(
  secrets: RelayPairSecrets,
  previousToken: string,
  newToken: string,
): RelayPairSecrets {
  const prev = previousToken.toLowerCase();
  const next = newToken.toLowerCase();
  const rows = secrets.panelImportedClients;
  const prevEmails = new Set(
    (secrets.subscriberPanelEmailsByToken?.[prev] ?? []).map((e) => e.toLowerCase()),
  );
  const emailsByToken = { ...(secrets.subscriberPanelEmailsByToken ?? {}) };
  if (emailsByToken[prev]) {
    emailsByToken[next] = emailsByToken[prev]!;
    delete emailsByToken[prev];
  }
  if (!rows?.length) return { ...secrets, subscriberPanelEmailsByToken: emailsByToken };
  return {
    ...secrets,
    subscriberPanelEmailsByToken: emailsByToken,
    panelImportedClients: rows.map((r) => {
      const owned =
        r.subscriberToken?.toLowerCase() === prev ||
        r.uuid?.toLowerCase() === prev ||
        prevEmails.has(r.email.toLowerCase());
      if (!owned) return r;
      return { ...r, uuid: newToken, subscriberToken: newToken };
    }),
  };
}

export function panelEmailForSubscriber(
  sub: { token: string; displayName: string },
  secrets: RelayPairSecrets,
): string {
  const imported = secrets.panelImportedClients?.find(
    (c) =>
      c.subscriberToken?.toLowerCase() === sub.token.toLowerCase() ||
      (c.uuid && c.uuid.toLowerCase() === sub.token.toLowerCase()) ||
      c.email === sub.displayName ||
      c.email.startsWith(`${CLIENT_EMAIL_PREFIX}${sub.token.slice(0, 20)}`),
  );
  if (imported?.email) return imported.email;
  if (sub.displayName.includes("@")) return sub.displayName;
  return `${CLIENT_EMAIL_PREFIX}${sub.token.slice(0, 20)}@relay.local`;
}

export function inboundIdsForSubscriber(
  sub: { token: string; displayName: string },
  secrets: RelayPairSecrets,
  fallbackInboundIds: number[],
): number[] {
  const fromImport = inboundIdsForImportedSubscriber(sub, secrets);
  if (fromImport.length > 0) return fromImport;
  return fallbackInboundIds;
}

export function clientFlowForInboundKind(kind: string | undefined): string {
  if (kind === "vision-reality-tcp" || kind === "vision-reality-tls") return "xtls-rprx-vision";
  return "";
}

export function flowFromInboundSettingsClients(
  settingsObj: { clients?: unknown },
  fallback: string,
): string {
  const clients = Array.isArray(settingsObj.clients) ? settingsObj.clients : [];
  for (const c of clients) {
    if (!c || typeof c !== "object") continue;
    const flow = (c as { flow?: unknown }).flow;
    if (typeof flow === "string" && flow !== "") return flow;
  }
  return fallback;
}

export function subscriberToPanelClients(subscribers: {
  token: string;
  displayName: string;
  disabled: boolean;
}): PanelInboundClient[] {
  return subscribers
    .filter((s) => !s.disabled)
    .map((s) => ({
      id: normalizeVlessUuid(s.token),
      email: `${CLIENT_EMAIL_PREFIX}${s.token.slice(0, 20)}@relay.local`,
      flow: "xtls-rprx-vision",
      subId: randomSubId(16),
      enable: true,
    }));
}

export function normalizeVlessUuid(token: string): string {
  const uuidRe =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (uuidRe.test(token)) return token;
  const hex = Buffer.from(token, "utf8").toString("hex").padEnd(32, "0").slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

type XuiClient = {
  id?: string;
  email?: string;
  enable?: boolean;
  subId?: string;
  flow?: string;
};

export function parseInboundClients(settingsJson: string | undefined): XuiClient[] {
  if (!settingsJson) return [];
  try {
    const parsed = JSON.parse(settingsJson) as { clients?: unknown };
    if (!Array.isArray(parsed.clients)) return [];
    return parsed.clients.filter((c): c is XuiClient => c !== null && typeof c === "object");
  } catch {
    return [];
  }
}

/** Keep foreign clients; replace vpnmgr-managed rows by email prefix. */
export function mergeInboundClients(
  existingSettingsJson: string | undefined,
  desired: PanelInboundClient[],
): PanelInboundClient[] {
  const existing = parseInboundClients(existingSettingsJson);
  const foreign = existing.filter(
    (c) => typeof c.email === "string" && !c.email.startsWith(CLIENT_EMAIL_PREFIX),
  );
  const foreignPanel: PanelInboundClient[] = foreign
    .filter((c) => typeof c.id === "string" && typeof c.email === "string")
    .map((c) => ({
      id: c.id!,
      email: c.email!,
      flow: c.flow,
      subId: typeof c.subId === "string" ? c.subId : randomSubId(16),
      enable: c.enable !== false,
    }));
  return [...foreignPanel, ...desired];
}

export function parseStreamSettings(json: string | undefined): Record<string, unknown> | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json) as unknown;
    return v !== null && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function preserveRealityPrivateKey(
  desiredStreamJson: string,
  existingStreamJson: string | undefined,
): string {
  if (!existingStreamJson) return desiredStreamJson;
  try {
    const desired = JSON.parse(desiredStreamJson) as Record<string, unknown>;
    const existing = JSON.parse(existingStreamJson) as Record<string, unknown>;
    const dRs = desired.realitySettings as Record<string, unknown> | undefined;
    const eRs = existing.realitySettings as Record<string, unknown> | undefined;
    if (dRs && eRs && typeof eRs.privateKey === "string" && eRs.privateKey !== "") {
      dRs.privateKey = eRs.privateKey;
      const eSet = eRs.settings as Record<string, unknown> | undefined;
      const dSet = dRs.settings as Record<string, unknown> | undefined;
      if (eSet && dSet && typeof eSet.publicKey === "string") {
        dSet.publicKey = eSet.publicKey;
      }
      if (Array.isArray(eRs.shortIds) && eRs.shortIds.length > 0) {
        dRs.shortIds = eRs.shortIds;
      }
    }
    return JSON.stringify(desired);
  } catch {
    return desiredStreamJson;
  }
}