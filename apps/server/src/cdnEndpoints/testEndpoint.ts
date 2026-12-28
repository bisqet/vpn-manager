import { resolve4, resolve6, resolveCname } from "node:dns/promises";
import { connect } from "node:tls";
import type { Database } from "bun:sqlite";
import type { CdnEndpointRow } from "./schema";
import type { SshExecFn } from "../vpn/sshExec";

export type CdnTestStep = {
  id: "dns" | "tls" | "http" | "origin";
  ok: boolean;
  detail: string;
};

export type CdnEndpointTestResult = {
  ok: boolean;
  steps: CdnTestStep[];
  testedAt: string;
};

export type CdnEndpointTestProbes = {
  dns?: (domain: string) => Promise<CdnTestStep>;
  tls?: (domain: string) => Promise<CdnTestStep>;
  http?: (args: { domain: string; row: CdnEndpointRow }) => Promise<CdnTestStep>;
};

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Normalize xhttp path for XHTTP packet-up probes: exactly one trailing slash. */
export function normalizeCdnXhttpProbePath(path: string): string {
  const withLeading = path.startsWith("/") ? path : `/${path}`;
  return `${withLeading.replace(/\/+$/, "")}/`;
}

export function buildCdnPublicHttpProbeUrl(domain: string, xhttpPath: string): string {
  return `https://${domain}${normalizeCdnXhttpProbePath(xhttpPath)}`;
}

export function cdnPublicHttpProbeRequest(domain: string, xhttpPath: string): { url: string; init: RequestInit } {
  return {
    url: buildCdnPublicHttpProbeUrl(domain, xhttpPath),
    init: {
      method: "GET",
      redirect: "manual",
    },
  };
}

export async function stepDns(domain: string): Promise<CdnTestStep> {
  try {
    const parts: string[] = [];
    try {
      const cname = await resolveCname(domain);
      parts.push(...cname.map((v) => `CNAME ${v}`));
    } catch {
      // no cname
    }
    try {
      parts.push(...(await resolve4(domain)).map((v) => `A ${v}`));
    } catch {
      // no A
    }
    try {
      parts.push(...(await resolve6(domain)).map((v) => `AAAA ${v}`));
    } catch {
      // no AAAA
    }
    return {
      id: "dns",
      ok: parts.length > 0,
      detail: parts.length ? parts.slice(0, 6).join(", ") : "no DNS records found",
    };
  } catch (e) {
    return { id: "dns", ok: false, detail: e instanceof Error ? e.message : "DNS lookup failed" };
  }
}

export function stepTls(domain: string): Promise<CdnTestStep> {
  return new Promise((resolve) => {
    const socket = connect(
      { host: domain, port: 443, servername: domain, rejectUnauthorized: false, timeout: 12_000 },
      () => {
        // Handshake complete; secureConnect handler performs verification.
      },
    );

    const finish = (step: CdnTestStep) => {
      socket.removeAllListeners();
      if (!socket.destroyed) socket.destroy();
      resolve(step);
    };

    socket.on("secureConnect", () => {
      const cert = socket.getPeerCertificate();
      const notExpired = Boolean(cert?.valid_to && new Date(cert.valid_to) > new Date());
      const ok = socket.authorized === true && notExpired;
      if (ok) {
        finish({
          id: "tls",
          ok: true,
          detail: `certificate valid until ${cert.valid_to}`,
        });
        return;
      }
      const authErr = socket.authorizationError;
      const detailParts: string[] = [];
      if (authErr) detailParts.push(String(authErr));
      if (!notExpired) {
        detailParts.push(cert?.valid_to ? `certificate expired ${cert.valid_to}` : "certificate expired or missing");
      } else if (socket.authorized !== true && !authErr) {
        detailParts.push("certificate not authorized");
      }
      finish({
        id: "tls",
        ok: false,
        detail: detailParts.join("; ") || "TLS verification failed",
      });
    });

    socket.on("error", (err) => {
      finish({ id: "tls", ok: false, detail: err.message });
    });
    socket.on("timeout", () => {
      finish({ id: "tls", ok: false, detail: "TLS handshake timed out" });
    });
  });
}

async function drainResponseBody(res: Response): Promise<void> {
  try {
    await res.arrayBuffer();
  } catch {
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
  }
}

