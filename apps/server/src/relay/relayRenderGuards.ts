import { isSidecarSlotAdopted } from "./liveImportMerge";
import type { RelayRenderContext } from "./relayRenderContext";
import { exitSidecarDir } from "./relaySidecarAuth";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

/** Substrings that must not appear in host render output (public repo safety). */
export const FORBIDDEN_HOST_RENDER_LITERALS = [
  "bootstrap-token",
  "__bootstrap__",
  "change-me-obfs",
  "change-me-obfs-b",
  "changeme",
  "placeholder",
] as const;

export function scanHostRenderForForbiddenLiterals(
  files: Record<string, string>,
  _config?: RelayPairConfig,
): string[] {
  const hits: string[] = [];
  for (const [path, body] of Object.entries(files)) {
    const lower = body.toLowerCase();
    for (const lit of FORBIDDEN_HOST_RENDER_LITERALS) {
      if (lower.includes(lit.toLowerCase())) {
        hits.push(`${path}: contains forbidden literal ${JSON.stringify(lit)}`);
      }
    }
  }
  return hits;
}

export function requireHy2ObfsSecrets(
  secrets: RelayPairSecrets,
  config: RelayPairConfig,
  slot: "hy2" | "hy2b",
): string {
  if (isSidecarSlotAdopted(config, slot)) {
    return secrets.hy2ObfsPassword ?? "";
  }
  const obfs = slot === "hy2" ? secrets.hy2ObfsPassword?.trim() : secrets.hy2ObfsPasswordB?.trim();
  if (!obfs) {
    throw new Error(`relay render: missing hy2ObfsPassword${slot === "hy2b" ? "B" : ""} (import or create pair)`);
  }
  return obfs;
}

export function requireTuicTlsPaths(
  secrets: RelayPairSecrets,
  config: RelayPairConfig,
  ctx?: RelayRenderContext,
): {
  certPath: string;
  keyPath: string;
} {
  const overrideCert = config.sidecarTls?.certPath?.trim();
  const overrideKey = config.sidecarTls?.keyPath?.trim();
  if (overrideCert && overrideKey) {
    return { certPath: overrideCert, keyPath: overrideKey };
  }
  if (ctx && !isSidecarSlotAdopted(config, "tuic")) {
    const dir = exitSidecarDir(ctx, "tuic");
    return { certPath: `${dir}/tuic.crt`, keyPath: `${dir}/tuic.key` };
  }
  if (isSidecarSlotAdopted(config, "tuic")) {
    return {
      certPath: secrets.tuicTlsCertPath ?? "",
      keyPath: secrets.tuicTlsKeyPath ?? "",
    };
  }
  const certPath = secrets.tuicTlsCertPath?.trim();
  const keyPath = secrets.tuicTlsKeyPath?.trim();
  if (!certPath || !keyPath) {
    throw new Error(
      "relay render: missing tuicTlsCertPath/tuicTlsKeyPath in pair secrets (import from live or create pair)",
    );
  }
  return { certPath, keyPath };
}