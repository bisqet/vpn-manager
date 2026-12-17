import { readPanelJson, requireSuccess } from "./panelLoginCookie";
import type { PanelJson } from "./provisionChainClientAccess";

export type PanelClientApiMode = "v3" | "legacy";

const modeCache = new Map<string, PanelClientApiMode>();

export async function resolvePanelClientApiMode(input: {
  panelApiBase: string;
  cookieHeader: string;
  fetchFn?: typeof fetch;
}): Promise<PanelClientApiMode> {
  const key = input.panelApiBase.replace(/\/+$/, "");
  const cached = modeCache.get(key);
  if (cached) return cached;

  const fetchFn = input.fetchFn ?? fetch;
  const probeUrl = new URL("panel/api/clients/add", `${key}/`).href;
  const probe = await fetchFn(probeUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      cookie: input.cookieHeader,
    },
    body: JSON.stringify({}),
  });
  if (probe.status === 404) {
    modeCache.set(key, "legacy");
    return "legacy";
  }
  modeCache.set(key, "v3");
  return "v3";
}

export function clearPanelClientApiModeCacheForTests(): void {
  modeCache.clear();
}

type PanelClientPayload = Record<string, unknown>;

function legacySettingsClients(client: PanelClientPayload): string {
  return JSON.stringify({ clients: [client] });
}

export async function addPanelSubscriberClient(input: {
  panelApiBase: string;
  cookieHeader: string;
  mode: PanelClientApiMode;
  inboundId: number;
  inboundIds?: number[];
  client: PanelClientPayload;
  fetchFn?: typeof fetch;
}): Promise<PanelJson> {
  const fetchFn = input.fetchFn ?? fetch;
  if (input.mode === "v3") {
    const url = new URL("panel/api/clients/add", input.panelApiBase).href;
    const inboundIds = input.inboundIds ?? [input.inboundId];
    const body = {
      client: input.client,
      inboundIds,
    };
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        cookie: input.cookieHeader,
      },
      body: JSON.stringify(body),
    });
    const json = await readPanelJson(res);
    requireSuccess(json, "clients/add failed");
    return json;
  }

  const url = new URL("panel/api/inbounds/addClient", input.panelApiBase).href;
  const res = await fetchFn(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      cookie: input.cookieHeader,
    },
    body: JSON.stringify({
      id: input.inboundId,
      settings: legacySettingsClients(input.client),
    }),
  });
  const json = await readPanelJson(res);
  requireSuccess(json, "addClient failed");
  return json;
}

export async function updatePanelSubscriberClient(input: {
  panelApiBase: string;
  cookieHeader: string;
  mode: PanelClientApiMode;
  inboundId: number;
  clientId: string | number;
  email: string;
  client: PanelClientPayload;
  fetchFn?: typeof fetch;
}): Promise<PanelJson> {
  const fetchFn = input.fetchFn ?? fetch;
  if (input.mode === "v3") {
    const url = new URL(
      `panel/api/clients/update/${encodeURIComponent(input.email)}`,
      input.panelApiBase,
    ).href;
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        cookie: input.cookieHeader,
      },
      body: JSON.stringify(input.client),
    });
    const json = await readPanelJson(res);
    requireSuccess(json, "clients/update failed");
    return json;
  }

  const url = new URL(
    `panel/api/inbounds/updateClient/${encodeURIComponent(String(input.clientId))}`,
    input.panelApiBase,
  ).href;
  const res = await fetchFn(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      cookie: input.cookieHeader,
    },
    body: JSON.stringify({
      id: input.inboundId,
      settings: legacySettingsClients(input.client),
    }),
  });
  const json = await readPanelJson(res);
  requireSuccess(json, "updateClient failed");
  return json;
}

export async function delPanelSubscriberClient(input: {
  panelApiBase: string;
  cookieHeader: string;
  mode: PanelClientApiMode;
  inboundId: number;
  clientId: string | number;
  email: string;
  fetchFn?: typeof fetch;
}): Promise<PanelJson> {
  const fetchFn = input.fetchFn ?? fetch;
  if (input.mode === "v3") {
    const url = new URL(
      `panel/api/clients/del/${encodeURIComponent(input.email)}`,
      input.panelApiBase,
    ).href;
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        cookie: input.cookieHeader,
      },
      body: JSON.stringify({ inboundIds: [input.inboundId] }),
    });
    const json = await readPanelJson(res);
    requireSuccess(json, "clients/del failed");
    return json;
  }

  const url = new URL(
    `panel/api/inbounds/delClient/${encodeURIComponent(String(input.clientId))}`,
    input.panelApiBase,
  ).href;
  const res = await fetchFn(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      cookie: input.cookieHeader,
    },
    body: JSON.stringify({ id: input.inboundId }),
  });
  const json = await readPanelJson(res);
  requireSuccess(json, "delClient failed");
  return json;
}