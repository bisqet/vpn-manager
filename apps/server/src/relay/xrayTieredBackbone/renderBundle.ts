import { DEFAULT_RATHOLE_SERVICES } from "../defaults";
import { conversionReusesLegacyTier2Vhost } from "../legacyConversion/tier2Reuse";
import { isIsolatedRelayPair, isTieredIsolatedPair } from "../isolatedRelay";
import { backboneTlsLadderOpts } from "./isolatedBackboneTls";
import type { RelayRenderContext } from "../relayRenderContext";
import { backboneLayout } from "../relayBackboneLayout";
import { configWithSyncedRatholePorts } from "../relayRenderContext";
import type { EffectiveBackboneNetworkMode } from "../../vpn/networkEnvironment";
import type { RelayPairConfig, RelayPairSecrets } from "../types";
import { renderBackboneActiveRoutingJson, resolveRenderedActiveTier } from "./backboneRouting";
import {
  buildBackboneLadderForMode,
  buildDefaultBackboneLadder,
  parseBackboneLadderDoc,
  type BackboneLadderOpts,
} from "./ladder";
import {
  renderBackboneLadderFile,
  renderEntryBackboneXray,
  renderExitBackboneXray,
  renderExitTier2NginxVhost,
} from "./renderBackboneXray";
import { renderBackboneUdpBridgeJson } from "./renderUdpBridge";
import { renderBackboneUdpExitJson } from "./renderUdpExit";
import {
  STABILITY_DEPLOY_PATH,
  WATCHDOG_DEPLOY_PATH,
  renderBackboneAutoRegimePy,
  renderBackboneStabilityPy,
  renderBackboneWatchdogPy,
} from "./renderWatchdog";
import { renderXrayTieredExitSystemdUnits, renderXrayTieredSystemdUnits } from "./renderSystemd";
import { resolveTier2TlsPlan, userSuppliedCustomTier2Domain } from "./tier2Domain";
import { renderTier2CertProvisionScript } from "./tier2CertApply";
import { relayUsesPinnedXray, relayXrayBinFor } from "../relayXrayBinary";
import type { EntryTerminationPlan } from "../relayEntryTermination";
import { compileExitGatewayRouting, type CompiledChainRouting } from "../chainRoutingCompile";
import {
  exitChainGatewayConfigPath,
  renderExitChainGatewayConfig,
  renderExitChainGatewaySystemdUnit,
} from "../relayExitChainGateway";
import { renderEntrySidecarAuthFiles } from "../relayEntrySidecarRender";

export function renderXrayTieredEntryFiles(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  ctx: RelayRenderContext,
  opts?: {
    persistedActiveTier?: string | null;
    effectiveBackboneMode?: EffectiveBackboneNetworkMode;
    terminationPlan?: EntryTerminationPlan;
    chainRouting?: CompiledChainRouting;
    subscribers?: import("../relaySidecarAuth").SidecarSubscriber[];
  },
): Record<string, string> {
  const layout = backboneLayout(ctx);
  const synced = isIsolatedRelayPair(config) ? configWithSyncedRatholePorts(ctx, config) : config;
  const services = isIsolatedRelayPair(synced)
    ? (synced.ratholeServices ?? DEFAULT_RATHOLE_SERVICES).filter((s) => s.name !== "subs")
    : (synced.ratholeServices ?? DEFAULT_RATHOLE_SERVICES);
  const tier2Plan = resolveTier2TlsPlan(synced, ctx);
  const ladderTls = isTieredIsolatedPair(synced)
    ? backboneTlsLadderOpts(synced)
    : {
        tier2Enabled: Boolean(tier2Plan) && (userSuppliedCustomTier2Domain(synced) || true),
        freeTlsTiersEnabled: true,
      };
  const ladderOpts: BackboneLadderOpts = ladderTls;
  const effectiveMode = opts?.effectiveBackboneMode;
  const ladder =
    effectiveMode != null
      ? buildBackboneLadderForMode(synced, effectiveMode, ladderOpts)
      : buildDefaultBackboneLadder(synced, ladderOpts);
  const tier2InLadder = ladder.includes("tier2-xhttp-tls");
  const freeTlsPlan =
    isTieredIsolatedPair(synced) && ladderTls.freeTlsTiersEnabled && tier2Plan ? tier2Plan : null;
  const xrayBin = relayXrayBinFor(synced);
  const pinnedXray = relayUsesPinnedXray(synced);
  const terminationPlan = opts?.terminationPlan;
  const ladderJson = renderBackboneLadderFile(
    synced,
    ladderOpts,
    services,
    effectiveMode,
    terminationPlan,
  );
  const ladderDoc = parseBackboneLadderDoc(ladderJson);
  const activeTier = resolveRenderedActiveTier(ladder, opts);

  const files: Record<string, string> = {
    [layout.xrayConfigPath]: renderEntryBackboneXray(synced, secrets, services, ctx, {
      tier2: tier2InLadder ? tier2Plan : null,
      freeTls: freeTlsPlan,
      activeTier,
      effectiveBackboneMode: effectiveMode,
      freeTlsTiersEnabled: ladderTls.freeTlsTiersEnabled,
      terminationPlan,
    }),
    [layout.xrayActiveRoutingPath]: renderBackboneActiveRoutingJson(activeTier, ladderDoc),
    [layout.udpBridgePath]: renderBackboneUdpBridgeJson(synced, secrets, ctx),
    [layout.ladderPath]: ladderJson,
    [layout.activeTierPath]: `${activeTier}\n`,
    [WATCHDOG_DEPLOY_PATH]: renderBackboneWatchdogPy(),
    [STABILITY_DEPLOY_PATH]: renderBackboneStabilityPy(),
    "/usr/local/lib/vpn-backbone/auto_regime.py": renderBackboneAutoRegimePy(),
    [`${layout.stateDir}/.keep`]: "",
    ...renderXrayTieredSystemdUnits(ctx, { xrayBin, pinnedXray }),
  };
  if (terminationPlan?.early && opts?.chainRouting && opts.subscribers) {
    Object.assign(
      files,
      renderEntrySidecarAuthFiles({
        config: synced,
        secrets,
        subscribers: opts.subscribers,
        ctx,
        chainRouting: opts.chainRouting,
        plan: terminationPlan,
      }),
    );
  }
  return files;
}

