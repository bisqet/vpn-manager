import { DEFAULT_RATHOLE_SERVICES } from "./defaults";
import { parseRatholeServiceNamesFromToml, reorderRatholeServices } from "./ratholeToml";
import type { DockerProbeResult } from "./liveImportDockerProbe";

export type EntryRoutingLists = {
  domainSuffixes: string[];
  geoipCidrs: string[];
};

/** Minimal lists for tests; production refresh merges MetaCubeX exports into these files. */
export const MINIMAL_ENTRY_ROUTING_LISTS: EntryRoutingLists = {
  domainSuffixes: ["ru", "su", "xn--p1ai", "yandex.net", "vk.com"],
  geoipCidrs: ["77.75.153.0/24"],
};
import type { RelayAdoptionState, RelayPairConfig, RatholeServiceDef } from "./types";

const SIDECAR_SLOT_PORTS: Record<string, number> = {
  hy2: 443,
  hy2b: 16443,
  tuic: 15831,
  vision: 9443,
  selfsteal: 8443,
  awg: 14723,
};

export type ParsedSubsUser = {
  displayName: string;
  token: string;
  linksB64Lines: string;
  emails: string[];
  xrayJson: string;
  singboxJson: string;
  clashJson: string | null;
  trafficUpload: number;
  trafficDownload: number;
  trafficTotal: number;
  trafficExpire: number;
};

export function nginxSubsPathsForConfig(config: RelayPairConfig): string[] {
  const adopted = config.adoption?.entryNginxSubsConfPath;
  if (adopted) return [adopted];
  return ["/etc/nginx/conf.d/vpn-manager-subs.conf"];
}

export function sidecarSlotForRenderedPath(path: string): keyof typeof SIDECAR_SLOT_PORTS | null {
  if (path.startsWith("/opt/vpn-manager/test-hy2/") && !path.includes("hy2-b")) return "hy2";
  if (path.startsWith("/opt/vpn-manager/test-hy2-b/")) return "hy2b";
  if (path.startsWith("/opt/vpn-manager/test-tuic/")) return "tuic";
  if (path.startsWith("/opt/vpn-manager/test-vless-vision/")) return "vision";
  if (path.startsWith("/opt/vpn-manager/test-selfsteal/")) return "selfsteal";
  if (path === "/etc/vpn-relay/ruexit-awg.nft") return "awg";
  if (path.startsWith("/etc/systemd/system/test-hy2")) return "hy2";
  if (path.startsWith("/etc/systemd/system/test-hy2-b")) return "hy2b";
  if (path.startsWith("/etc/systemd/system/test-tuic")) return "tuic";
  if (path.startsWith("/etc/systemd/system/test-vless-vision")) return "vision";
  if (path.startsWith("/etc/systemd/system/test-selfsteal")) return "selfsteal";
  return null;
}

export function isSidecarSlotAdopted(
  config: RelayPairConfig,
  slot: keyof typeof SIDECAR_SLOT_PORTS,
): boolean {
  return (config.adoption?.sidecarAdoptions ?? []).some((a) => a.slot === slot);
}

export function isSidecarPathSkipped(config: RelayPairConfig, path: string): boolean {
  const skip = config.adoption?.skipRenderedPaths ?? [];
  if (skip.includes(path)) return true;
  const slot = sidecarSlotForRenderedPath(path);
  if (!slot) return false;
  const adopted = config.adoption?.sidecarAdoptions ?? [];
  return adopted.some((a) => a.slot === slot && a.mode !== "systemd");
}

export function entryRoutingListsFromConfig(config: RelayPairConfig): EntryRoutingLists {
  const lists = config.adoption?.entryRoutingLists;
  if (lists) return lists;
  return { domainSuffixes: [], geoipCidrs: [] };
}

export function applyRatholeServiceOrder(config: RelayPairConfig, serverToml: string): RelayPairConfig {
  const names = parseRatholeServiceNamesFromToml(serverToml);
  const base = config.ratholeServices ?? DEFAULT_RATHOLE_SERVICES;
  const ordered = reorderRatholeServices(base, names);
  return {
    ...config,
    ratholeServices: ordered,
    adoption: {
      ...config.adoption,
      ratholeServiceNames: names.length > 0 ? names : config.adoption?.ratholeServiceNames,
    },
  };
}

