import { patchClashRuDirect, patchSingboxRuDirect, patchXrayRuDirect } from "./routingPatch";

export type SubscriptionUserRecord = {
  name: string;
  token: string;
  upload: number;
  download: number;
  total: number;
  expire: number;
  /** base64-encoded share links (one per line) for sub.txt */
  linksB64Lines: string;
  xray: Record<string, unknown>;
  singbox: Record<string, unknown>;
  clash?: Record<string, unknown>;
};

export type SubscriptionBundleFiles = {
  "sub.txt": string;
  "xray.json": string;
  "singbox.json": string;
  "clash.yaml"?: string;
  "meta.json": string;
};

export function buildUserSubscriptionBundle(user: SubscriptionUserRecord): SubscriptionBundleFiles {
  const xray = patchXrayRuDirect(user.xray as Parameters<typeof patchXrayRuDirect>[0]);
  const singbox = patchSingboxRuDirect(user.singbox as Parameters<typeof patchSingboxRuDirect>[0]);
  const clash = user.clash
    ? patchClashRuDirect(user.clash as Parameters<typeof patchClashRuDirect>[0])
    : undefined;

  const meta = {
    name: user.name,
    upload: user.upload,
    download: user.download,
    total: user.total,
    expire: user.expire,
  };

  const files: SubscriptionBundleFiles = {
    "sub.txt": Buffer.from(user.linksB64Lines, "utf8").toString("base64"),
    "xray.json": JSON.stringify([xray], null, 2),
    "singbox.json": JSON.stringify(singbox, null, 2),
    "meta.json": JSON.stringify(meta),
  };
  if (clash) {
    files["clash.yaml"] = JSON.stringify(clash, null, 2);
  }
  return files;
}