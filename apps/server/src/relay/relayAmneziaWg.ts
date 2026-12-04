import { generateX25519KeyPairB64 } from "./keys";

export type AwgServerKeys = {
  serverPrivateKeyB64: string;
  serverPublicKeyB64: string;
};

export async function ensureAwgServerKeys(
  existing?: Partial<AwgServerKeys>,
): Promise<AwgServerKeys> {
  if (existing?.serverPrivateKeyB64 && existing?.serverPublicKeyB64) {
    return {
      serverPrivateKeyB64: existing.serverPrivateKeyB64,
      serverPublicKeyB64: existing.serverPublicKeyB64,
    };
  }
  const kp = await generateX25519KeyPairB64();
  return { serverPrivateKeyB64: kp.privateKeyB64, serverPublicKeyB64: kp.publicKeyB64 };
}

export async function generateAwgClientMaterial(): Promise<{
  clientPrivateKeyB64: string;
  clientPublicKeyB64: string;
}> {
  return generateX25519KeyPairB64();
}

export function renderAmneziaWgClientConf(input: {
  clientPrivateKeyB64: string;
  serverPublicKeyB64: string;
  clientAddressCidr: string;
  dns: string;
  serverEndpoint: string;
  persistentKeepalive?: number;
}): string {
  return `[Interface]
PrivateKey = ${input.clientPrivateKeyB64}
Address = ${input.clientAddressCidr}
DNS = ${input.dns}

[Peer]
PublicKey = ${input.serverPublicKeyB64}
AllowedIPs = 0.0.0.0/0, ::/0
Endpoint = ${input.serverEndpoint}
PersistentKeepalive = ${input.persistentKeepalive ?? 25}
`;
}

/** wg set / awg0 peer lines for server (simplified). */
export function renderAwgServerPeerSnippet(clientPublicKeyB64: string, clientIp: string): string {
  return `wg set awg0 peer ${clientPublicKeyB64} allowed-ips ${clientIp}/32`;
}