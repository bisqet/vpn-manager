export type Sni443RealityClientParams = {
  port: number;
  sni: string;
  publicKey: string;
  shortId: string;
  flow?: string;
};

export function realityClientParamsFromVlessLink(link: string): Sni443RealityClientParams {
  const q = link.split("?")[1]?.split("#")[0] ?? "";
  const params = new URLSearchParams(q);
  const portMatch = /^vless:\/\/[^@]+@[^:]+:(\d+)\?/i.exec(link);
  return {
    port: portMatch ? Number(portMatch[1]) : 443,
    sni: params.get("sni") ?? "",
    publicKey: params.get("pbk") ?? "",
    shortId: params.get("sid") ?? "",
    flow: params.get("flow") ?? undefined,
  };
}

export function realityClientParamsFromXrayOutbound(ob: Record<string, unknown>): Sni443RealityClientParams {
  const settings = ob.settings as
    | { vnext?: { port?: number; users?: { flow?: string }[] }[] }
    | undefined;
  const vnext = settings?.vnext?.[0];
  const rs = (ob.streamSettings as { realitySettings?: Record<string, string> } | undefined)
    ?.realitySettings;
  return {
    port: vnext?.port ?? 0,
    sni: rs?.serverName ?? "",
    publicKey: rs?.publicKey ?? "",
    shortId: rs?.shortId ?? "",
    flow: vnext?.users?.[0]?.flow,
  };
}

/** Client-facing REALITY params for a sing-box VLESS inbound (public key comes from pair material). */
export function realityClientParamsFromSingboxInbound(
  ib: Record<string, unknown>,
  publicKeyB64: string,
  opts?: { flow?: string },
): Sni443RealityClientParams & { listenPort: number } {
  const tls = ib.tls as
    | {
        server_name?: string;
        reality?: { short_id?: string[] };
      }
    | undefined;
  const shortIds = tls?.reality?.short_id ?? [];
  return {
    listenPort: Number(ib.listen_port ?? 0),
    port: 443,
    sni: tls?.server_name ?? "",
    publicKey: publicKeyB64,
    shortId: shortIds[0] ?? "",
    flow: opts?.flow,
  };
}

export function assertRealityParamsMatch(
  label: string,
  served: Sni443RealityClientParams,
  inbound: Sni443RealityClientParams,
  opts?: { expectFlow?: boolean },
): void {
  if (served.port !== inbound.port) {
    throw new Error(`${label}: port mismatch served=${served.port} inbound=${inbound.port}`);
  }
  if (served.sni !== inbound.sni) {
    throw new Error(`${label}: sni mismatch served=${served.sni} inbound=${inbound.sni}`);
  }
  if (served.publicKey !== inbound.publicKey) {
    throw new Error(
      `${label}: publicKey mismatch served=${served.publicKey.slice(0, 12)}… inbound=${inbound.publicKey.slice(0, 12)}…`,
    );
  }
  if (served.shortId !== inbound.shortId) {
    throw new Error(`${label}: shortId mismatch served=${served.shortId} inbound=${inbound.shortId}`);
  }
  if (opts?.expectFlow && served.flow && inbound.flow && served.flow !== inbound.flow) {
    throw new Error(`${label}: flow mismatch served=${served.flow} inbound=${inbound.flow}`);
  }
}