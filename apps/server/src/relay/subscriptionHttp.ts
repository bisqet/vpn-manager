import { pickSubscriptionFormat, SUBSCRIPTION_FORMAT_FILES, type SubscriptionFormat } from "./subscriptionUa";

export type SubscriptionRequest = {
  path: string;
  userAgent: string | null;
};

export type SubscriptionResolveResult =
  | { ok: false; status: 404 }
  | {
      ok: true;
      token: string;
      format: SubscriptionFormat;
      explicitSuffix: string | null;
    };

const TOKEN_PATH =
  /^\/sub\/([A-Za-z0-9_-]{16,64})(?:\/(json|singbox|clash|raw|b64|links))?\/?$/;

export function parseSubscriptionPath(path: string): SubscriptionResolveResult {
  const m = path.split("?")[0]!.match(TOKEN_PATH);
  if (!m) {
    return { ok: false, status: 404 };
  }
  const format = pickSubscriptionFormat(null, m[2] ?? null);
  return {
    ok: true,
    token: m[1]!,
    format,
    explicitSuffix: m[2] ?? null,
  };
}

export function resolveSubscriptionFormat(req: SubscriptionRequest): SubscriptionFormat {
  const parsed = parseSubscriptionPath(req.path);
  if (!parsed.ok) {
    return "b64";
  }
  return pickSubscriptionFormat(req.userAgent, parsed.explicitSuffix);
}

export function subscriptionResponseHeaders(meta: {
  name: string;
  upload: number;
  download: number;
  total: number;
  expire: number;
  format: SubscriptionFormat;
}): Record<string, string> {
  const file = SUBSCRIPTION_FORMAT_FILES[meta.format];
  const titleB64 = Buffer.from(meta.name, "utf8").toString("base64");
  return {
    "Content-Type": file.contentType,
    "Cache-Control": "no-store",
    Vary: "User-Agent",
    "X-Sub-Format": meta.format,
    "profile-title": `base64:${titleB64}`,
    "profile-update-interval": "1",
    "subscription-userinfo": `upload=${meta.upload}; download=${meta.download}; total=${meta.total}; expire=${meta.expire}`,
    "content-disposition": `attachment; filename="${meta.name}"`,
  };
}