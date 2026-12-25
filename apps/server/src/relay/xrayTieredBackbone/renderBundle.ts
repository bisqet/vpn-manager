import { DEFAULT_RATHOLE_SERVICES } from "../defaults";
import type { RelayPairConfig, RelayPairSecrets } from "../types";
import {
  BACKBONE_ACTIVE_TIER_PATH,
  BACKBONE_LADDER_PATH,
  XRAY_BACKBONE_ACTIVE_ROUTING_PATH,
  XRAY_BACKBONE_CONFIG_PATH,
  XRAY_BACKBONE_UDP_BRIDGE_PATH,
  XRAY_BACKBONE_UDP_EXIT_CONFIG_PATH,
} from "./constants";
import { renderBackboneActiveRoutingJson, resolveRenderedActiveTier } from "./backboneRouting";
import { buildDefaultBackboneLadder, parseBackboneLadderDoc } from "./ladder";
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
  renderBackboneStabilityPy,
  renderBackboneWatchdogPy,
} from "./renderWatchdog";
import { renderXrayTieredExitSystemdUnits, renderXrayTieredSystemdUnits } from "./renderSystemd";
import { BACKBONE_STATE_DIR } from "./constants";
import { resolveTier2TlsPlan, userSuppliedCustomTier2Domain } from "./tier2Domain";
import { renderTier2CertProvisionScript, TIER2_NGINX_CONF } from "./tier2CertApply";

export function renderXrayTieredEntryFiles(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  opts?: { persistedActiveTier?: string | null },
): Record<string, string> {
  const services = config.ratholeServices ?? DEFAULT_RATHOLE_SERVICES;
  const tier2Plan = resolveTier2TlsPlan(config);
  const tier2Included = Boolean(tier2Plan) && (userSuppliedCustomTier2Domain(config) || true);
  const ladder = buildDefaultBackboneLadder(config, { tier2Enabled: tier2Included });
  const ladderDoc = parseBackboneLadderDoc(
    renderBackboneLadderFile(config, tier2Included, services),
  );
  const activeTier = resolveRenderedActiveTier(ladder, opts);

  const files: Record<string, string> = {
    [XRAY_BACKBONE_CONFIG_PATH]: renderEntryBackboneXray(config, secrets, services, {
      tier2: tier2Included ? tier2Plan : null,
      activeTier,
    }),
    [XRAY_BACKBONE_ACTIVE_ROUTING_PATH]: renderBackboneActiveRoutingJson(activeTier, ladderDoc),
    [XRAY_BACKBONE_UDP_BRIDGE_PATH]: renderBackboneUdpBridgeJson(config, secrets),
    [BACKBONE_LADDER_PATH]: renderBackboneLadderFile(config, tier2Included, services),
    [BACKBONE_ACTIVE_TIER_PATH]: `${activeTier}\n`,
    [WATCHDOG_DEPLOY_PATH]: renderBackboneWatchdogPy(),
    [STABILITY_DEPLOY_PATH]: renderBackboneStabilityPy(),
    [`${BACKBONE_STATE_DIR}/.keep`]: "",
    ...renderXrayTieredSystemdUnits(),
  };
  return files;
}

export function renderXrayTieredExitFiles(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
): Record<string, string> {
  const services = config.ratholeServices ?? DEFAULT_RATHOLE_SERVICES;
  const tier2Plan = resolveTier2TlsPlan(config);
  const tier2Included = Boolean(tier2Plan);

  const files: Record<string, string> = {
    [XRAY_BACKBONE_CONFIG_PATH]: renderExitBackboneXray(config, secrets, services, {
      tier2: tier2Included ? tier2Plan : null,
    }),
    [XRAY_BACKBONE_UDP_EXIT_CONFIG_PATH]: renderBackboneUdpExitJson(config, secrets),
    [BACKBONE_LADDER_PATH]: renderBackboneLadderFile(config, tier2Included, services),
  };

  if (tier2Plan) {
    files[TIER2_NGINX_CONF] = renderExitTier2NginxVhost(tier2Plan);
    files["/usr/local/sbin/vpn-backbone-tier2-cert.sh"] = renderTier2CertProvisionScript(
      tier2Plan,
      config,
    );
    files["/etc/nginx/conf.d/vpn-manager-backbone-tier2.conf"] = `include ${TIER2_NGINX_CONF};\n`;
  }

  Object.assign(files, renderXrayTieredExitSystemdUnits());
  return files;
}
