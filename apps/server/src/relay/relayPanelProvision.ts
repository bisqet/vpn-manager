import { generateRealityClientMaterial } from "../xui/realityKeyMaterial";
import { buildVlessRealityInboundBody } from "../xui/buildVlessRealityInboundBody";
import { fetchInboundUsedPorts, type PanelJson, PanelRequestError } from "../xui/provisionChainClientAccess";
import { loginCookie, readPanelJson, requireSuccess } from "../xui/panelLoginCookie";
import {
  fetchInboundRowByTag,
  resolveInboundIdByTag,
  updatePanelInbound,
} from "../xui/panelInboundDelete";
import {
  fetchPanelXrayBundle,
  restartPanelXrayService,
  updatePanelXraySetting,
} from "../xui/panelXrayClient";
import { patchXrayServerRuexit, type XrayTemplate } from "./xrayRuexitPatch";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

export type RelayExitPanelInboundSpec = {
  tag: string;
  port: number;
  remark: string;
};

/** TCP exit listeners forwarded via rathole (reference snapshot subset). */
export const RELAY_EXIT_PANEL_INBOUNDS: RelayExitPanelInboundSpec[] = [
  { tag: "relay-vision", port: 9443, remark: "vpnmgr-vision" },
  { tag: "relay-xreality", port: 2053, remark: "vpnmgr-xreality" },
  { tag: "relay-yahoo", port: 51468, remark: "vpnmgr-yahoo" },
  { tag: "relay-selfsteal", port: 8443, remark: "vpnmgr-selfsteal" },
];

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

export async function provisionRelayExitPanel(input: {
  panelBaseUrl: string;
  adminUsername: string;
  adminPassword: string;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  fetchFn?: typeof fetch;
}): Promise<{ ensuredInbounds: string[] }> {
  const fetchFn = input.fetchFn ?? fetch;
  const { base, cookieHeader } = await loginCookie({
    panelBaseUrl: input.panelBaseUrl,
    adminUsername: input.adminUsername,
    adminPassword: input.adminPassword,
    fetchFn,
  });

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

  const usedPorts = await fetchInboundUsedPorts({ panelApiBase: base, cookieHeader, fetchFn });
  const ensured: string[] = [];

  for (const spec of RELAY_EXIT_PANEL_INBOUNDS) {
    const existingRow = await fetchInboundRowByTag({
      panelApiBase: base,
      cookieHeader,
      inboundTag: spec.tag,
      fetchFn,
    });
    if (existingRow != null) {
      const portRaw = existingRow.port;
      const curPort =
        typeof portRaw === "number" ? portRaw : typeof portRaw === "string" ? Number(portRaw) : NaN;
      if (Number.isFinite(curPort) && curPort !== spec.port) {
        await updatePanelInbound({
          panelApiBase: base,
          cookieHeader,
          inbound: { ...existingRow, port: spec.port },
          fetchFn,
        });
      }
      ensured.push(spec.tag);
      continue;
    }
    if (usedPorts.has(spec.port)) {
      throw new PanelRequestError(`port ${spec.port} in use but tag ${spec.tag} missing`);
    }
    const material = await generateRealityClientMaterial();
    const inboundBody = buildVlessRealityInboundBody({
      port: spec.port,
      remark: spec.remark,
      clientEmail: `vpnmgr-relay@${spec.tag}.local`,
      clientUuid: material.clientUuid,
      subId: material.subId,
      shortId: material.shortId,
      realityPrivateKeyB64: material.realityPrivateKeyB64,
      realityPublicKeyB64: material.realityPublicKeyB64,
    });
    const body = inboundBody as unknown as Record<string, unknown>;
    body.tag = spec.tag;
    await addInbound({ base, cookieHeader, inboundBody: body, fetchFn });
    usedPorts.add(spec.port);
    ensured.push(spec.tag);
  }

  await restartPanelXrayService({ panelBaseUrl: base, cookieHeader, fetchFn });
  return { ensuredInbounds: ensured };
}