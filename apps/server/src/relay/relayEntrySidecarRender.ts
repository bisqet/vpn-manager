import {
  compileEffectiveEntryRouting,
  type CompiledChainRouting,
} from "./chainRoutingCompile";
import { renderDownloadSidecarBlock } from "./relaySidecarInstall";
import type { RelayRenderContext } from "./relayRenderContext";
import { portOnSide, portOnSideOptional } from "./relayRenderContext";
import { deriveRelayStatsSecret, RELAY_ENTRY_STATS_PORTS } from "./relayStatsConfig";
import {
  DEFAULT_TCP_REALITY_SNI,
  DEFAULT_VISION_REALITY_SNI,
  renderExitXraySidecarConfig,
  renderHy2ServerYaml,
  renderTuicSingboxConfig,
  renderVlessVisionSingboxConfig,
  shouldRenderExitXraySidecar,
  shouldRenderVisionSidecar,
  type SidecarSubscriber,
} from "./relaySidecarAuth";
import { requireTuicTlsPaths } from "./relayRenderGuards";
import { HYSTERIA_PIN, CADDY_PIN } from "./sidecarPins";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import type { EntryTerminationPlan } from "./relayEntryTermination";
import { backboneLayout } from "./relayBackboneLayout";
import { relayXrayBinFor } from "./relayXrayBinary";

export function entrySidecarsRoot(ctx: RelayRenderContext): string {
  return `${ctx.exit.exitSidecarsDir}/entry`;
}

export function entrySidecarTlsDir(ctx: RelayRenderContext): string {
  return `${entrySidecarsRoot(ctx)}/tls`;
}

function entryConfigPath(ctx: RelayRenderContext, sub: string, ext: "yaml" | "json"): string {
  return `${entrySidecarsRoot(ctx)}/${sub}/config.${ext}`;
}

function entryStatsPort(ctx: RelayRenderContext, key: keyof typeof RELAY_ENTRY_STATS_PORTS): number {
  const allocated = portOnSideOptional(ctx, "entry", `stats_entry_${key}`);
  return allocated ?? RELAY_ENTRY_STATS_PORTS[key];
}

export function renderEntrySelfstealCaddyfile(tlsName: string): string {
  return `${tlsName} {
  tls internal
  respond "ok" 200
}
`;
}

export function renderEntrySidecarInstallScript(): string {
  return `#!/bin/bash
set -euo pipefail
${renderDownloadSidecarBlock(HYSTERIA_PIN)}
${renderDownloadSidecarBlock(CADDY_PIN)}
`;
}

export function renderEntrySidecarSystemdUnit(opts: {
  unit: string;
  description: string;
  execStart: string;
  afterBackbone?: string;
}): string {
  const afterBackbone = opts.afterBackbone
    ? `After=network-online.target ${opts.afterBackbone}
Wants=network-online.target
`
    : `After=network-online.target
Wants=network-online.target
`;
  return `[Unit]
Description=${opts.description}
${afterBackbone}
[Service]
Type=simple
ExecStart=${opts.execStart}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
`;
}

