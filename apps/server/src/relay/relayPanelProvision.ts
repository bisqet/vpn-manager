import { generateRealityClientMaterial, randomSubId } from "../xui/realityKeyMaterial";
import { fetchInboundUsedPorts, type PanelJson, PanelRequestError } from "../xui/provisionChainClientAccess";
import { loginCookie, readPanelJson, requireSuccess } from "../xui/panelLoginCookie";
import { fetchInboundRowByTag, updatePanelInbound } from "../xui/panelInboundDelete";
import {
  fetchPanelXrayBundle,
  restartPanelXrayService,
  updatePanelXraySetting,
} from "../xui/panelXrayClient";
import { patchXrayServerRuexit, type XrayTemplate } from "./xrayRuexitPatch";
import { buildRelayPanelInboundBody, panelRealityFromBootstrap } from "./relayPanelInboundBuild";
import {
  clientFlowForInboundKind,
  flowFromInboundSettingsClients,
  mergeInboundClients,
  parseInboundClients,
  parseStreamSettings,
  preserveRealityPrivateKey,
  subscriberToPanelClients,
} from "./relayPanelClientMerge";
import {
  addPanelSubscriberClient,
  delPanelSubscriberClient,
  resolvePanelClientApiMode,
  updatePanelSubscriberClient,
} from "../xui/panelClientApi";
import {
  appendPanelImportedClientsForSubscriber,
  inboundIdsForImportedSubscriber,
  inboundIdsForNewSubscriber,
  legacyPanelEmailForInbound,
  panelEmailsForSubscriber,
  panelImportedRowsForSubscriber,
  rotatePanelImportedClientTokens,
} from "./relayPanelClientMerge";
import { v3PanelEmailForFlowGroup } from "./relaySubscriberRotateCredentials";
import type { PanelMutationLedgerEntry } from "../xui/panelClientCompensate";
import type { RelaySubscriberMutation } from "./relaySubscriberDesired";
import { relayExitPanelInboundCatalog } from "./relayPanelInboundCatalog";
import type { RelayRenderContext } from "./relayRenderContext";
import {
  resolveSni443PurposeSnis,
  sni443PurposeForPanelInboundKind,
} from "./sni443/sni443PurposeSnis";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import type { Database } from "bun:sqlite";

export type RelaySubscriberForPanel = {
  token: string;
  displayName: string;
  disabled: boolean;
};

export { relayExitPanelInboundCatalog } from "./relayPanelInboundCatalog";

async function addInbound(input: {
  base: string;
  cookieHeader: string;
  inboundBody: Record<string, unknown>;
  fetchFn: typeof fetch;
}): Promise<PanelJson> {
  const addUrl = new URL("panel/api/inbounds/add", input.base).href;
  const addResponse = await input.fetchFn(addUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      cookie: input.cookieHeader,
    },
    body: JSON.stringify(input.inboundBody),
  });
  const addJson = await readPanelJson(addResponse);
  requireSuccess(addJson, "add inbound failed");
  return addJson;
}

function streamJsonStable(obj: Record<string, unknown> | null): string {
  return obj ? JSON.stringify(obj) : "";
}

function inboundNeedsUpdate(
  existing: Record<string, unknown>,
  desired: Record<string, unknown>,
): boolean {
  const portRaw = existing.port;
  const port =
    typeof portRaw === "number" ? portRaw : typeof portRaw === "string" ? Number(portRaw) : NaN;
  if (Number.isFinite(port) && port !== desired.port) return true;
  const existingStream = parseStreamSettings(
    typeof existing.streamSettings === "string" ? existing.streamSettings : undefined,
  );
  const desiredStream = parseStreamSettings(
    typeof desired.streamSettings === "string" ? desired.streamSettings : undefined,
  );
  if (streamJsonStable(existingStream) !== streamJsonStable(desiredStream)) return true;
  if (existing.settings !== desired.settings) return true;
  return false;
}

