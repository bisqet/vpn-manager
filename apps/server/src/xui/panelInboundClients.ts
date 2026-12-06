import { readPanelJson, requireSuccess } from "./panelLoginCookie";
import type { PanelJson } from "./provisionChainClientAccess";

export async function addPanelInboundClient(input: {
  panelApiBase: string;
  cookieHeader: string;
  inboundId: number;
  clientSettingsJson: string;
  fetchFn?: typeof fetch;
}): Promise<PanelJson> {
  const fetchFn = input.fetchFn ?? fetch;
  const url = new URL("panel/api/inbounds/addClient", input.panelApiBase).href;
  const res = await fetchFn(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      cookie: input.cookieHeader,
    },
    body: JSON.stringify({ id: input.inboundId, settings: input.clientSettingsJson }),
  });
  const json = await readPanelJson(res);
  requireSuccess(json, "addClient failed");
  return json;
}

export async function updatePanelInboundClient(input: {
  panelApiBase: string;
  cookieHeader: string;
  inboundId: number;
  clientId: string | number;
  clientSettingsJson: string;
  fetchFn?: typeof fetch;
}): Promise<PanelJson> {
  const fetchFn = input.fetchFn ?? fetch;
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
    body: JSON.stringify({ id: input.inboundId, settings: input.clientSettingsJson }),
  });
  const json = await readPanelJson(res);
  requireSuccess(json, "updateClient failed");
  return json;
}

export async function delPanelInboundClient(input: {
  panelApiBase: string;
  cookieHeader: string;
  inboundId: number;
  clientId: string | number;
  fetchFn?: typeof fetch;
}): Promise<PanelJson> {
  const fetchFn = input.fetchFn ?? fetch;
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