export function renderEntrySidecarAuthFiles(input: {
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  subscribers: SidecarSubscriber[];
  ctx: RelayRenderContext;
  chainRouting: CompiledChainRouting;
  plan: EntryTerminationPlan;
}): Record<string, string> {
  if (!input.plan.early) {
    return {};
  }
  const entryRouting = compileEffectiveEntryRouting(input.chainRouting);
  const chainSocks =
    portOnSideOptional(input.ctx, "entry", "bb_chain_socks") ??
    (() => {
      throw new Error("relay render: bb_chain_socks not allocated");
    })();
  const tlsName = input.config.sidecarTls?.domain?.trim() || input.config.exitAddresses.tlsName || "relay.example";
  const { certPath: exitCertPath, keyPath: exitKeyPath } = requireTuicTlsPaths(
    input.secrets,
    input.config,
    input.ctx,
  );
  const entryTlsCert =
    input.config.sidecarTls?.entryCertPath?.trim() ||
    input.config.sidecarTls?.certPath?.trim() ||
    `${entrySidecarTlsDir(input.ctx)}/tls.crt`;
  const entryTlsKey =
    input.config.sidecarTls?.entryKeyPath?.trim() ||
    input.config.sidecarTls?.keyPath?.trim() ||
    `${entrySidecarTlsDir(input.ctx)}/tls.key`;
  void exitCertPath;
  void exitKeyPath;
  const lockSeed = input.secrets.subscriptionSyncKey;
  const statsSecret = lockSeed ? deriveRelayStatsSecret(lockSeed) : null;
  const sd = input.ctx.entry.systemd;
  const bbUnit = input.ctx.entry.systemd.backbone;
  const layout = backboneLayout(input.ctx);
  const selfstealCaddyPort =
    portOnSideOptional(input.ctx, "entry", "entry_selfsteal_caddy") ?? 39_100;

  const files: Record<string, string> = {
    [`${entrySidecarsRoot(input.ctx)}/state.json`]: `${JSON.stringify({ mode: "early_terminate", appliedAt: null }, null, 2)}\n`,
    [entryConfigPath(input.ctx, "hy2", "yaml")]: renderHy2ServerYaml({
      listenPort: portOnSide(input.ctx, "entry", "hy2"),
      obfsPassword: input.secrets.hy2ObfsPassword!,
      subscribers: input.subscribers,
      ruSocksPort: 0,
      tlsCertPath: entryTlsCert,
      tlsKeyPath: entryTlsKey,
      lockSeed,
      entryRouting,
      chainSocksPort: chainSocks,
      ...(statsSecret
        ? {
            trafficStats: {
              listen: `127.0.0.1:${entryStatsPort(input.ctx, "hy2")}`,
              secret: statsSecret,
            },
          }
        : {}),
    }),
    [entryConfigPath(input.ctx, "hy2-b", "yaml")]: renderHy2ServerYaml({
      listenPort: portOnSide(input.ctx, "entry", "hy2b"),
      obfsPassword: input.secrets.hy2ObfsPasswordB!,
      subscribers: input.subscribers,
      ruSocksPort: 0,
      tlsCertPath: entryTlsCert,
      tlsKeyPath: entryTlsKey,
      lockSeed,
      entryRouting,
      chainSocksPort: chainSocks,
      ...(statsSecret
        ? {
            trafficStats: {
              listen: `127.0.0.1:${entryStatsPort(input.ctx, "hy2b")}`,
              secret: statsSecret,
            },
          }
        : {}),
    }),
    [entryConfigPath(input.ctx, "tuic", "json")]: renderTuicSingboxConfig({
      listenPort: portOnSide(input.ctx, "entry", "tuic"),
      tlsName,
      certPath: entryTlsCert,
      keyPath: entryTlsKey,
      subscribers: input.subscribers,
      lockSeed,
      entryRouting,
      chainSocksPort: chainSocks,
      listenHost: "::",
      ...(statsSecret
        ? {
            clashApi: {
              listen: `127.0.0.1:${entryStatsPort(input.ctx, "tuic")}`,
              secret: statsSecret,
            },
          }
        : {}),
    }),
    [`${entrySidecarsRoot(input.ctx)}/selfsteal/Caddyfile`]: renderEntrySelfstealCaddyfile(tlsName),
    [`/usr/local/sbin/vpn-relay-reload-entry-sidecars-${input.ctx.pairNs}.sh`]: "#!/bin/bash\nset -euo pipefail\nexit 0\n",
    [`/usr/local/sbin/vpn-relay-install-entry-sidecars-${input.ctx.pairNs}.sh`]: renderEntrySidecarInstallScript(),
  };

  if (shouldRenderVisionSidecar(input.config, input.secrets)) {
    const vision = input.secrets.panelRealityByTag!["relay-vision"]!;
    const tcpRel = input.secrets.panelRealityByTag?.["relay-tcp-reality"];
    files[entryConfigPath(input.ctx, "vless-vision", "json")] = renderVlessVisionSingboxConfig({
      listenPort: portOnSide(input.ctx, "entry", "vision"),
      sni: DEFAULT_VISION_REALITY_SNI,
      privateKeyB64: vision.privateKeyB64,
      shortIds: vision.shortIds,
      subscribers: input.subscribers,
      lockSeed,
      entryRouting,
      chainSocksPort: chainSocks,
      listenHost: "0.0.0.0",
      tcpReality:
        tcpRel?.privateKeyB64 && tcpRel.shortIds[0] && input.plan.terminatedServices.includes("yahoo")
          ? {
              listenPort: portOnSide(input.ctx, "entry", "yahoo"),
              sni: DEFAULT_TCP_REALITY_SNI,
              privateKeyB64: tcpRel.privateKeyB64,
              shortIds: tcpRel.shortIds,
            }
          : undefined,
      ...(statsSecret
        ? {
            clashApi: {
              listen: `127.0.0.1:${entryStatsPort(input.ctx, "vision")}`,
              secret: statsSecret,
            },
          }
        : {}),
    });
  }

  if (shouldRenderExitXraySidecar(input.config, input.secrets)) {
    const xrayConfig = renderExitXraySidecarConfig({
      config: input.config,
      secrets: input.secrets,
      certPath: entryTlsCert,
      keyPath: entryTlsKey,
      tlsName,
      subscribers: input.subscribers,
      lockSeed,
      ctx: input.ctx,
      entryRouting,
      chainSocksPort: chainSocks,
      listenHost: "0.0.0.0",
    });
    const patched = xrayConfig.replace(
      `dest: \`127.0.0.1:${portOnSideOptional(input.ctx, "exit", "selfsteal_caddy") ?? 39_000}\``,
      `dest: \`127.0.0.1:${selfstealCaddyPort}\``,
    );
    files[entryConfigPath(input.ctx, "xray", "json")] = patched;
  }

  files[`/etc/systemd/system/${sd.entrySidecarHy2}`] = renderEntrySidecarSystemdUnit({
    unit: sd.entrySidecarHy2,
    description: `vpn-manager entry hy2 (${input.ctx.pairNs})`,
    execStart: `/usr/local/bin/hysteria server -c ${entryConfigPath(input.ctx, "hy2", "yaml")}`,
    afterBackbone: bbUnit,
  });
  files[`/etc/systemd/system/${sd.entrySidecarHy2b}`] = renderEntrySidecarSystemdUnit({
    unit: sd.entrySidecarHy2b,
    description: `vpn-manager entry hy2b (${input.ctx.pairNs})`,
    execStart: `/usr/local/bin/hysteria server -c ${entryConfigPath(input.ctx, "hy2-b", "yaml")}`,
    afterBackbone: bbUnit,
  });
  files[`/etc/systemd/system/${sd.entrySidecarTuic}`] = renderEntrySidecarSystemdUnit({
    unit: sd.entrySidecarTuic,
    description: `vpn-manager entry tuic (${input.ctx.pairNs})`,
    execStart: `/usr/local/bin/sing-box run -c ${entryConfigPath(input.ctx, "tuic", "json")}`,
    afterBackbone: bbUnit,
  });
  if (shouldRenderVisionSidecar(input.config, input.secrets)) {
    files[`/etc/systemd/system/${sd.entrySidecarVision}`] = renderEntrySidecarSystemdUnit({
      unit: sd.entrySidecarVision,
      description: `vpn-manager entry vless-vision (${input.ctx.pairNs})`,
      execStart: `/usr/local/bin/sing-box run -c ${entryConfigPath(input.ctx, "vless-vision", "json")}`,
      afterBackbone: bbUnit,
    });
  }
  if (shouldRenderExitXraySidecar(input.config, input.secrets)) {
    files[`/etc/systemd/system/${sd.entrySidecarXray}`] = renderEntrySidecarSystemdUnit({
      unit: sd.entrySidecarXray,
      description: `vpn-manager entry xray (${input.ctx.pairNs})`,
      execStart: `${relayXrayBinFor(input.config)} run -c ${entryConfigPath(input.ctx, "xray", "json")}`,
      afterBackbone: bbUnit,
    });
  }
  files[`/etc/systemd/system/${sd.entrySidecarSelfsteal}`] = renderEntrySidecarSystemdUnit({
    unit: sd.entrySidecarSelfsteal,
    description: `vpn-manager entry selfsteal caddy (${input.ctx.pairNs})`,
    execStart: `/usr/local/bin/caddy run --config ${entrySidecarsRoot(input.ctx)}/selfsteal/Caddyfile --adapter caddyfile`,
    afterBackbone: bbUnit,
  });

  return files;
}