export async function provisionRelayExitPanel(input: {
  panelBaseUrl: string;
  adminUsername: string;
  adminPassword: string;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  subscribers?: RelaySubscriberForPanel[];
  fetchFn?: typeof fetch;
  renderCtx?: RelayRenderContext;
  db?: Database;
  pairId?: number;
}): Promise<{ ensuredInbounds: string[]; secrets: RelayPairSecrets }> {
  const fetchFn = input.fetchFn ?? fetch;
  const secrets: RelayPairSecrets = {
    ...input.secrets,
    panelRealityByTag: { ...(input.secrets.panelRealityByTag ?? {}) },
  };
  const desiredClients = subscriberToPanelClients(input.subscribers ?? []);
  const tlsName = input.config.exitAddresses.tlsName ?? "relay.example";
  const catalog = relayExitPanelInboundCatalog(input.config);
  const purposeSnis = input.config.sni443?.enabled
    ? resolveSni443PurposeSnis(input.config, {
        ctx: input.renderCtx,
        db: input.db,
        pairId: input.pairId,
      })
    : null;

  const realitySniForKind = (kind: (typeof catalog)[number]["kind"]) => {
    if (!purposeSnis) return undefined;
    const purpose = sni443PurposeForPanelInboundKind(kind);
    return purpose ? purposeSnis[purpose] : undefined;
  };

  const { base, cookieHeader } = await loginCookie({
    panelBaseUrl: input.panelBaseUrl,
    adminUsername: input.adminUsername,
    adminPassword: input.adminPassword,
    fetchFn,
  });

  const adoptedPair = Boolean(input.config.adoption?.panelInboundAdoptions?.length);
  if (!adoptedPair) {
    const bundle = await fetchPanelXrayBundle({ panelBaseUrl: base, cookieHeader, fetchFn });
    const template = JSON.parse(bundle.xraySettingText) as XrayTemplate;
    const patched = patchXrayServerRuexit(template, input.secrets.ssRuexitPassword);
    await updatePanelXraySetting({
      panelBaseUrl: base,
      cookieHeader,
      xraySettingText: JSON.stringify(patched),
      outboundTestUrl: bundle.outboundTestUrl,
      fetchFn,
    });
  }

  const usedPorts = await fetchInboundUsedPorts({ panelApiBase: base, cookieHeader, fetchFn });
  const ensured: string[] = [];

  for (const spec of catalog) {
    let material = secrets.panelRealityByTag?.[spec.tag];
    if (!material) {
      const boot = await generateRealityClientMaterial();
      material = panelRealityFromBootstrap({
        realityPrivateKeyB64: boot.realityPrivateKeyB64,
        realityPublicKeyB64: boot.realityPublicKeyB64,
        shortId: boot.shortId,
      });
      secrets.panelRealityByTag![spec.tag] = material;
    }

    const mergedClients = mergeInboundClients(undefined, desiredClients);
    const desiredBody = buildRelayPanelInboundBody({
      tag: spec.tag,
      port: spec.port,
      remark: spec.remark,
      kind: spec.kind,
      tlsName,
      material,
      clients: mergedClients,
      realityExtraSni: realitySniForKind(spec.kind),
    });

    const inboundAdopt = input.config.adoption?.panelInboundAdoptions?.find((a) => a.catalogTag === spec.tag);
    const lookupTag = inboundAdopt?.existingInboundTag ?? spec.tag;
    const existingRow = await fetchInboundRowByTag({
      panelApiBase: base,
      cookieHeader,
      inboundTag: lookupTag,
      fetchFn,
    });

    if (existingRow != null) {
      const mergedForExisting = mergeInboundClients(
        typeof existingRow.settings === "string" ? existingRow.settings : undefined,
        desiredClients,
      );
      const reconciled = buildRelayPanelInboundBody({
        tag: spec.tag,
        port: spec.port,
        remark: spec.remark,
        kind: spec.kind,
        tlsName,
        material,
        clients: mergedForExisting,
        realityExtraSni: realitySniForKind(spec.kind),
      });
      reconciled.streamSettings = preserveRealityPrivateKey(
        reconciled.streamSettings as string,
        typeof existingRow.streamSettings === "string" ? existingRow.streamSettings : undefined,
      );
      reconciled.settings = JSON.stringify({
        ...JSON.parse(reconciled.settings as string),
        clients: mergedForExisting.map((c) => ({
          id: c.id,
          flow: c.flow,
          email: c.email,
          limitIp: 0,
          totalGB: 0,
          expiryTime: 0,
          enable: c.enable,
          tgId: 0,
          subId: c.subId,
          comment: "",
          reset: 0,
        })),
      });
      if (inboundNeedsUpdate(existingRow, reconciled)) {
        await updatePanelInbound({
          panelApiBase: base,
          cookieHeader,
          inbound: { ...existingRow, ...reconciled, id: existingRow.id },
          fetchFn,
        });
      }
      ensured.push(spec.tag);
      continue;
    }

    if (usedPorts.has(spec.port)) {
      const portAdopt =
        inboundAdopt ??
        input.config.adoption?.panelInboundAdoptions?.find((a) => a.port === spec.port);
      if (portAdopt) {
        const adoptedRow = await fetchInboundRowByTag({
          panelApiBase: base,
          cookieHeader,
          inboundTag: portAdopt.existingInboundTag,
          fetchFn,
        });
        if (adoptedRow != null) {
          ensured.push(spec.tag);
          continue;
        }
      }
      throw new PanelRequestError(`port ${spec.port} in use but tag ${spec.tag} missing`);
    }
    if (adoptedPair) {
      ensured.push(spec.tag);
      continue;
    }
    await addInbound({ base, cookieHeader, inboundBody: desiredBody, fetchFn });
    usedPorts.add(spec.port);
    ensured.push(spec.tag);
  }

  if (!adoptedPair) {
    await restartPanelXrayService({ panelBaseUrl: base, cookieHeader, fetchFn });
  }
  return { ensuredInbounds: ensured, secrets };
}

