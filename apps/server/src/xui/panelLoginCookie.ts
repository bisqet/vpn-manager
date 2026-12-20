import {
  type PanelJson,
  PanelRequestError,
  withPanelTlsInsecureHttpFallback,
} from "./provisionChainClientAccess";

export function readSetCookieLines(headers: Headers): string[] {
  const extended = headers as unknown as { getSetCookie?: () => string[] };
  if (typeof extended.getSetCookie === "function") return extended.getSetCookie();
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

export function extractSessionCookieHeader(setCookieLines: string[]): string {
  for (const line of setCookieLines) {
    const match = /^3x-ui=([^;]+)/.exec(line.trim());
    if (match) return `3x-ui=${match[1]}`;
  }
  return "";
}

export async function readPanelJson(response: Response): Promise<PanelJson> {
  if (!response.ok) {
    throw new PanelRequestError(`panel HTTP ${response.status}`);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new PanelRequestError("panel returned non-JSON body");
  }
  if (body === null || typeof body !== "object") {
    throw new PanelRequestError("panel returned non-object JSON");
  }
  return body as PanelJson;
}

export function requireSuccess(json: PanelJson, fallbackMessage: string): void {
  if (json.success !== true) {
    throw new PanelRequestError(typeof json.msg === "string" && json.msg !== "" ? json.msg : fallbackMessage);
  }
}

function defaultPanelFetchFn(): typeof fetch {
  const baseFetch = fetch;
  if (process.env.RELAY_E2E_LOCAL_XRAY === "1") {
    return (input, init) =>
      baseFetch(input, { ...init, signal: AbortSignal.timeout(25_000) });
  }
  return baseFetch;
}

export async function fetchPanelCsrf(
  url: string,
  fetchFn: typeof fetch,
  cookieHeader = "",
): Promise<{ csrfToken: string; preCookie: string }> {
  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: {
        accept: "text/html",
        ...(cookieHeader ? { cookie: cookieHeader } : {}),
      },
    });
    if (!res.ok) return { csrfToken: "", preCookie: "" };
    const preCookie = extractSessionCookieHeader(readSetCookieLines(res.headers));
    const html = await res.text();
    const m = /<meta\s+name=["']csrf-token["']\s+content=["']([^"']+)["']/i.exec(html);
    return { csrfToken: m?.[1] ?? "", preCookie };
  } catch {
    return { csrfToken: "", preCookie: "" };
  }
}

export async function loginCookie(input: {
  panelBaseUrl: string;
  adminUsername: string;
  adminPassword: string;
  fetchFn?: typeof fetch;
}): Promise<{ base: string; cookieHeader: string; csrfToken?: string }> {
  const fetchFn = input.fetchFn ?? defaultPanelFetchFn();
  return withPanelTlsInsecureHttpFallback(input.panelBaseUrl, async (base) => {
    const loginUrl = new URL("login", base).href;
    const loginBody = new URLSearchParams({
      username: input.adminUsername,
      password: input.adminPassword,
      twoFactorCode: "",
    });

    let loginResponse = await fetchFn(loginUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
        accept: "application/json",
      },
      body: loginBody.toString(),
    });

    let preCookie = "";
    let csrfToken = "";
    if (loginResponse.status === 403) {
      const pre = await fetchPanelCsrf(base, fetchFn);
      preCookie = pre.preCookie;
      csrfToken = pre.csrfToken;
      if (csrfToken || preCookie) {
        loginResponse = await fetchFn(loginUrl, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
            accept: "application/json",
            origin: new URL(base).origin,
            referer: base,
            ...(preCookie ? { cookie: preCookie } : {}),
            ...(csrfToken ? { "x-csrf-token": csrfToken } : {}),
          },
          body: loginBody.toString(),
        });
      }
    }

    const loginJson = await readPanelJson(loginResponse);
    requireSuccess(loginJson, "login failed");

    let cookieHeader = extractSessionCookieHeader(readSetCookieLines(loginResponse.headers)) || preCookie;
    if (!cookieHeader) {
      throw new PanelRequestError("login succeeded but session cookie (3x-ui) was not set");
    }
    if (csrfToken) {
      const post = await fetchPanelCsrf(new URL("panel/", base).href, fetchFn, cookieHeader);
      if (post.preCookie) cookieHeader = post.preCookie;
      if (post.csrfToken) csrfToken = post.csrfToken;
    }
    return csrfToken ? { base, cookieHeader, csrfToken } : { base, cookieHeader };
  });
}
