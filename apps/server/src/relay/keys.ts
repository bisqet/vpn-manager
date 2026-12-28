import { generateKeyPairSync } from "node:crypto";
import { generateRealityClientMaterial } from "../xui/realityKeyMaterial";
const X25519_PKCS8_PREFIX_LEN = 16;

function bytesToStandardB64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function extractX25519SeedFromPkcs8(pkcs8: Uint8Array): Uint8Array {
  if (pkcs8.length < X25519_PKCS8_PREFIX_LEN + 32) {
    throw new Error("unexpected PKCS#8 length for X25519");
  }
  return pkcs8.subarray(pkcs8.length - 32);
}

/** WireGuard private key clamp (userspace/kernel compatible). */
export function clampWireGuardPrivateKey(seed: Uint8Array): Uint8Array {
  const key = new Uint8Array(seed);
  key[0]! &= 248;
  key[31]! = (key[31]! & 127) | 64;
  return key;
}

export async function generateX25519KeyPairB64(): Promise<{ privateKeyB64: string; publicKeyB64: string }> {
  const keyPair = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keyPair.privateKey));
  const seed = clampWireGuardPrivateKey(extractX25519SeedFromPkcs8(pkcs8));
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
  return {
    privateKeyB64: bytesToStandardB64(seed),
    publicKeyB64: bytesToStandardB64(pubRaw),
  };
}

export function randomToken(length = 32): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64url");
}

