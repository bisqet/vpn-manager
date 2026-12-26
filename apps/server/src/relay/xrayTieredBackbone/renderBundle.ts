import { DEFAULT_RATHOLE_SERVICES } from "../defaults";
import type { RelayRenderContext } from "../relayRenderContext";
import { backboneLayout } from "../relayBackboneLayout";
import type { EffectiveBackboneNetworkMode } from "../../vpn/networkEnvironment";
import type { RelayPairConfig, RelayPairSecrets } from "../types";
import { renderBackboneActiveRoutingJson, resolveRenderedActiveTier } from "./backboneRouting";
import { buildBackboneLadderForMode, buildDefaultBackboneLadder, parseBackboneLadderDoc } from "./ladder";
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

export function renderXrayTieredEntryFiles(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  ctx: RelayRenderContext,
  opts?: { persistedActiveTier?: string | null; effectiveBackboneMode?: EffectiveBackboneNetworkMode },
): Record<string, string> {
  const layout = backboneLayout(ctx);
  const services = config.ratholeServices ?? DEFAULT_RATHOLE_SERVICES;
  const tier2Plan = resolveTier2TlsPlan(config, ctx);
  const tier2Included = Boolean(tier2Plan) && (userSuppliedCustomTier2Domain(config) || true);
  const effectiveMode = opts?.effectiveBackboneMode;
  const ladder =
    effectiveMode != null
      ? buildBackboneLadderForMode(config, effectiveMode, { tier2Enabled: tier2Included })
      : buildDefaultBackboneLadder(config, { tier2Enabled: tier2Included });
  const ladderJson = renderBackboneLadderFile(config, tier2Included, services, effectiveMode);
  const ladderDoc = parseBackboneLadderDoc(ladderJson);
  const activeTier = resolveRenderedActiveTier(ladder, opts);

  const files: Record<string, string> = {
    [layout.xrayConfigPath]: renderEntryBackboneXray(config, secrets, services, ctx, {
      tier2: tier2Included ? tier2Plan : null,
      activeTier,
      effectiveBackboneMode: effectiveMode,
    }),
    [layout.xrayActiveRoutingPath]: renderBackboneActiveRoutingJson(activeTier, ladderDoc),
    [layout.udpBridgePath]: renderBackboneUdpBridgeJson(config, secrets, ctx),
    [layout.ladderPath]: ladderJson,
    [layout.activeTierPath]: `${activeTier}\n`,
    [WATCHDOG_DEPLOY_PATH]: renderBackboneWatchdogPy(),
    [STABILITY_DEPLOY_PATH]: renderBackboneStabilityPy(),
    "/usr/local/lib/vpn-backbone/auto_regime.py": renderBackboneAutoRegimePy(),
    [`${layout.stateDir}/.keep`]: "",
    ...renderXrayTieredSystemdUnits(ctx),
  };
  return files;
}

export function renderXrayTieredExitFiles(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  ctx: RelayRenderContext,
  opts?: { effectiveBackboneMode?: EffectiveBackboneNetworkMode },
): Record<string, string> {
  const layout = backboneLayout(ctx);
  const services = config.ratholeServices ?? DEFAULT_RATHOLE_SERVICES;
  const tier2Plan = resolveTier2TlsPlan(config, ctx);
  const tier2Included = Boolean(tier2Plan);

  const files: Record<string, string> = {
    [layout.xrayConfigPath]: renderExitBackboneXray(config, secrets, services, ctx, {
      tier2: tier2Included ? tier2Plan : null,
      effectiveBackboneMode: opts?.effectiveBackboneMode,
    }),
    [layout.udpExitPath]: renderBackboneUdpExitJson(config, secrets, ctx),
    [layout.ladderPath]: renderBackboneLadderFile(
      config,
      tier2Included,
      services,
      opts?.effectiveBackboneMode,
    ),
  };

  if (tier2Plan) {
    files[layout.tier2NginxConfPath] = renderExitTier2NginxVhost(tier2Plan, ctx);
    files["/usr/local/sbin/vpn-backbone-tier2-cert.sh"] = renderTier2CertProvisionScript(
      tier2Plan,
      config,
      ctx,
    );
    if (layout.tier2NginxConfPath.endsWith("/tier2-nginx.conf")) {
      files["/etc/nginx/conf.d/vpn-manager-backbone-tier2.conf"] =
        `include ${layout.tier2NginxConfPath};\n`;
    }
  }

  Object.assign(files, renderXrayTieredExitSystemdUnits(ctx));
  return files;
}