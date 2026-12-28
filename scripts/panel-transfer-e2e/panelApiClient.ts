import { E2E_WEB_BASE_SLUG, SOURCE } from "./labConstants";

export type PanelApiClient = ReturnType<typeof createPanelApiClient>;

type Json = Record<string, unknown>;

export function createPanelApiClient(opts: {
  localHttpsPort?: number;
  panelHost: string;
  panelPort: number;
  webBaseSlug?: string;
}) {
  const slug = opts.webBaseSlug ?? E2E_WEB_BASE_SLUG;
  const localPort = opts.localHttpsPort ?? SOURCE.localHttpsPort;
  const origin =
    opts.panelPort === 443
      ? `https://${opts.panelHost}`
      : `https://${opts.panelHost}:${opts.panelPort}`;
  const prefix = slug ? `/${slug}` : "";
  const basePath = `${prefix}/api`;

  let cookie = "";

  async function request(
    path: string,
    init?: RequestInit & { skipAuth?: boolean },
  ): Promise<{ status: number; json: Json | null; text: string; headers: Headers }> {
    const headers = new Headers(init?.headers);
    if (!init?.skipAuth && cookie) {
      headers.set("cookie", cookie);
    }
    if (init?.body && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    headers.set("origin", origin);
    headers.set(
      "host",
      opts.panelPort === 443 ? opts.panelHost : `${opts.panelHost}:${opts.panelPort}`,
    );

    const url = `https://127.0.0.1:${localPort}${basePath}${path}`;
    const res = await fetch(url, {
      ...init,
      headers,
      // Bun fetch ignores NODE_TLS_REJECT_UNAUTHORIZED for lab HTTPS to localhost.
      tls: { rejectUnauthorized: false },
    });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) {
      cookie = setCookie.split(";")[0] ?? cookie;
    }
    const text = await res.text();
    let json: Json | null = null;
    try {
      json = JSON.parse(text) as Json;
    } catch {
      /* ignore */
    }
    return { status: res.status, json, text, headers: res.headers };
  }

  return {
    get origin() {
      return origin;
    },
    get cookie() {
      return cookie;
    },
  async login(username: string, password: string) {
      const r = await request("/auth/login", {
        method: "POST",
        skipAuth: true,
        body: JSON.stringify({ username, password }),
      });
      if (r.status !== 200) {
        throw new Error(`login failed (${r.status}): ${r.text.slice(0, 300)}`);
      }
    },
    getStatus() {
      return request("/panel-transfer/status");
    },
    getRole() {
      return request("/panel-transfer/role");
    },
    getJob(jobId: string) {
      return request(`/panel-transfer/jobs/${encodeURIComponent(jobId)}`);
    },
    postPreflight(body: Json) {
      return request("/panel-transfer/preflight", { method: "POST", body: JSON.stringify(body) });
    },
    postStandbyConfigure(body: Json) {
      return request("/panel-transfer/standby/configure", {
        method: "POST",
        body: JSON.stringify(body),
      });
    },
    postStandbySyncNow() {
      return request("/panel-transfer/standby/sync-now", { method: "POST", body: "{}" });
    },
    postSwitchPrimary(body: Json = {}) {
      return request("/panel-transfer/standby/switch-primary", {
        method: "POST",
        body: JSON.stringify(body),
      });
    },
    postPromote(body: Json = {}) {
      return request("/panel-transfer/promote", { method: "POST", body: JSON.stringify(body) });
    },
    postExecute(body: Json) {
      return request("/panel-transfer/execute", { method: "POST", body: JSON.stringify(body) });
    },
    postAckRetire(jobId: string) {
      return request(`/panel-transfer/jobs/${encodeURIComponent(jobId)}/acknowledge-retire`, {
        method: "POST",
        body: "{}",
      });
    },
    patchSettings(body: Json) {
      return request("/settings", { method: "PATCH", body: JSON.stringify(body) });
    },
    postProfile(body: Json) {
      return request("/profiles", { method: "POST", body: JSON.stringify(body) });
    },
    postMgmtTunnel(profileId: number, body: Json) {
      return request(`/profiles/${profileId}/mgmt-tunnel`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    },
    request,
  };
}

export async function pollPanelJob(
  client: PanelApiClient,
  jobId: string,
  opts?: { timeoutMs?: number; intervalMs?: number },
): Promise<Json> {
  const timeoutMs = opts?.timeoutMs ?? 1_800_000;
  const intervalMs = opts?.intervalMs ?? 2_000;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await client.getJob(jobId);
    if (r.status === 404) {
      throw new Error(`job not found: ${jobId}`);
    }
    const status = r.json?.status;
    if (status === "ok" || status === "fail") {
      return r.json ?? {};
    }
    await Bun.sleep(intervalMs);
  }
  throw new Error(`job ${jobId} timed out after ${timeoutMs}ms`);
}

export async function curlHttps(opts: {
  localPort: number;
  host: string;
  /** TLS port for the Host header (default 443 — omit suffix when 443). */
  tlsPort?: number;
  path: string;
  method?: string;
}): Promise<{ status: number; body: string }> {
  const { spawn } = await import("node:child_process");
  const method = opts.method ?? "GET";
  const tlsPort = opts.tlsPort ?? 443;
  const hostHeader =
    tlsPort === 443 ? opts.host : `${opts.host}:${tlsPort}`;
  const url = `https://127.0.0.1:${opts.localPort}${opts.path}`;
  return new Promise((resolve, reject) => {
    const args = [
      "-sk",
      "-o",
      "/dev/null",
      "-w",
      "%{http_code}",
      "-X",
      method,
      "-H",
      `Host: ${hostHeader}`,
      url,
    ];
    const child = spawn("curl", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (c) => (stdout += c.toString()));
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`curl failed (${code})`));
        return;
      }
      const status = Number(stdout.trim().slice(-3));
      resolve({ status, body: stdout });
    });
    child.on("error", reject);
  });
}