export async function stepHttp(domain: string, row: CdnEndpointRow): Promise<CdnTestStep> {
  const { url, init } = cdnPublicHttpProbeRequest(domain, row.xhttp_path);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    clearTimeout(timer);
    await drainResponseBody(res);

    if (res.status === 400) {
      return { id: "http", ok: true, detail: "HTTP 400" };
    }
    if (res.status === 404 && row.origin_lockdown === "enforced") {
      return {
        id: "http",
        ok: false,
        detail:
          "HTTP 404: the CDN may not be adding the X-Edge-Token header, or the path is not routed to the origin",
      };
    }
    if (res.status >= 500 && res.status < 600) {
      return {
        id: "http",
        ok: false,
        detail: `HTTP ${res.status}: the CDN cannot reach the origin`,
      };
    }
    return { id: "http", ok: false, detail: `HTTP ${res.status}` };
  } catch (e) {
    clearTimeout(timer);
    return {
      id: "http",
      ok: false,
      detail: e instanceof Error ? e.message : "HTTP request failed",
    };
  }
}

function buildOriginProbeScript(row: CdnEndpointRow): string {
  const svc = shellQuote(`${row.service_name}.service`);
  const probeUrl = shellQuote(
    `http://127.0.0.1:${row.listen_port}${normalizeCdnXhttpProbePath(row.xhttp_path)}`,
  );
  return `set -uo pipefail
SVC=${svc}
if systemctl is-active "$SVC" >/dev/null 2>&1; then
  echo "service=active"
else
  echo "service=inactive"
fi
if [ -f /var/lib/cdn-quota-guard/state.json ]; then
  python3 - <<'PY'
import json
try:
  with open("/var/lib/cdn-quota-guard/state.json") as f:
    s=json.load(f)
  print("quota_month=%s total_bytes=%s stopped=%s" % (s.get("month"), s.get("total_bytes"), s.get("stopped_by_quota")))
except Exception as e:
  print("quota_read_error=%s" % e)
PY
else
  echo "quota_state=missing"
fi
local_http=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 ${probeUrl} || echo "000")
echo "local_http=$local_http"
`;
}

function parseLocalHttp(stdout: string): string | null {
  const m = stdout.match(/local_http=(\d+)/);
  return m ? m[1]! : null;
}

export async function stepOrigin(
  row: CdnEndpointRow,
  sshExec: SshExecFn | undefined,
  sshTarget: { host: string; port: number; user: string; credential: import("../vpn/sshCredential").DecodedSshCredential } | null,
): Promise<CdnTestStep> {
  if (!sshExec || !sshTarget) {
    return { id: "origin", ok: false, detail: "SSH not configured for origin probe" };
  }
  try {
    const r = await sshExec({
      ...sshTarget,
      timeoutMs: 30_000,
      remoteScript: buildOriginProbeScript(row),
    });
    const detail = `${r.stdout.trim()}${r.stderr ? ` stderr: ${r.stderr.trim()}` : ""}`.trim();
    const active = detail.includes("service=active");
    const localHttp = parseLocalHttp(r.stdout);
    const localOk = localHttp === "400";
    const ok = r.code === 0 && active && localOk;
    return {
      id: "origin",
      ok,
      detail: detail || `exit ${r.code}`,
    };
  } catch (e) {
    return {
      id: "origin",
      ok: false,
      detail: e instanceof Error ? e.message : "SSH origin probe failed",
    };
  }
}

export async function runCdnEndpointTest(opts: {
  row: CdnEndpointRow;
  sshExec?: SshExecFn;
  sshTarget?: { host: string; port: number; user: string; credential: import("../vpn/sshCredential").DecodedSshCredential } | null;
  probes?: CdnEndpointTestProbes;
}): Promise<CdnEndpointTestResult> {
  const domain = opts.row.delivery_domain;
  const probes = opts.probes;
  const steps = [
    probes?.dns ? await probes.dns(domain) : await stepDns(domain),
    probes?.tls ? await probes.tls(domain) : await stepTls(domain),
    probes?.http ? await probes.http({ domain, row: opts.row }) : await stepHttp(domain, opts.row),
    await stepOrigin(opts.row, opts.sshExec, opts.sshTarget ?? null),
  ];
  const ok = steps.every((s) => s.ok);
  return { ok, steps, testedAt: new Date().toISOString() };
}

export function persistCdnEndpointTest(db: Database, id: number, result: CdnEndpointTestResult): void {
  db.query(`UPDATE cdn_endpoints SET last_test_json = ?, updated_at = datetime('now') WHERE id = ?`).run(
    JSON.stringify(result),
    id,
  );
}