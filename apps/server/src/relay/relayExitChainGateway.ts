import { normalizeDomainSuffix, type EffectiveGatewayRouting } from "./chainRoutingCompile";
import type { RelayRenderContext } from "./relayRenderContext";
import { portOnSideOptional } from "./relayRenderContext";
import { chainGatewayUuidFromSyncKey } from "./relayEntryTermination";

function gatewayRoutingActive(routing?: EffectiveGatewayRouting | null): boolean {
  if (!routing) return false;
  return routing.rules.length > 0 || routing.defaultAction === "block";
}

function gatewayXrayRules(routing: EffectiveGatewayRouting): Record<string, unknown>[] {
  const rules: Record<string, unknown>[] = [];
  for (const rule of routing.rules) {
    const outboundTag = rule.action === "block" ? "blocked" : "direct";
    if (rule.matchKind === "domain") {
      rules.push({
        type: "field",
        domain: [`domain:${normalizeDomainSuffix(rule.matchValue)}`],
        outboundTag,
      });
    } else {
      rules.push({ type: "field", ip: [rule.matchValue], outboundTag });
    }
  }
  if (routing.defaultAction === "block") {
    rules.push({ type: "field", network: "tcp,udp", outboundTag: "blocked" });
  }
  return rules;
}

export function exitChainGatewayConfigPath(ctx: RelayRenderContext): string {
  return `${ctx.exit.exitSidecarsDir}/chain-gw/config.json`;
}

export function renderExitChainGatewayConfig(input: {
  syncKey: string;
  ctx: RelayRenderContext;
  gatewayRouting?: EffectiveGatewayRouting | null;
}): string {
  const gwPort =
    portOnSideOptional(input.ctx, "exit", "bb_chain_gw") ??
    (() => {
      throw new Error("relay render: bb_chain_gw port not allocated");
    })();
  const uuid = chainGatewayUuidFromSyncKey(input.syncKey);
  const withRouting = gatewayRoutingActive(input.gatewayRouting);
  const sniffing = {
    enabled: true,
    destOverride: ["http", "tls", "quic"],
    routeOnly: true,
  };

  const doc: Record<string, unknown> = {
    log: { loglevel: "warning" },
    inbounds: [
      {
        tag: "chain-gw-in",
        listen: "127.0.0.1",
        port: gwPort,
        protocol: "vless",
        settings: {
          clients: [{ id: uuid, email: "chain-gw@entry" }],
          decryption: "none",
        },
        streamSettings: { network: "tcp", security: "none" },
        ...(withRouting ? { sniffing } : {}),
      },
    ],
    outbounds: [
      { tag: "direct", protocol: "freedom" },
      { tag: "blocked", protocol: "blackhole" },
    ],
  };

  if (withRouting && input.gatewayRouting) {
    doc.routing = {
      domainStrategy: "IPIfNonMatch",
      rules: gatewayXrayRules(input.gatewayRouting),
    };
  }

  return `${JSON.stringify(doc, null, 2)}\n`;
}

export function renderExitChainGatewaySystemdUnit(ctx: RelayRenderContext, xrayBin: string): string {
  const configPath = exitChainGatewayConfigPath(ctx);
  const unit = ctx.exit.systemd.exitChainGw;
  return `[Unit]
Description=vpn-manager exit chain gateway (${ctx.pairNs})
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${xrayBin} run -c ${configPath}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
`;
}