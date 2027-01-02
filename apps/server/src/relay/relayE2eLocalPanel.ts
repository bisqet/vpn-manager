import { generateRealityClientMaterial } from "../xui/realityKeyMaterial";
import { generateSs2022Password } from "./keys";
import { patchXrayServerRuexit, type XrayTemplate } from "./xrayRuexitPatch";
import {
  buildRelayPanelInboundBody,
  panelRealityFromBootstrap,
} from "./relayPanelInboundBuild";
import {
  mergeInboundClients,
  subscriberToPanelClients,
} from "./relayPanelClientMerge";
import { relayExitPanelInboundCatalog } from "./relayPanelInboundCatalog";
import { relayE2eDockerVisionEnabled } from "./relayE2eDockerVision";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

export type RelaySubscriberForLocalPanel = {
  token: string;
  displayName: string;
  disabled: boolean;
};

function shadowsocks2022PasswordOrGenerate(password: string): string {
  try {
    const buf = Buffer.from(password, "base64");
    if (buf.length === 16) return password;
  } catch {
    /* invalid base64 */
  }
  return generateSs2022Password();
}

function panelInboundToXrayCore(inbound: Record<string, unknown>): Record<string, unknown> {
  const streamRaw = inbound.streamSettings;
  const settingsRaw = inbound.settings;
  const sniffRaw = inbound.sniffing;
  return {
    tag: inbound.tag,
    listen: "0.0.0.0",
    port: inbound.port,
    protocol: inbound.protocol,
    settings:
      typeof settingsRaw === "string"
        ? JSON.parse(settingsRaw)
        : settingsRaw,
    streamSettings:
      typeof streamRaw === "string" ? JSON.parse(streamRaw) : streamRaw,
    sniffing:
      typeof sniffRaw === "string" ? JSON.parse(sniffRaw) : sniffRaw,
  };
}

/** Standalone xray config for docker e2e (no 3x-ui). */
export async function provisionRelayExitLocalPanel(input: {
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  subscribers?: RelaySubscriberForLocalPanel[];
}): Promise<{ xrayJson: string; secrets: RelayPairSecrets }> {
  const secrets: RelayPairSecrets = {
    ...input.secrets,
    panelRealityByTag: { ...(input.secrets.panelRealityByTag ?? {}) },
  };
  const ssRuexitPassword = shadowsocks2022PasswordOrGenerate(secrets.ssRuexitPassword);
  if (ssRuexitPassword !== secrets.ssRuexitPassword) {
    secrets.ssRuexitPassword = ssRuexitPassword;
  }
  const tlsName = input.config.exitAddresses.tlsName ?? "relay.test";
  const catalog = relayExitPanelInboundCatalog(input.config);
  const desiredClients = subscriberToPanelClients(input.subscribers ?? []);
  const template: XrayTemplate = {
    inbounds: [],
    outbounds: [{ tag: "direct", protocol: "freedom" }],
    routing: { rules: [{ type: "field", inboundTag: "api", outboundTag: "api" }] },
  };
  const patched = patchXrayServerRuexit(template, ssRuexitPassword);
  if (process.env.RELAY_E2E_LOCAL_XRAY === "1") {
    patched.routing ??= { rules: [] };
    patched.routing.rules = (patched.routing.rules ?? []).filter((rule) => {
      const r = rule as { domain?: string[]; ip?: string[]; outboundTag?: string };
      if (r.domain?.some((d) => d.startsWith("geosite:"))) return false;
      if (r.ip?.some((i) => i.startsWith("geoip:"))) return false;
      if (r.outboundTag === "warp") return false;
      return true;
    });
    const exitV4 = input.config.exitAddresses.ipv4?.trim();
    patched.routing.rules.unshift({
      type: "field",
      inboundTag: ["relay-vision"],
      outboundTag: "direct",
    });
    if (exitV4) {
      patched.routing.rules.unshift({
        type: "field",
        ip: [exitV4],
        outboundTag: "direct",
      });
    }
  }

  for (const spec of catalog) {
    if (relayE2eDockerVisionEnabled(input.config) && spec.tag === "relay-vision") {
      continue;
    }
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
    const panelBody = buildRelayPanelInboundBody({
      tag: spec.tag,
      port: spec.port,
      remark: spec.remark,
      kind: spec.kind,
      tlsName,
      material,
      clients: mergeInboundClients(undefined, desiredClients),
    });
    patched.inbounds.push(panelInboundToXrayCore(panelBody));
  }

  return { xrayJson: JSON.stringify(patched, null, 2), secrets };
}