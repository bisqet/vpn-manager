import type { Database } from "bun:sqlite";
import type { RelayRenderContext } from "../relayRenderContext";
import type { RelayPairConfig } from "../types";
import { isReservedSni443MapKey, resolveSni443PurposeSnis } from "./sni443PurposeSnis";
import { entryStreamPortForSni443Route } from "./sni443ListenPorts";
import {
  SNI443_DEFAULT_HTTPS_BACKEND_PORT,
  SNI443_HTTPS_PROXY_HOP_PORT,
  SNI443_LOG_PATH,
  type Sni443TcpProtocol,
} from "./constants";

export type StreamFrontRoute = {
  pairId: number;
  purpose: Sni443TcpProtocol;
  sni: string;
  entryPort: number;
  upstreamName: string;
};

export type RenderStreamFrontInput = {
  websiteSnis: string[];
  httpsBackendPort?: number;
  routes: StreamFrontRoute[];
};

function upstreamName(pairId: number, purpose: string): string {
  const safe = purpose.replace(/[^a-z0-9_]/gi, "_");
  return `p${pairId}_${safe}`;
}

export function routeSniSet(routes: StreamFrontRoute[]): Set<string> {
  return new Set(routes.map((r) => r.sni.trim().toLowerCase()));
}

/** Website/default SNIs must not overlap stream route SNIs (route SNIs win). */
export function websiteSnisExcludingRoutes(
  websiteSnis: string[],
  routes: StreamFrontRoute[],
): string[] {
  const routeSnis = routeSniSet(routes);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of websiteSnis) {
    const sni = raw.trim().toLowerCase();
    if (!sni || routeSnis.has(sni) || seen.has(sni) || isReservedSni443MapKey(sni)) continue;
    seen.add(sni);
    out.push(sni);
  }
  return out;
}

export function validateStreamFrontMapKeys(input: RenderStreamFrontInput): void {
  const owners = new Map<string, string>();
  for (const sni of input.websiteSnis) {
    const key = sni.trim().toLowerCase();
    if (isReservedSni443MapKey(key)) {
      throw new Error(`sni443 stream map reserved key: ${key}`);
    }
    if (owners.has(key)) {
      throw new Error(`sni443 stream map duplicate key: ${key}`);
    }
    owners.set(key, "https_local");
  }
  for (const r of input.routes) {
    const key = r.sni.trim().toLowerCase();
    if (isReservedSni443MapKey(key)) {
      throw new Error(`sni443 stream map reserved key: ${key}`);
    }
    if (owners.has(key)) {
      throw new Error(`sni443 stream map duplicate key: ${key} (route vs ${owners.get(key)})`);
    }
    owners.set(key, r.upstreamName);
  }
}

export function buildStreamFrontRoutesFromHost(
  dbPairs: {
    pairId: number;
    config: RelayPairConfig;
    allocations: Record<string, string>;
    includeInFront: boolean;
    ctx?: RelayRenderContext;
  }[],
  db?: Database,
): StreamFrontRoute[] {
  const routes: StreamFrontRoute[] = [];
  for (const row of dbPairs) {
    if (!row.includeInFront || !row.config.sni443?.enabled) continue;
    const entry = row.ctx?.allocatedPorts.entry ?? row.config.allocatedPorts?.entry;
    if (!entry) continue;
    const purposeSnis = resolveSni443PurposeSnis(row.config, {
      ctx: row.ctx,
      db,
      pairId: row.pairId,
    });
    for (const purpose of ["vision", "yahoo", "xreality", "selfsteal"] as const) {
      const sni = purposeSnis[purpose];
      const portRef = entry[purpose];
      if (!sni || !portRef) continue;
      routes.push({
        pairId: row.pairId,
        purpose,
        sni,
        entryPort: entryStreamPortForSni443Route(
          db,
          row.pairId,
          purpose,
          portRef.port,
          row.config,
          sni,
        ),
        upstreamName: upstreamName(row.pairId, purpose),
      });
    }
  }
  return routes;
}

export function renderStreamFrontConf(input: RenderStreamFrontInput): string {
  const websiteSnis = websiteSnisExcludingRoutes(input.websiteSnis, input.routes);
  validateStreamFrontMapKeys({ ...input, websiteSnis });
  const backendPort = input.httpsBackendPort ?? SNI443_DEFAULT_HTTPS_BACKEND_PORT;
  const websiteLines = websiteSnis
    .map((sni) => `        ${sni}                 https_proxy_hop;`)
    .join("\n");

  const mapLines = input.routes
    .map((r) => `        ${r.sni}                 ${r.upstreamName};`)
    .join("\n");

  const hopPort = SNI443_HTTPS_PROXY_HOP_PORT;
  const upstreamBlocks = [
    `    upstream https_local { server 127.0.0.1:${backendPort}; }`,
    `    upstream https_proxy_hop { server 127.0.0.1:${hopPort}; }`,
    ...input.routes.map(
      (r) => `    upstream ${r.upstreamName} { server 127.0.0.1:${r.entryPort}; }`,
    ),
  ].join("\n");

  return `# vpn-manager sni443 stream front (generated)
stream {
    log_format sni443 '$remote_addr [$time_local] sni=$ssl_preread_server_name '
                      'backend=$sni443_backend status=$status bytes=$bytes_sent/$bytes_received';

    map $ssl_preread_server_name $sni443_backend {
        hostnames;
${websiteLines}
${mapLines}
        default                         https_proxy_hop;
    }

${upstreamBlocks}

    server {
        listen 127.0.0.1:${hopPort};
        proxy_pass https_local;
        proxy_protocol on;
        proxy_connect_timeout 5s;
        proxy_timeout 1h;
    }

    server {
        listen 443;
        listen [::]:443;
        access_log ${SNI443_LOG_PATH} sni443 buffer=4k flush=1s;
        ssl_preread on;
        proxy_pass $sni443_backend;
        proxy_connect_timeout 5s;
        proxy_timeout 1h;
        proxy_socket_keepalive off;
        proxy_protocol off;
    }
}
`;
}