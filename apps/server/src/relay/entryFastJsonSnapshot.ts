import type { RelayPairSecrets } from "./types";

/** Re-emit imported entry fast.json verbatim while refreshing secret fields only. */
export function applySecretsToEntryFastJsonSnapshot(
  snapshot: string,
  secrets: RelayPairSecrets,
): string {
  const doc = JSON.parse(snapshot) as {
    endpoints?: {
      private_key?: string;
      peers?: { public_key?: string; pre_shared_key?: string }[];
    }[];
    inbounds?: Record<string, unknown>[];
  };
  const ep = doc.endpoints?.[0];
  if (ep) {
    ep.private_key = secrets.wgEntryPrivateKeyB64;
    const peer = ep.peers?.[0];
    if (peer) {
      peer.public_key = secrets.wgExitPublicKeyB64;
      if (secrets.wgPresharedKeyB64) peer.pre_shared_key = secrets.wgPresharedKeyB64;
      else delete peer.pre_shared_key;
    }
  }
  for (const ib of doc.inbounds ?? []) {
    if (ib.type === "shadowsocks" && ib.tag === "ss-ruexit") {
      ib.password = secrets.ssRuexitPassword;
    }
    if (ib.tag === "hy2-fast" || ib.type === "hysteria2") {
      const users = (ib.users as { name?: string; password?: string }[] | undefined) ?? [];
      for (const u of users) {
        if (u.name && secrets.hy2EntryUserPasswords?.[u.name]) {
          u.password = secrets.hy2EntryUserPasswords[u.name];
        }
      }
      const obfs = ib.obfs as { password?: string } | undefined;
      if (obfs && secrets.hy2ObfsPassword) obfs.password = secrets.hy2ObfsPassword;
    }
  }
  const pretty = JSON.stringify(doc, null, 2);
  return pretty.endsWith("\n") ? pretty : `${pretty}\n`;
}