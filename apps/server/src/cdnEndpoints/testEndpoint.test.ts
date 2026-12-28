import { describe, expect, test } from "bun:test";
import type { CdnEndpointRow } from "./schema";
import type { SshExecFn } from "../vpn/sshExec";
import {
  buildCdnPublicHttpProbeUrl,
  cdnPublicHttpProbeRequest,
  normalizeCdnXhttpProbePath,
  runCdnEndpointTest,
  stepHttp,
  stepOrigin,
} from "./testEndpoint";

function minimalRow(overrides: Partial<CdnEndpointRow> = {}): CdnEndpointRow {
  return {
    id: 1,
    label: "test",
    provider: "bunny",
    origin_profile_id: 1,
    delivery_domain: "cdn.example.test",
    cdn_cname_target: null,
    xhttp_path: "/assets/v2/feed-e1",
    vlessenc_enabled: 0,
    vlessenc_server_decryption: "",
    vlessenc_client_encryption: "",
    origin_lockdown: "prep",
    quota_guard_enabled: 0,
    monthly_quota_gb: 100,
    listen_port: 28443,
    service_name: "xray-cdn-e1",
    nginx_conf_name: "vpn-manager-cdn-e1.conf",
    roles_json: '["client-bypass"]',
    edge_token_hex: "aa",
    notes: null,
    last_test_json: null,
    created_at: "2026-01-01 00:00:00",
    updated_at: "2026-01-01 00:00:00",
    ...overrides,
  };
}

const sshTarget = {
  host: "203.0.113.1",
  port: 22,
  user: "root",
  credential: { kind: "password" as const, password: "pw" },
};

describe("normalizeCdnXhttpProbePath", () => {
  test("ensures exactly one trailing slash", () => {
    expect(normalizeCdnXhttpProbePath("/assets/v2/feed-e1")).toBe("/assets/v2/feed-e1/");
    expect(normalizeCdnXhttpProbePath("/assets/v2/feed-e1/")).toBe("/assets/v2/feed-e1/");
    expect(normalizeCdnXhttpProbePath("/assets/v2/feed-e1///")).toBe("/assets/v2/feed-e1/");
    expect(normalizeCdnXhttpProbePath("assets/v2/feed-e1")).toBe("/assets/v2/feed-e1/");
  });
});

describe("cdn public HTTP probe", () => {
  test("URL ends with slash and carries no X-Edge-Token", () => {
    const row = minimalRow();
    const { url, init } = cdnPublicHttpProbeRequest(row.delivery_domain, row.xhttp_path);
    expect(url).toBe("https://cdn.example.test/assets/v2/feed-e1/");
    expect(url.endsWith("/")).toBe(true);
    expect(buildCdnPublicHttpProbeUrl(row.delivery_domain, row.xhttp_path)).toBe(url);
    const headers = new Headers(init.headers);
    expect(headers.get("X-Edge-Token")).toBeNull();
  });
});

