import { randomSubId } from "../xui/realityKeyMaterial";
import type { PanelInboundClient } from "./relayPanelInboundBuild";
import type { RelayPairSecrets } from "./types";

const CLIENT_EMAIL_PREFIX = "vpnmgr-sub-";

export function panelEmailForSubscriber(
  sub: { token: string; displayName: string },
  secrets: RelayPairSecrets,
): string {
  const imported = secrets.panelImportedClients?.find(
    (c) =>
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
  const fromImport = secrets.panelImportedClients
    ?.filter((c) => c.uuid && c.uuid.toLowerCase() === sub.token.toLowerCase())
    .map((c) => c.inboundId);
  if (fromImport && fromImport.length > 0) return [...new Set(fromImport)];
  return fallbackInboundIds;
}

export function clientFlowForInboundKind(kind: string | undefined): string {
  if (kind === "vision-reality-tcp" || kind === "vision-reality-tls") return "xtls-rprx-vision";
  return "";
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