import { generateRealityClientMaterial } from "../xui/realityKeyMaterial";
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
  mergeInboundClients,
  parseStreamSettings,
  preserveRealityPrivateKey,
  subscriberToPanelClients,
} from "./relayPanelClientMerge";
import { relayExitPanelInboundCatalog } from "./relayPanelInboundCatalog";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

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
}): Promise<{ ensuredInbounds: string[]; secrets: RelayPairSecrets }> {
  const fetchFn = input.fetchFn ?? fetch;
  const secrets: RelayPairSecrets = {
    ...input.secrets,
    panelRealityByTag: { ...(input.secrets.panelRealityByTag ?? {}) },
  };
  const desiredClients = subscriberToPanelClients(input.subscribers ?? []);
  const tlsName = input.config.exitAddresses.tlsName ?? "relay.example";
  const catalog = relayExitPanelInboundCatalog(input.config);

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

/** Adopted pairs: merge vpnmgr-managed clients only; preserve panel fields and never add inbounds. */
export async function syncRelayExitPanelSubscribers(input: {
  panelBaseUrl: string;
  adminUsername: string;
  adminPassword: string;
  config: RelayPairConfig;
  subscribers: RelaySubscriberForPanel[];
  fetchFn?: typeof fetch;
}): Promise<{ restarted: boolean }> {
  const fetchFn = input.fetchFn ?? fetch;
  const adoptions = input.config.adoption?.panelInboundAdoptions ?? [];
  if (adoptions.length === 0) return { restarted: false };

  const desiredClients = subscriberToPanelClients(input.subscribers);
  const { base, cookieHeader } = await loginCookie({
    panelBaseUrl: input.panelBaseUrl,
    adminUsername: input.adminUsername,
    adminPassword: input.adminPassword,
    fetchFn,
  });

  let restarted = false;
  for (const adopt of adoptions) {
    const row = await fetchInboundRowByTag({
      panelApiBase: base,
      cookieHeader,
      inboundTag: adopt.existingInboundTag,
      fetchFn,
    });
    if (!row) continue;
    const merged = mergeInboundClients(
      typeof row.settings === "string" ? row.settings : undefined,
      desiredClients,
    );
    const existingParsed = parseInboundClients(
      typeof row.settings === "string" ? row.settings : undefined,
    );
    const preservedClients = merged.map((c) => {
      const prev = existingParsed.find((e) => e.email === c.email);
      if (!prev || typeof prev !== "object") {
        return {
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
        };
      }
      return {
        id: c.id,
        flow: c.flow ?? prev.flow,
        email: c.email,
        limitIp: (prev as { limitIp?: number }).limitIp ?? 0,
        totalGB: (prev as { totalGB?: number }).totalGB ?? 0,
        expiryTime: (prev as { expiryTime?: number }).expiryTime ?? 0,
        enable: c.enable,
        tgId: (prev as { tgId?: number }).tgId ?? 0,
        subId: typeof prev.subId === "string" ? prev.subId : c.subId,
        comment: (prev as { comment?: string }).comment ?? "",
        reset: (prev as { reset?: number }).reset ?? 0,
      };
    });
  const settingsStr = JSON.stringify({ clients: preservedClients });
    if (settingsStr === row.settings) continue;
    await updatePanelInbound({
      panelApiBase: base,
      cookieHeader,
      inbound: { ...row, settings: settingsStr },
      fetchFn,
    });
    restarted = true;
  }
  if (restarted) {
    await restartPanelXrayService({ panelBaseUrl: base, cookieHeader, fetchFn });
  }
  return { restarted };
}