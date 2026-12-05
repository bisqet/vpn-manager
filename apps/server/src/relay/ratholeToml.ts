import type { BackboneStack, RatholeServiceDef, RelayBackboneParams, RelayPairConfig, RelayPairSecrets } from "./types";

function formatRemoteAddr(stack: BackboneStack, entry: RelayPairConfig["entryAddresses"], port: number): string {
  const host = stack === "v6" ? entry.ipv6 : entry.ipv4;
  if (!host) {
    throw new Error(`entry ${stack} address required`);
  }
  const needsBrackets = host.includes(":");
  const hostPart = needsBrackets ? `[${host}]` : host;
  return `${hostPart}:${port}`;
}

function serviceBlock(
  services: RatholeServiceDef[],
  side: "server" | "client",
): string {
  const lines: string[] = [];
  for (const svc of services) {
    const bindHost = svc.entryBindHost ?? "0.0.0.0";
    const bindPort = svc.entryBindPort;
    const localHost = svc.exitLocalHost ?? "127.0.0.1";
    const localPort = svc.exitLocalPort;
    if (side === "server") {
      lines.push(`[server.services.${svc.name}]`);
      lines.push(`type = "${svc.protocol}"`);
      lines.push(`bind_addr = "${bindHost}:${bindPort}"`);
      lines.push("");
    } else {
      lines.push(`[client.services.${svc.name}]`);
      lines.push(`type = "${svc.protocol}"`);
      lines.push(`local_addr = "${localHost}:${localPort}"`);
      lines.push("");
    }
  }
  return lines.join("\n");
}

export function renderRatholeServerToml(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  backbone: RelayBackboneParams,
): string {
  const services = config.ratholeServices ?? [];
  const controlBind =
    process.env.RELAY_E2E_LOCAL_XRAY === "1"
      ? `0.0.0.0:${backbone.ratholeControlPort}`
      : `[::]:${backbone.ratholeControlPort}`;
  return `[server]
bind_addr = "${controlBind}"
default_token = "${secrets.ratholeToken}"
heartbeat_interval = 30

[server.transport]
type = "noise"

[server.transport.tcp]
nodelay = true
keepalive_secs = 20
keepalive_interval = 8

[server.transport.noise]
pattern = "Noise_NK_25519_ChaChaPoly_BLAKE2s"
local_private_key = "${secrets.noisePrivateKeyB64}"

${serviceBlock(services, "server")}`.trimEnd() + "\n";
}

export function renderRatholeClientToml(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  backbone: RelayBackboneParams,
  stack: BackboneStack,
): string {
  const services = config.ratholeServices ?? [];
  const remote = formatRemoteAddr(stack, config.entryAddresses, backbone.ratholeControlPort);
  return `[client]
remote_addr = "${remote}"
default_token = "${secrets.ratholeToken}"
heartbeat_timeout = 40
retry_interval = 1

[client.transport]
type = "noise"

[client.transport.tcp]
nodelay = true
keepalive_secs = 20
keepalive_interval = 8

[client.transport.noise]
pattern = "Noise_NK_25519_ChaChaPoly_BLAKE2s"
remote_public_key = "${secrets.noisePublicKeyB64}"

${serviceBlock(services, "client")}`.trimEnd() + "\n";
}

/** Refuse rathole binds that collide with reserved entry ports. */
export function validateRatholeServicePorts(
  services: RatholeServiceDef[],
  reservedTcp: number[],
): void {
  for (const svc of services) {
    if (svc.protocol === "tcp" && reservedTcp.includes(svc.entryBindPort)) {
      throw new Error(
        `rathole service ${svc.name} would bind entry TCP ${svc.entryBindPort}, reserved: ${reservedTcp.join(",")}`,
      );
    }
  }
}