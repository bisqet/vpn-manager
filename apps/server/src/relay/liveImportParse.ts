import type { RelayPairSecrets } from "./types";
import { randomToken } from "./keys";

function tomlQuoted(text: string, key: string): string | null {
  const m = text.match(new RegExp(`^${key}\\s*=\\s*"([^"]+)"`, "m"));
  return m?.[1] ?? null;
}

export function parseSecretsFromEntryFiles(files: Record<string, string>): Partial<RelayPairSecrets> {
  const toml = files["/etc/vpn-relay/rathole-server.toml"] ?? "";
  const out: Partial<RelayPairSecrets> = {};
  const token = tomlQuoted(toml, "default_token");
  const noise = tomlQuoted(toml, "local_private_key");
  if (token) out.ratholeToken = token;
  if (noise) out.noisePrivateKeyB64 = noise;
  const fast = files["/etc/vpn-relay/fast.json"];
  if (fast) {
    try {
      const j = JSON.parse(fast) as {
        endpoints?: { private_key?: string; peers?: { public_key?: string }[] }[];
        inbounds?: { password?: string }[];
      };
      if (j.endpoints?.[0]?.private_key) out.wgEntryPrivateKeyB64 = j.endpoints[0].private_key;
      if (j.endpoints?.[0]?.peers?.[0]?.public_key) out.wgExitPublicKeyB64 = j.endpoints[0].peers[0].public_key;
      const ss = j.inbounds?.find((i) => i.password)?.password;
      if (ss) out.ssRuexitPassword = ss;
    } catch {
      /* ignore */
    }
  }
  const sync = files["/etc/vpn-subs/synckey"]?.trim();
  if (sync) out.subscriptionSyncKey = sync;
  return out;
}

export function parseSecretsFromExitFiles(files: Record<string, string>): Partial<RelayPairSecrets> {
  const toml = files["/etc/vpn-relay/rathole-client.toml"] ?? "";
  const out: Partial<RelayPairSecrets> = {};
  const token = tomlQuoted(toml, "default_token");
  const pub = tomlQuoted(toml, "remote_public_key");
  if (token) out.ratholeToken = token;
  if (pub) out.noisePublicKeyB64 = pub;
  const fast =
    files["/etc/vpn-relay/fast.v6.json"] ?? files["/etc/vpn-relay/fast.v4.json"] ?? "";
  if (fast) {
    try {
      const j = JSON.parse(fast) as { endpoints?: { private_key?: string; peers?: { public_key?: string }[] }[] };
      if (j.endpoints?.[0]?.private_key) out.wgExitPrivateKeyB64 = j.endpoints[0].private_key;
      if (j.endpoints?.[0]?.peers?.[0]?.public_key) out.wgEntryPublicKeyB64 = j.endpoints[0].peers[0].public_key;
    } catch {
      /* ignore */
    }
  }
  const sync = files["/root/vpn-subs/synckey"]?.trim();
  if (sync) out.subscriptionSyncKey = sync;
  return out;
}

export function mergeImportedSecrets(a: Partial<RelayPairSecrets>, b: Partial<RelayPairSecrets>): RelayPairSecrets {
  const m = { ...a, ...b };
  return {
    ratholeToken: m.ratholeToken ?? randomToken(24),
    noisePrivateKeyB64: m.noisePrivateKeyB64 ?? "",
    noisePublicKeyB64: m.noisePublicKeyB64 ?? "",
    wgEntryPrivateKeyB64: m.wgEntryPrivateKeyB64 ?? "",
    wgEntryPublicKeyB64: m.wgEntryPublicKeyB64 ?? "",
    wgExitPrivateKeyB64: m.wgExitPrivateKeyB64 ?? "",
    wgExitPublicKeyB64: m.wgExitPublicKeyB64 ?? "",
    wgPresharedKeyB64: m.wgPresharedKeyB64,
    ssRuexitPassword: m.ssRuexitPassword ?? randomToken(16),
    subscriptionSyncKey: m.subscriptionSyncKey ?? randomToken(24),
    hy2ObfsPassword: m.hy2ObfsPassword,
    hy2ObfsPasswordB: m.hy2ObfsPasswordB,
  };
}

export function parseSubsUsersJson(raw: string | undefined): { displayName: string; token: string }[] {
  if (!raw) return [];
  try {
    const doc = JSON.parse(raw) as { users?: { name?: string; token?: string }[] };
    return (doc.users ?? [])
      .filter((u) => u.token && u.token.length >= 16)
      .map((u) => ({ displayName: u.name ?? "user", token: u.token! }));
  } catch {
    return [];
  }
}