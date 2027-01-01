import { sha256Hex } from "../vpn/sshSftp";
import { buildRelayRenderContext } from "./relayRenderContext";
import {
  exitSidecarConfigPath,
  renderSidecarReloadScript,
  type SidecarReloadTarget,
} from "./relaySidecarAuth";

export function sidecarConfigPaths(
  renderCtx: ReturnType<typeof buildRelayRenderContext> | undefined,
  includeVision: boolean,
  includeExitXray: boolean,
): string[] {
  const paths = [
    exitSidecarConfigPath(renderCtx, "hy2", "yaml"),
    exitSidecarConfigPath(renderCtx, "hy2b", "yaml"),
    exitSidecarConfigPath(renderCtx, "tuic", "json"),
  ];
  if (includeVision) {
    paths.push(exitSidecarConfigPath(renderCtx, "vision", "json"));
  }
  if (includeExitXray) {
    paths.push(exitSidecarConfigPath(renderCtx, "xrayExit", "json"));
  }
  return paths;
}

export function reloadedUnitNames(
  renderCtx: ReturnType<typeof buildRelayRenderContext> | undefined,
  includeVision: boolean,
  includeExitXray: boolean,
): string[] {
  const systemd = renderCtx?.exit.systemd;
  const units = [
    systemd?.sidecarHy2 ?? "test-hy2.service",
    systemd?.sidecarHy2b ?? "test-hy2-b.service",
    systemd?.sidecarTuic ?? "test-tuic.service",
  ];
  if (includeVision) {
    units.push(systemd?.sidecarVision ?? "test-vless-vision.service");
  }
  if (includeExitXray) {
    units.push(systemd?.sidecarXrayExit ?? "test-xray-exit.service");
  }
  return units;
}

export function unitsForConfigPaths(
  configPaths: readonly string[],
  renderCtx: ReturnType<typeof buildRelayRenderContext> | undefined,
  includeVision: boolean,
  includeExitXray: boolean,
): string[] {
  const allPaths = sidecarConfigPaths(renderCtx, includeVision, includeExitXray);
  const allUnits = reloadedUnitNames(renderCtx, includeVision, includeExitXray);
  return configPaths.map((p) => {
    const idx = allPaths.indexOf(p);
    if (idx < 0) {
      throw new Error(`Unknown exit sidecar config path: ${p}`);
    }
    return allUnits[idx]!;
  });
}

export function buildExitSidecarReloadTargetsFromRendered(opts: {
  rendered: Record<string, string>;
  renderCtx: ReturnType<typeof buildRelayRenderContext> | undefined;
  includeVision: boolean;
  includeExitXray: boolean;
}): SidecarReloadTarget[] {
  const paths = sidecarConfigPaths(opts.renderCtx, opts.includeVision, opts.includeExitXray);
  const units = reloadedUnitNames(opts.renderCtx, opts.includeVision, opts.includeExitXray);
  const reloadTargets: SidecarReloadTarget[] = [];
  for (let i = 0; i < paths.length; i++) {
    const configPath = paths[i]!;
    const content = opts.rendered[configPath];
    if (content === undefined) continue;
    reloadTargets.push({
      unit: units[i]!,
      configPath,
      configSha256: sha256Hex(content),
    });
  }
  return reloadTargets;
}

export function renderExitSidecarReloadScriptForDesiredState(opts: {
  rendered: Record<string, string>;
  renderCtx: ReturnType<typeof buildRelayRenderContext> | undefined;
  includeVision: boolean;
  includeExitXray: boolean;
}): string {
  const reloadTargets = buildExitSidecarReloadTargetsFromRendered(opts);
  if (reloadTargets.length === 0) {
    return renderSidecarReloadScript({
      includeVision: opts.includeVision,
      includeExitXray: opts.includeExitXray,
      ctx: opts.renderCtx,
    });
  }
  return renderSidecarReloadScript({ reloadTargets });
}