function parseInboundSettingsObject(settings: string | undefined): Record<string, unknown> {
  if (!settings?.trim()) return { clients: [] };
  try {
    const parsed = JSON.parse(settings) as unknown;
    if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
  } catch {
    /* ignore */
  }
  return { clients: [] };
}

type PanelClientRow = Record<string, unknown> & {
  id?: number | string;
  email?: string;
};

function findClientByEmail(clients: PanelClientRow[], email: string): PanelClientRow | undefined {
  return clients.find((c) => c.email === email);
}

/** Adopted pairs: per-client panel API; preserve inbound settings and foreign clients. */
export async function syncRelayExitPanelSubscribers(input: {
  panelBaseUrl: string;
  adminUsername: string;
  adminPassword: string;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  subscribers: RelaySubscriberForPanel[];
  target: RelaySubscriberForPanel;
  mutation: RelaySubscriberMutation;
  fetchFn?: typeof fetch;
  ledger?: PanelMutationLedgerEntry[];
}): Promise<{
  changed: boolean;
  secrets: RelayPairSecrets;
  ledger: PanelMutationLedgerEntry[];
  preRotatePanelClientIds?: string[];
}> {
  const fetchFn = input.fetchFn ?? fetch;
  const adoptions = input.config.adoption?.panelInboundAdoptions ?? [];
  if (adoptions.length === 0) return { changed: false, secrets: input.secrets, ledger: [] };

  const { base, cookieHeader } = await loginCookie({
    panelBaseUrl: input.panelBaseUrl,
    adminUsername: input.adminUsername,
    adminPassword: input.adminPassword,
    fetchFn,
  });

  const apiMode = await resolvePanelClientApiMode({ panelApiBase: base, cookieHeader, fetchFn });
  const mutation = input.mutation;
  const subscriber = input.target;
  let secrets = input.secrets;
  let changed = false;
  let preRotatePanelClientIds: string[] | undefined;
  const ledger: PanelMutationLedgerEntry[] = input.ledger ?? [];
  const recordLedger = (entry: PanelMutationLedgerEntry) => {
    ledger.push(entry);
  };

  const catalog = relayExitPanelInboundCatalog(input.config);

  const targetInboundIds = (s: RelaySubscriberForPanel): number[] => {
    const imported = inboundIdsForImportedSubscriber(s, secrets);
    if (imported.length > 0) return imported;
    const narrowed = inboundIdsForNewSubscriber(input.config);
    if (narrowed.length > 0) return narrowed;
    if (mutation.kind === "add") {
      throw new Error(
        "no default subscriber panel inbounds configured (subscriberDefaultPanelInboundTags empty); refusing add to all adopted inbounds",
      );
    }
    return [];
  };

  const rotatePrevToken = mutation.kind === "rotate" ? mutation.previousToken : undefined;

  const flowForAdopt = (catalogTag: string) => {
    const spec = catalog.find((c) => c.tag === catalogTag);
    return clientFlowForInboundKind(spec?.kind);
  };

  const importedRows = panelImportedRowsForSubscriber(subscriber, secrets, {
    includePreviousToken: rotatePrevToken,
  });

  if (mutation.kind === "add" && !subscriber.disabled) {
    const inboundIds = targetInboundIds(subscriber);
    const activeAdoptions = adoptions.filter((a) => inboundIds.includes(a.existingInboundId));
    const createdRows: NonNullable<RelayPairSecrets["panelImportedClients"]> = [];
    if (apiMode === "v3") {
      const email = panelEmailsForSubscriber(subscriber, secrets)[0]!;
      const inboundFlowGroups = new Map<string, number[]>();
      for (const inboundId of inboundIds) {
        const adopt = activeAdoptions.find((a) => a.existingInboundId === inboundId);
        const catalogTag = adopt?.catalogTag ?? "";
        const fallbackFlow = flowForAdopt(catalogTag);
        let flow = fallbackFlow;
        if (adopt) {
          const row = await fetchInboundRowByTag({
            panelApiBase: base,
            cookieHeader,
            inboundTag: adopt.existingInboundTag,
            fetchFn,
          });
          const settingsObj = parseInboundSettingsObject(
            typeof row?.settings === "string" ? row.settings : undefined,
          );
          flow = flowFromInboundSettingsClients(settingsObj, fallbackFlow);
        }
        const ids = inboundFlowGroups.get(flow) ?? [];
        ids.push(inboundId);
        inboundFlowGroups.set(flow, ids);
      }
      let flowGroupIndex = 0;
      const multiFlow = inboundFlowGroups.size > 1;
      for (const [flow, groupedInboundIds] of inboundFlowGroups) {
        const groupEmail = multiFlow
          ? v3PanelEmailForFlowGroup(email, flow, flowGroupIndex)
          : email;
        flowGroupIndex += 1;
        const newClient = {
          id: subscriber.token,
          email: groupEmail,
          enable: true,
          flow,
          limitIp: 0,
          totalGB: 0,
          expiryTime: 0,
          tgId: 0,
          subId: randomSubId(16),
          comment: "",
          reset: 0,
        };
        await addPanelSubscriberClient({
          panelApiBase: base,
          cookieHeader,
          mode: apiMode,
          inboundId: groupedInboundIds[0] ?? activeAdoptions[0]?.existingInboundId ?? 1,
          inboundIds: groupedInboundIds,
          client: newClient,
          fetchFn,
        });
        recordLedger({
          op: "add",
          mode: apiMode,
          inboundId: groupedInboundIds[0] ?? 1,
          inboundIds: groupedInboundIds,
          email: groupEmail,
          client: newClient,
        });
        for (const inboundId of groupedInboundIds) {
          createdRows.push({
            email: groupEmail,
            inboundId,
            enable: true,
            uuid: subscriber.token,
            subscriberToken: subscriber.token,
          });
        }
        changed = true;
      }
    } else {
      for (const adopt of activeAdoptions) {
        const email = legacyPanelEmailForInbound(subscriber, adopt, secrets);
        const row = await fetchInboundRowByTag({
          panelApiBase: base,
          cookieHeader,
          inboundTag: adopt.existingInboundTag,
          fetchFn,
        });
        if (!row?.id) continue;
        const settingsObj = parseInboundSettingsObject(
          typeof row.settings === "string" ? row.settings : undefined,
        );
        const clients = Array.isArray(settingsObj.clients) ? (settingsObj.clients as PanelClientRow[]) : [];
        if (findClientByEmail(clients, email)) continue;
        const flow = flowForAdopt(adopt.catalogTag);
        const newClient = {
          id: subscriber.token,
          email,
          enable: true,
          flow,
          limitIp: 0,
          totalGB: 0,
          expiryTime: 0,
          tgId: 0,
          subId: randomSubId(16),
          comment: "",
          reset: 0,
        };
        await addPanelSubscriberClient({
          panelApiBase: base,
          cookieHeader,
          mode: apiMode,
          inboundId: adopt.existingInboundId,
          inboundIds: [adopt.existingInboundId],
          client: newClient,
          fetchFn,
        });
        recordLedger({
          op: "add",
          mode: apiMode,
          inboundId: adopt.existingInboundId,
          inboundIds: [adopt.existingInboundId],
          email,
          client: newClient,
        });
        createdRows.push({
          email,
          inboundId: adopt.existingInboundId,
          enable: true,
          uuid: subscriber.token,
          subscriberToken: subscriber.token,
        });
        changed = true;
      }
    }
    if (createdRows.length > 0) {
      secrets = appendPanelImportedClientsForSubscriber(secrets, subscriber.token, createdRows);
    }
  } else if (mutation.kind === "remove") {
    const seenEmailInbound = new Set<string>();
    for (const imp of importedRows) {
      const key = `${imp.inboundId}:${imp.email}`;
      if (seenEmailInbound.has(key)) continue;
      seenEmailInbound.add(key);
      const row = await fetchInboundRowByTag({
        panelApiBase: base,
        cookieHeader,
        inboundTag:
          adoptions.find((a) => a.existingInboundId === imp.inboundId)?.existingInboundTag ??
          adoptTagForInbound(adoptions, imp.inboundId),
        fetchFn,
      });
      if (!row?.id) continue;
      const settingsObj = parseInboundSettingsObject(
        typeof row.settings === "string" ? row.settings : undefined,
      );
      const clients = Array.isArray(settingsObj.clients) ? (settingsObj.clients as PanelClientRow[]) : [];
      const existing = findClientByEmail(clients, imp.email);
      if (existing?.id === undefined || existing.id === "") continue;
      await delPanelSubscriberClient({
        panelApiBase: base,
        cookieHeader,
        mode: apiMode,
        inboundId: imp.inboundId,
        clientId: existing.id,
        email: imp.email,
        fetchFn,
      });
      recordLedger({
        op: "del",
        mode: apiMode,
        inboundId: imp.inboundId,
        inboundIds: [imp.inboundId],
        email: imp.email,
        clientId: existing.id,
        deletedClient: { ...existing },
      });
      changed = true;
    }
  } else if (mutation.kind === "rotate" && rotatePrevToken) {
    const preRotateIds: string[] = [];
    const notePreRotateId = (id: unknown) => {
      const s = String(id ?? "").trim();
      if (s && s !== subscriber.token) preRotateIds.push(s);
    };
    for (const imp of importedRows) {
      notePreRotateId(imp.uuid);
    }
    for (const imp of importedRows) {
      const row = await fetchInboundRowByTag({
        panelApiBase: base,
        cookieHeader,
        inboundTag:
          adoptions.find((a) => a.existingInboundId === imp.inboundId)?.existingInboundTag ??
          adoptTagForInbound(adoptions, imp.inboundId),
        fetchFn,
      });
      if (!row?.id) continue;
      const settingsObj = parseInboundSettingsObject(
        typeof row.settings === "string" ? row.settings : undefined,
      );
      const clients = Array.isArray(settingsObj.clients) ? (settingsObj.clients as PanelClientRow[]) : [];
      const existing = findClientByEmail(clients, imp.email);
      if (existing?.id === undefined || existing.id === "") continue;
      notePreRotateId(existing.id);
      const previousClient = JSON.parse(JSON.stringify(existing)) as Record<string, unknown>;
      const updated: Record<string, unknown> = { ...existing, email: imp.email };
      if (apiMode === "v3") {
        updated.id = subscriber.token;
      } else {
        if ("id" in updated) updated.id = subscriber.token;
        if ("password" in updated) updated.password = subscriber.token;
      }
      await updatePanelSubscriberClient({
        panelApiBase: base,
        cookieHeader,
        mode: apiMode,
        inboundId: imp.inboundId,
        clientId: existing.id,
        email: imp.email,
        client: updated,
        fetchFn,
      });
      const ledgerClientId = String(updated.id ?? existing.id);
      recordLedger({
        op: "update",
        mode: apiMode,
        inboundId: imp.inboundId,
        email: imp.email,
        clientId: ledgerClientId,
        previousClient,
      });
      changed = true;
    }
    secrets = rotatePanelImportedClientTokens(secrets, rotatePrevToken, subscriber.token);
    preRotatePanelClientIds = preRotateIds;
  } else if (mutation.kind === "disable") {
    for (const imp of importedRows) {
      const row = await fetchInboundRowByTag({
        panelApiBase: base,
        cookieHeader,
        inboundTag:
          adoptions.find((a) => a.existingInboundId === imp.inboundId)?.existingInboundTag ??
          adoptTagForInbound(adoptions, imp.inboundId),
        fetchFn,
      });
      if (!row?.id) continue;
      const settingsObj = parseInboundSettingsObject(
        typeof row.settings === "string" ? row.settings : undefined,
      );
      const clients = Array.isArray(settingsObj.clients) ? (settingsObj.clients as PanelClientRow[]) : [];
      const existing = findClientByEmail(clients, imp.email);
      if (existing?.id === undefined || existing.id === "") continue;
      const enable = mutation.enabled;
      if (existing.enable === enable) continue;
      const updated = { ...existing, enable };
      await updatePanelSubscriberClient({
        panelApiBase: base,
        cookieHeader,
        mode: apiMode,
        inboundId: imp.inboundId,
        clientId: existing.id,
        email: imp.email,
        client: updated,
        fetchFn,
      });
      recordLedger({
        op: "update",
        mode: apiMode,
        inboundId: imp.inboundId,
        email: imp.email,
        clientId: existing.id,
        previousClient: { ...existing },
      });
      changed = true;
    }
  }

  if (changed) {
    await restartPanelXrayService({ panelBaseUrl: base, cookieHeader, fetchFn });
  }
  return { changed, secrets, ledger, preRotatePanelClientIds };
}

function adoptTagForInbound(
  adoptions: { existingInboundId: number; existingInboundTag: string }[],
  inboundId: number,
): string {
  return adoptions.find((a) => a.existingInboundId === inboundId)?.existingInboundTag ?? "inbound";
}