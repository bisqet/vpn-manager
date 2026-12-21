import { patchClashRuDirect, patchSingboxRuDirect, patchXrayRuDirect } from "./routingPatch";

/** sub.txt on disk: single base64 layer over plain share URL lines. */
export function encodeSubTxtBody(plainShareLines: string): string {
  const body = plainShareLines.endsWith("\n") ? plainShareLines : plainShareLines ? `${plainShareLines}\n` : "";
  return Buffer.from(body, "utf8").toString("base64");
}

export type SubscriptionUserRecord = {
  name: string;
  token: string;
  upload: number;
  download: number;
  total: number;
  expire: number;
  /** Exact sub.txt body: base64(plain share URLs, one per line, trailing newline) */
  subTxtBody: string;
  xray: Record<string, unknown>;
  singbox: Record<string, unknown>;
  hiddify?: Record<string, unknown>;
  clash?: Record<string, unknown>;
};

export type SubscriptionBundleFiles = {
  "sub.txt": string;
  "xray.json": string;
  "singbox.json": string;
  "hiddify.json"?: string;
  "clash.yaml"?: string;
  "meta.json": string;
};

export function buildUserSubscriptionBundle(user: SubscriptionUserRecord): SubscriptionBundleFiles {
  const xray = patchXrayRuDirect(user.xray as Parameters<typeof patchXrayRuDirect>[0]);
  const singbox = patchSingboxRuDirect(user.singbox as Parameters<typeof patchSingboxRuDirect>[0]);
  const hiddify = user.hiddify
    ? patchSingboxRuDirect(user.hiddify as Parameters<typeof patchSingboxRuDirect>[0])
    : singbox;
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
    "sub.txt": user.subTxtBody,
    "xray.json": JSON.stringify([xray], null, 2),
    "singbox.json": JSON.stringify(singbox, null, 2),
    "hiddify.json": JSON.stringify(hiddify, null, 2),
    "meta.json": JSON.stringify(meta),
  };
  if (clash) {
    files["clash.yaml"] = JSON.stringify(clash, null, 2);
  }
  return files;
}