export function renderXrayTieredExitFiles(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  ctx: RelayRenderContext,
  opts?: {
    effectiveBackboneMode?: EffectiveBackboneNetworkMode;
    terminationPlan?: EntryTerminationPlan;
    chainRouting?: CompiledChainRouting;
  },
): Record<string, string> {
  const layout = backboneLayout(ctx);
  const synced = isIsolatedRelayPair(config) ? configWithSyncedRatholePorts(ctx, config) : config;
  const services = (isIsolatedRelayPair(synced) ? (synced.ratholeServices ?? DEFAULT_RATHOLE_SERVICES).filter((s) => s.name !== "subs") : synced.ratholeServices ?? DEFAULT_RATHOLE_SERVICES);
  const tier2Plan = resolveTier2TlsPlan(synced, ctx);
  const ladderTls = isTieredIsolatedPair(synced)
    ? backboneTlsLadderOpts(synced)
    : { tier2Enabled: Boolean(tier2Plan), freeTlsTiersEnabled: true };
  const ladderOpts: BackboneLadderOpts = ladderTls;
  const ladder =
    opts?.effectiveBackboneMode != null
      ? buildBackboneLadderForMode(synced, opts.effectiveBackboneMode, ladderOpts)
      : buildDefaultBackboneLadder(synced, ladderOpts);
  const tier2InLadder = ladder.includes("tier2-xhttp-tls");
  const freeTlsPlan =
    isTieredIsolatedPair(synced) && ladderTls.freeTlsTiersEnabled && tier2Plan ? tier2Plan : null;
  const xrayBin = relayXrayBinFor(synced);
  const tier2CertScript = isIsolatedRelayPair(synced)
    ? `/usr/local/sbin/vpn-backbone-tier2-cert-${ctx.bbNs}.sh`
    : "/usr/local/sbin/vpn-backbone-tier2-cert.sh";

  const files: Record<string, string> = {
    [layout.xrayExitConfigPath]: renderExitBackboneXray(synced, secrets, services, ctx, {
      tier2: tier2InLadder ? tier2Plan : null,
      freeTls: freeTlsPlan,
      effectiveBackboneMode: opts?.effectiveBackboneMode,
      freeTlsTiersEnabled: ladderTls.freeTlsTiersEnabled,
      terminationPlan: opts?.terminationPlan,
    }),
    [layout.udpExitPath]: renderBackboneUdpExitJson(synced, secrets, ctx),
    [layout.exitLadderPath]: renderBackboneLadderFile(
      synced,
      ladderOpts,
      services,
      opts?.effectiveBackboneMode,
    ),
  };

  if (tier2InLadder && tier2Plan && !conversionReusesLegacyTier2Vhost(synced)) {
    files[layout.tier2NginxConfPath] = renderExitTier2NginxVhost(tier2Plan, ctx);
    if (layout.tier2NginxConfPath.endsWith("/tier2-nginx.conf")) {
      files["/etc/nginx/conf.d/vpn-manager-backbone-tier2.conf"] =
        `include ${layout.tier2NginxConfPath};\n`;
    }
  }
  if (tier2Plan && !isTieredIsolatedPair(synced)) {
    files[tier2CertScript] = renderTier2CertProvisionScript(tier2Plan, synced, ctx);
  }

  Object.assign(files, renderXrayTieredExitSystemdUnits(ctx, xrayBin));
  const terminationPlan = opts?.terminationPlan;
  if (terminationPlan?.early && opts?.chainRouting) {
    const gatewayRouting = compileExitGatewayRouting(opts.chainRouting);
    files[exitChainGatewayConfigPath(ctx)] = renderExitChainGatewayConfig({
      syncKey: secrets.subscriptionSyncKey,
      ctx,
      gatewayRouting,
    });
    files[`/etc/systemd/system/${ctx.exit.systemd.exitChainGw}`] = renderExitChainGatewaySystemdUnit(
      ctx,
      xrayBin,
    );
  }
  return files;
}