export function detectSidecarAdoptionsFromDockerProbe(probe: DockerProbeResult): RelayAdoptionState["sidecarAdoptions"] {
  const out: NonNullable<RelayAdoptionState["sidecarAdoptions"]> = [];
  const ss = probe.ss;
  for (const slot of ["hy2", "hy2b", "tuic", "selfsteal", "awg"] as const) {
    const info = probe.sidecar[slot];
    if (info?.mode === "systemd") {
      out.push({ slot, mode: "systemd", hostConfigPath: info.configPath });
      continue;
    }
    if (info?.mode === "docker") {
      out.push({ slot, mode: "docker", hostConfigPath: info.configPath });
      continue;
    }
    const port = SIDECAR_SLOT_PORTS[slot];
    const proto = slot === "selfsteal" ? "tcp" : "udp";
    if (port && new RegExp(`:${port}\\b`).test(ss)) {
      if (slot === "awg" && probe.awgSystemd) {
        out.push({ slot, mode: "systemd" });
      } else if (slot === "selfsteal") {
        const caddy = probe.containers.some((c) => /caddy/i.test(c.image) || /selfsteal/i.test(c.name));
        if (caddy) out.push({ slot, mode: "docker" });
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

/** When docker probe is skipped (relay e2e), infer adopted sidecars from fetched host files. */
export function detectSidecarAdoptionsFromImportFiles(
  exitFiles: Record<string, string>,
): RelayAdoptionState["sidecarAdoptions"] {
  const out: NonNullable<RelayAdoptionState["sidecarAdoptions"]> = [];
  if (exitFiles["/opt/vpn-manager/test-hy2/config.yaml"]?.trim()) {
    out.push({ slot: "hy2", mode: "external" });
  }
  if (exitFiles["/opt/vpn-manager/test-hy2-b/config.yaml"]?.trim()) {
    out.push({ slot: "hy2b", mode: "external" });
  }
  if (exitFiles["/opt/vpn-manager/test-tuic/config.json"]?.trim()) {
    out.push({ slot: "tuic", mode: "external" });
  }
  if (exitFiles["/etc/vpn-relay/ruexit-awg.nft"]?.trim()) {
    out.push({ slot: "awg", mode: "external" });
  }
  if (exitFiles["/opt/vpn-manager/test-selfsteal/Caddyfile"]?.trim()) {
    out.push({ slot: "selfsteal", mode: "external" });
  }
  return out.length > 0 ? out : undefined;
}

/** @deprecated Use detectSidecarAdoptionsFromDockerProbe */
export function detectSidecarAdoptionsFromProbe(stdout: string): RelayAdoptionState["sidecarAdoptions"] {
  void stdout;
  return undefined;
}

export function mergeConfigAdoption(
  config: RelayPairConfig,
  patch: RelayAdoptionState,
): RelayPairConfig {
  return {
    ...config,
    adoption: {
      ...config.adoption,
      ...patch,
      entryRoutingLists: patch.entryRoutingLists ?? config.adoption?.entryRoutingLists,
      sidecarAdoptions: patch.sidecarAdoptions ?? config.adoption?.sidecarAdoptions,
      panelInboundAdoptions: patch.panelInboundAdoptions ?? config.adoption?.panelInboundAdoptions,
      panelCatalog: patch.panelCatalog ?? config.adoption?.panelCatalog,
    },
  };
}

export function subsUsersJsonShape(
  config: RelayPairConfig,
  raw: string | undefined,
): { format: "array" | "object"; body: string } {
  if (!raw?.trim()) {
    const useArray = config.adoption?.subsUsersArrayFormat === true;
    return {
      format: useArray ? "array" : "object",
      body: useArray ? "[]" : JSON.stringify({ users: [] }, null, 2),
    };
  }
  try {
    const doc = JSON.parse(raw) as unknown;
    if (Array.isArray(doc)) {
      return { format: "array", body: JSON.stringify(doc, null, 2) + "\n" };
    }
  } catch {
    /* fall through */
  }
  return { format: "object", body: raw.endsWith("\n") ? raw : `${raw}\n` };
}