import { withAppBase } from "../basePath";

export const authQueryKey = ["auth", "me"] as const;

export type AuthUser = {
  id: number;
  username: string;
};

export type AuthResponse = {
  user: AuthUser | null;
};

export type LoginResponse = {
  user: AuthUser;
};

export class ApiError extends Error {
  status: number;
  body: unknown;

  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

type ApiRequestInit = Omit<RequestInit, "body"> & {
  body?: BodyInit | Record<string, unknown> | undefined;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBodyInit(value: unknown): value is BodyInit {
  return (
    typeof value === "string" ||
    value instanceof Blob ||
    value instanceof FormData ||
    value instanceof URLSearchParams ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value)
  );
}

async function readResponseBody(response: Response): Promise<unknown> {
  if (response.status === 204) {
    return null;
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    return response.json();
  }

  return response.text();
}

export async function apiFetch<T>(path: string, init: ApiRequestInit = {}): Promise<T> {
  const { body, headers, ...rest } = init;

  const requestHeaders = new Headers(headers);
  let requestBody: BodyInit | undefined;

  if (body !== undefined) {
    if (isBodyInit(body)) {
      requestBody = body;
    } else if (isPlainObject(body)) {
      requestHeaders.set("Content-Type", "application/json");
      requestBody = JSON.stringify(body);
    } else {
      requestBody = String(body);
    }
  }

  const response = await fetch(withAppBase(path), {
    ...rest,
    body: requestBody,
    credentials: "include",
    headers: requestHeaders,
  });

  const responseBody = await readResponseBody(response);
  if (!response.ok) {
    const message =
      isPlainObject(responseBody) && typeof responseBody.error === "string"
        ? responseBody.error
        : response.statusText || "Request failed";
    throw new ApiError(message, response.status, responseBody);
  }

  return responseBody as T;
}

export function fetchCurrentUser() {
  return apiFetch<AuthResponse>("/api/auth/me");
}

export function login(username: string, password: string, totpCode?: string) {
  return apiFetch<LoginResponse>("/api/auth/login", {
    method: "POST",
    body: { username, password, ...(totpCode ? { totpCode } : {}) },
  });
}

export function updateCredentials(body: {
  currentPassword: string;
  newUsername?: string;
  newPassword?: string;
}) {
  return apiFetch<LoginResponse>("/api/auth/credentials", {
    method: "POST",
    body,
  });
}

export function fetchAuthCapabilities() {
  return apiFetch<{ totpRequired: boolean }>("/api/auth/capabilities");
}

export function regenerateWebBasePath() {
  return apiFetch<AppSettingsDto>("/api/settings/security/regenerate-web-base-path", { method: "POST" });
}

export function fetchLoginAudit(limit = 50) {
  return apiFetch<{ entries: LoginAuditEntry[] }>(`/api/settings/security/login-audit?limit=${limit}`);
}

export function setupTotp() {
  return apiFetch<{ secret: string; otpauthUri: string }>("/api/settings/security/totp/setup", {
    method: "POST",
  });
}

export function enableTotp(code: string) {
  return apiFetch<{ ok: true; totpEnabled: boolean }>("/api/settings/security/totp/enable", {
    method: "POST",
    body: { code },
  });
}

export function disableTotp(code: string) {
  return apiFetch<{ ok: true; totpEnabled: boolean }>("/api/settings/security/totp/disable", {
    method: "POST",
    body: { code },
  });
}

export type SubscriptionBaseUrlSource = "database" | "env" | "none";

export type AppSettingsDto = {
  acmeEmail: string;
  vpnSshEnabled: boolean;
  sshKnownHostsFile: string | null;
  webBasePath: string;
  ipAllowlist: string;
  totpEnabled: boolean;
  subscriptionBaseUrl: string;
  effectiveSubscriptionBaseUrl: string;
  subscriptionBaseUrlSource: SubscriptionBaseUrlSource;
  autoStandbyOnNewServer: boolean;
  updatedAt: string;
};

export type LoginAuditEntry = {
  id: number;
  ip: string;
  username: string;
  outcome: "success" | "failure";
  reason: string;
  createdAtMs: number;
};

export const settingsQueryKey = ["settings"] as const;

export function fetchSettings() {
  return apiFetch<AppSettingsDto>("/api/settings");
}

export function patchSettings(
  patch: Partial<
    Pick<
      AppSettingsDto,
      | "acmeEmail"
      | "vpnSshEnabled"
      | "sshKnownHostsFile"
      | "webBasePath"
      | "ipAllowlist"
      | "subscriptionBaseUrl"
      | "autoStandbyOnNewServer"
    >
  >,
) {
  return apiFetch<AppSettingsDto>("/api/settings", { method: "PATCH", body: patch });
}