describe("stepHttp", () => {
  test("HTTP 400 passes", async () => {
    const row = minimalRow();
    const step = await runCdnEndpointTest({
      row,
      probes: {
        dns: async () => ({ id: "dns", ok: true, detail: "ok" }),
        tls: async () => ({ id: "tls", ok: true, detail: "ok" }),
        http: async () => ({ id: "http", ok: true, detail: "HTTP 400" }),
      },
    });
    expect(step.steps.find((s) => s.id === "http")?.ok).toBe(true);
  });

  test.each([404, 403, 200, 502] as const)("HTTP %i fails", async (status) => {
    const row = minimalRow({ origin_lockdown: status === 404 ? "prep" : "prep" });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const { url, init: probeInit } = cdnPublicHttpProbeRequest(row.delivery_domain, row.xhttp_path);
      expect(input).toBe(url);
      expect(new Headers(init?.headers).get("X-Edge-Token")).toBeNull();
      expect(probeInit.method).toBe("GET");
      return new Response("", {
        status,
        headers: status === 400 ? { "X-Padding": "1" } : undefined,
      });
    }) as typeof fetch;
    try {
      const step = await stepHttp(row.delivery_domain, row);
      expect(step.ok).toBe(false);
      if (status === 404) {
        expect(step.detail).toContain("HTTP 404");
      } else if (status === 502) {
        expect(step.detail).toContain("cannot reach the origin");
      } else {
        expect(step.detail).toBe(`HTTP ${status}`);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("HTTP 404 with origin_lockdown enforced explains edge token routing", async () => {
    const row = minimalRow({ origin_lockdown: "enforced" });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("", { status: 404 })) as typeof fetch;
    try {
      const step = await stepHttp(row.delivery_domain, row);
      expect(step.ok).toBe(false);
      expect(step.detail).toContain("X-Edge-Token");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("HTTP 400 passes via fetch stub", async () => {
    const row = minimalRow();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("x", { status: 400, headers: { "X-Padding": "pad" } })) as typeof fetch;
    try {
      const step = await stepHttp(row.delivery_domain, row);
      expect(step.ok).toBe(true);
      expect(step.detail).toBe("HTTP 400");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("stepTls", () => {
  test("TLS untrusted fails", async () => {
    const result = await runCdnEndpointTest({
      row: minimalRow(),
      probes: {
        dns: async () => ({ id: "dns", ok: true, detail: "ok" }),
        tls: async () => ({
          id: "tls",
          ok: false,
          detail: "unable to verify the first certificate",
        }),
        http: async () => ({ id: "http", ok: true, detail: "HTTP 400" }),
      },
    });
    const tls = result.steps.find((s) => s.id === "tls");
    expect(tls?.ok).toBe(false);
    expect(result.ok).toBe(false);
  });
});

describe("stepOrigin", () => {
  function mockSsh(stdout: string, code = 0): SshExecFn {
    return async () => ({ code, stdout, stderr: "" });
  }

  test("inactive service fails", async () => {
    const step = await stepOrigin(
      minimalRow(),
      mockSsh("service=inactive\nlocal_http=400\n"),
      sshTarget,
    );
    expect(step.ok).toBe(false);
  });

  test("active service with 400 local probe passes", async () => {
    const step = await stepOrigin(
      minimalRow(),
      mockSsh("service=active\nquota_state=missing\nlocal_http=400\n"),
      sshTarget,
    );
    expect(step.ok).toBe(true);
  });

  test("local probe failure fails", async () => {
    const step = await stepOrigin(
      minimalRow(),
      mockSsh("service=active\nlocal_http=404\n"),
      sshTarget,
    );
    expect(step.ok).toBe(false);
  });

  test("quota stopped_by_quota is informational only when service active", async () => {
    const step = await stepOrigin(
      minimalRow(),
      mockSsh("service=active\nquota_month=2026-01 total_bytes=999 stopped=True\nlocal_http=400\n"),
      sshTarget,
    );
    expect(step.ok).toBe(true);
    expect(step.detail).toContain("stopped=True");
  });

  test("SSH throw fails", async () => {
    const sshExec: SshExecFn = async () => {
      throw new Error("connection refused");
    };
    const step = await stepOrigin(minimalRow(), sshExec, sshTarget);
    expect(step.ok).toBe(false);
    expect(step.detail).toContain("connection refused");
  });

  test("origin probe script quotes service and curl URL safely", async () => {
    let captured = "";
    const sshExec: SshExecFn = async (args) => {
      captured = args.remoteScript;
      return { code: 0, stdout: "service=active\nlocal_http=400\n", stderr: "" };
    };
    await stepOrigin(minimalRow({ service_name: "svc'name", xhttp_path: "/p'ath" }), sshExec, sshTarget);
    expect(captured).toContain("'svc'\\''name.service'");
    expect(captured).toMatch(/curl.*'http:\/\/127\.0\.0\.1:28443\/p'\\''ath\/'/);
    expect(captured).toMatch(/curl -s -o \/dev\/null -w '%\{http_code\}'/);
  });
});