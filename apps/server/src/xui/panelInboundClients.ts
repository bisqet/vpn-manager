import {
  addPanelSubscriberClient,
  delPanelSubscriberClient,
  updatePanelSubscriberClient,
} from "./panelClientApi";

export async function addPanelInboundClient(input: {
  panelApiBase: string;
  cookieHeader: string;
  inboundId: number;
  clientSettingsJson: string;
  fetchFn?: typeof fetch;
}): Promise<import("./provisionChainClientAccess").PanelJson> {
  const client = JSON.parse(input.clientSettingsJson) as Record<string, unknown>;
  return addPanelSubscriberClient({
    panelApiBase: input.panelApiBase,
    cookieHeader: input.cookieHeader,
    mode: "legacy",
    inboundId: input.inboundId,
    client,
    fetchFn: input.fetchFn,
  });
}

export async function updatePanelInboundClient(input: {
  panelApiBase: string;
  cookieHeader: string;
  inboundId: number;
  clientId: string | number;
  clientSettingsJson: string;
  fetchFn?: typeof fetch;
}): Promise<import("./provisionChainClientAccess").PanelJson> {
  const client = JSON.parse(input.clientSettingsJson) as Record<string, unknown>;
  const email = String(client.email ?? "");
  return updatePanelSubscriberClient({
    panelApiBase: input.panelApiBase,
    cookieHeader: input.cookieHeader,
    mode: "legacy",
    inboundId: input.inboundId,
    clientId: input.clientId,
    email,
    client,
    fetchFn: input.fetchFn,
  });
}

export async function delPanelInboundClient(input: {
  panelApiBase: string;
  cookieHeader: string;
  inboundId: number;
  clientId: string | number;
  fetchFn?: typeof fetch;
}): Promise<import("./provisionChainClientAccess").PanelJson> {
  return delPanelSubscriberClient({
    panelApiBase: input.panelApiBase,
    cookieHeader: input.cookieHeader,
    mode: "legacy",
    inboundId: input.inboundId,
    clientId: input.clientId,
    email: String(input.clientId),
    fetchFn: input.fetchFn,
  });
}