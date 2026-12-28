import type { ChainRelaySummary } from "../components/ChainRelayPanel";
import type { Chain } from "./chains";

/** Minimal valid relay summary for unit tests (matches GET /api/chains relay payload shape). */
export function mockChainRelaySummary(
  overrides: Partial<ChainRelaySummary> = {},
): ChainRelaySummary {
  return {
    relayPairId: 10,
    name: "Test relay",
    applyStatus: "applied",
    backboneActive: null,
    health: {
      backboneActive: null,
      backboneV4Healthy: null,
      backboneV6Healthy: null,
      lastCheckedAt: null,
      detail: null,
    },
    lastApplyError: null,
    lastApplyAt: null,
    stoppedAt: null,
    stopIncomplete: false,
    subscriberCount: 0,
    cdnFallbackEnabled: false,
    cdnProvider: null,
    cdnDeliveryDomain: null,
    cdnXhttpPath: null,
    cdnEndpointId: null,
    protocols: ["Hysteria2", "TUIC", "VLESS Vision"],
    ...overrides,
  };
}

export function mockChainHop(
  position: number,
  vpnProfileId: number,
  label: string,
  id = position + 1,
): Chain["hops"][number] {
  return { id, position, vpnProfileId, label };
}

export function mockChainListItem(
  overrides: Partial<Omit<Chain, "id" | "name">> & Pick<Chain, "id" | "name">,
): Chain {
  return {
    vpnProfileIds: [1, 2],
    enabledRelayProfileKinds: null,
    hops: [mockChainHop(0, 1, "entry-hop", 101), mockChainHop(1, 2, "exit-hop", 102)],
    ...overrides,
  };
}