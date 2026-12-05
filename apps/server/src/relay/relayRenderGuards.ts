import type { RelayPairSecrets } from "./types";

/** Substrings that must not appear in host render output (public repo safety). */
export const FORBIDDEN_HOST_RENDER_LITERALS = [
  "bootstrap-token",
  "__bootstrap__",
  "change-me-obfs",
  "change-me-obfs-b",
  "changeme",
  "placeholder",
] as const;

export function scanHostRenderForForbiddenLiterals(files: Record<string, string>): string[] {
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

export function requireHy2ObfsSecrets(secrets: RelayPairSecrets): {
  obfs: string;
  obfsB: string;
} {
  const obfs = secrets.hy2ObfsPassword?.trim();
  const obfsB = secrets.hy2ObfsPasswordB?.trim();
  if (!obfs) {
    throw new Error("relay render: missing hy2ObfsPassword in pair secrets (create or import pair first)");
  }
  if (!obfsB) {
    throw new Error("relay render: missing hy2ObfsPasswordB in pair secrets (create or import pair first)");
  }
  return { obfs, obfsB };
}

export function requireTuicTlsPaths(secrets: RelayPairSecrets): {
  certPath: string;
  keyPath: string;
} {
  const certPath = secrets.tuicTlsCertPath?.trim();
  const keyPath = secrets.tuicTlsKeyPath?.trim();
  if (!certPath || !keyPath) {
    throw new Error(
      "relay render: missing tuicTlsCertPath/tuicTlsKeyPath in pair secrets (import from live or create pair)",
    );
  }
  return { certPath, keyPath };
}