export function randomHex(lengthBytes: number): string {
  const bytes = new Uint8Array(lengthBytes);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** shadowsocks 2022-blake3-aes-128-gcm password (16-byte key, base64). */
export function generateSs2022Password(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytesToStandardB64(bytes);
}

/** Idempotently backfill VLESS Reality Vision X25519 keypair + shortId in pair secrets. */
export async function ensureVisionRealityMaterial(
  secrets: import("./types").RelayPairSecrets,
): Promise<import("./types").RelayPairSecrets> {
  const cur = secrets.panelRealityByTag?.["relay-vision"];
  if (cur?.privateKeyB64 && cur.publicKeyB64 && cur.shortIds[0]) {
    return secrets;
  }
  const boot = await generateRealityClientMaterial();
  return {
    ...secrets,
    panelRealityByTag: {
      ...(secrets.panelRealityByTag ?? {}),
      "relay-vision": {
        privateKeyB64: boot.realityPrivateKeyB64,
        publicKeyB64: boot.realityPublicKeyB64,
        shortIds: [boot.shortId],
      },
    },
  };
}

/** Generate Xray 25.8+/26.x VLESS X25519 encryption keypair (decryption/encryption pair). */
export function generateVlessencKeyPairSync(): { decryption: string; encryption: string } {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  const seed = pkcs8.subarray(pkcs8.length - 32);
  const spki = publicKey.export({ format: "der", type: "spki" });
  const pubRaw = spki.subarray(spki.length - 32);
  const privateKeyB64 = Buffer.from(seed).toString("base64url");
  const publicKeyB64 = Buffer.from(pubRaw).toString("base64url");
  return {
    decryption: `mlkem768x25519plus.native.600s.${privateKeyB64}`,
    encryption: `mlkem768x25519plus.native.0rtt.${publicKeyB64}`,
  };
}

export async function generateVlessencKeyPair(): Promise<{ decryption: string; encryption: string }> {
  return generateVlessencKeyPairSync();
}

/** Idempotently backfill Reality + vlessenc materials for the managed exit Xray sidecar. */
export async function ensureBackboneRealityMaterial(
  secrets: import("./types").RelayPairSecrets,
): Promise<import("./types").RelayPairSecrets> {
  const tag = "relay-backbone-reality";
  const cur = secrets.panelRealityByTag?.[tag];
  if (cur?.privateKeyB64 && cur.publicKeyB64 && cur.shortIds[0]) {
    return secrets;
  }
  const boot = await generateRealityClientMaterial();
  return {
    ...secrets,
    panelRealityByTag: {
      ...(secrets.panelRealityByTag ?? {}),
      [tag]: {
        privateKeyB64: boot.realityPrivateKeyB64,
        publicKeyB64: boot.realityPublicKeyB64,
        shortIds: [boot.shortId],
      },
    },
  };
}

export async function ensureExitXrayMaterials(
  secrets: import("./types").RelayPairSecrets,
): Promise<import("./types").RelayPairSecrets> {
  const cur = secrets.panelRealityByTag ?? {};
  const nextReality: NonNullable<import("./types").RelayPairSecrets["panelRealityByTag"]> = { ...cur };
  let changed = false;
  for (const tag of ["relay-selfsteal", "relay-xhttp-reality", "relay-tcp-reality"] as const) {
    const existing = nextReality[tag];
    if (!existing?.privateKeyB64 || !existing.publicKeyB64 || !existing.shortIds[0]) {
      const boot = await generateRealityClientMaterial();
      nextReality[tag] = {
        privateKeyB64: boot.realityPrivateKeyB64,
        publicKeyB64: boot.realityPublicKeyB64,
        shortIds: [boot.shortId],
      };
      changed = true;
    }
  }
  let dec = secrets.exitXrayVlessencDecryption?.trim();
  let enc = secrets.exitXrayVlessencEncryption?.trim();
  if (!dec || !enc) {
    const pair = await generateVlessencKeyPair();
    dec = pair.decryption;
    enc = pair.encryption;
    changed = true;
  }
  if (!changed) return secrets;
  return {
    ...secrets,
    panelRealityByTag: nextReality,
    exitXrayVlessencDecryption: dec,
    exitXrayVlessencEncryption: enc,
  };
}

export async function generateRelayPairSecrets(): Promise<import("./types").RelayPairSecrets> {
  const noise = await generateX25519KeyPairB64();
  const wgEntry = await generateX25519KeyPairB64();
  const wgExit = await generateX25519KeyPairB64();
  const psk = await generateX25519KeyPairB64();
  const visionReality = await generateRealityClientMaterial();
  const selfstealReality = await generateRealityClientMaterial();
  const xhttpReality = await generateRealityClientMaterial();
  const tcpReality = await generateRealityClientMaterial();
  const backboneReality = await generateRealityClientMaterial();
  const vlessenc = await generateVlessencKeyPair();
  return {
    ratholeToken: randomToken(24),
    noisePrivateKeyB64: noise.privateKeyB64,
    noisePublicKeyB64: noise.publicKeyB64,
    wgEntryPrivateKeyB64: wgEntry.privateKeyB64,
    wgEntryPublicKeyB64: wgEntry.publicKeyB64,
    wgExitPrivateKeyB64: wgExit.privateKeyB64,
    wgExitPublicKeyB64: wgExit.publicKeyB64,
    wgPresharedKeyB64: psk.privateKeyB64,
    ssRuexitPassword: generateSs2022Password(),
    subscriptionSyncKey: randomToken(24),
    hy2ObfsPassword: randomToken(16),
    hy2ObfsPasswordB: randomToken(16),
    tuicTlsCertPath: "/opt/vpn-manager/test-tuic/tuic.crt",
    tuicTlsKeyPath: "/opt/vpn-manager/test-tuic/tuic.key",
    exitXrayVlessencDecryption: vlessenc.decryption,
    exitXrayVlessencEncryption: vlessenc.encryption,
    panelRealityByTag: {
      "relay-vision": {
        privateKeyB64: visionReality.realityPrivateKeyB64,
        publicKeyB64: visionReality.realityPublicKeyB64,
        shortIds: [visionReality.shortId],
      },
      "relay-selfsteal": {
        privateKeyB64: selfstealReality.realityPrivateKeyB64,
        publicKeyB64: selfstealReality.realityPublicKeyB64,
        shortIds: [selfstealReality.shortId],
      },
      "relay-xhttp-reality": {
        privateKeyB64: xhttpReality.realityPrivateKeyB64,
        publicKeyB64: xhttpReality.realityPublicKeyB64,
        shortIds: [xhttpReality.shortId],
      },
      "relay-tcp-reality": {
        privateKeyB64: tcpReality.realityPrivateKeyB64,
        publicKeyB64: tcpReality.realityPublicKeyB64,
        shortIds: [tcpReality.shortId],
      },
      "relay-backbone-reality": {
        privateKeyB64: backboneReality.realityPrivateKeyB64,
        publicKeyB64: backboneReality.realityPublicKeyB64,
        shortIds: [backboneReality.shortId],
      },
    },
  };
}