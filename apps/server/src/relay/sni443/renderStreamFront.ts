import type { RelayRenderContext } from "../relayRenderContext";
import type { RelayPairConfig } from "../types";
import {
  SNI443_DEFAULT_HTTPS_BACKEND_PORT,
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

export function buildStreamFrontRoutesFromHost(
  dbPairs: {
    pairId: number;
    config: RelayPairConfig;
    allocations: Record<string, string>;
    includeInFront: boolean;
    ctx?: RelayRenderContext;
  }[],
): StreamFrontRoute[] {
  const routes: StreamFrontRoute[] = [];
  for (const row of dbPairs) {
    if (!row.includeInFront || !row.config.sni443?.enabled) continue;
    const entry = row.ctx?.allocatedPorts.entry ?? row.config.allocatedPorts?.entry;
    if (!entry) continue;
    for (const purpose of ["vision", "yahoo", "xreality", "selfsteal"] as const) {
      const sni = row.allocations[purpose];
      const portRef = entry[purpose];
      if (!sni || !portRef) continue;
      routes.push({
        pairId: row.pairId,
        purpose,
        sni,
        entryPort: portRef.port,
        upstreamName: upstreamName(row.pairId, purpose),
      });
    }
  }
  return routes;
}

export function renderStreamFrontConf(input: RenderStreamFrontInput): string {
  const backendPort = input.httpsBackendPort ?? SNI443_DEFAULT_HTTPS_BACKEND_PORT;
  const websiteLines = input.websiteSnis
    .map((sni) => `        ${sni}                 https_local;`)
    .join("\n");

  const mapLines = input.routes
    .map((r) => `        ${r.sni}                 ${r.upstreamName};`)
    .join("\n");

  const upstreamBlocks = [
    `    upstream https_local { server 127.0.0.1:${backendPort}; }`,
    ...input.routes.map(
      (r) => `    upstream ${r.upstreamName} { server 127.0.0.1:${r.entryPort}; }`,
    ),
  ].join("\n");

  return `# vpn-manager sni443 stream front (generated)
stream {
    log_format sni443 '$remote_addr [$time_local] sni=$ssl_preread_server_name '
                      'backend=$sni443_backend status=$status bytes=$bytes_sent/$bytes_received';
    access_log ${SNI443_LOG_PATH} sni443;

    map $ssl_preread_server_name $sni443_backend {
        hostnames;
${websiteLines}
${mapLines}
        default                         https_local;
    }

${upstreamBlocks}

    map $sni443_backend $sni443_send_proxy {
        https_local on;
        default off;
    }

    server {
        listen 443;
        listen [::]:443;
        ssl_preread on;
        proxy_pass $sni443_backend;
        proxy_connect_timeout 5s;
        proxy_timeout 1h;
        proxy_socket_keepalive on;
        proxy_protocol $sni443_send_proxy;
    }
}
`;
}