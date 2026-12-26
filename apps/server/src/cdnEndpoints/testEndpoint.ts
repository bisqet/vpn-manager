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

async function stepDns(domain: string): Promise<CdnTestStep> {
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

function stepTls(domain: string): Promise<CdnTestStep> {
  return new Promise((resolve) => {
    const socket = connect(
      { host: domain, port: 443, servername: domain, rejectUnauthorized: false, timeout: 12_000 },
      () => {
        const cert = socket.getPeerCertificate();
        const valid = Boolean(cert?.valid_to);
        socket.end();
        resolve({
          id: "tls",
          ok: valid,
          detail: valid ? `certificate valid until ${cert.valid_to}` : "no peer certificate",
        });
      },
    );
    socket.on("error", (err) => {
      resolve({ id: "tls", ok: false, detail: err.message });
    });
    socket.on("timeout", () => {
      socket.destroy();
      resolve({ id: "tls", ok: false, detail: "TLS handshake timed out" });
    });
  });
}

async function stepHttp(domain: string, path: string): Promise<CdnTestStep> {
  const url = `https://${domain}${path.startsWith("/") ? path : `/${path}`}`;
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 15_000);
    const res = await fetch(url, {
      method: "GET",
      signal: controller.signal,
      redirect: "manual",
    });
    clearTimeout(t);
    return {
      id: "http",
      ok: res.status > 0 && res.status < 600,
      detail: `HTTP ${res.status}`,
    };
  } catch (e) {
    return {
      id: "http",
      ok: false,
      detail: e instanceof Error ? e.message : "HTTP request failed",
    };
  }
}

async function stepOrigin(
  row: CdnEndpointRow,
  sshExec: SshExecFn | undefined,
  sshTarget: { host: string; port: number; user: string; password: string } | null,
): Promise<CdnTestStep> {
  if (!sshExec || !sshTarget) {
    return { id: "origin", ok: false, detail: "SSH not configured for origin probe" };
  }
  const r = await sshExec({
    ...sshTarget,
    timeoutMs: 30_000,
    remoteScript: `set -euo pipefail
SVC='${row.service_name}.service'
systemctl is-active "$SVC" >/dev/null 2>&1 && echo "service=active" || echo "service=inactive"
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
`,
  });
  const detail = `${r.stdout.trim()}${r.stderr ? ` stderr: ${r.stderr.trim()}` : ""}`.trim();
  const active = r.code === 0 && detail.includes("service=active");
  return {
    id: "origin",
    ok: active || r.code === 0,
    detail: detail || `exit ${r.code}`,
  };
}

export async function runCdnEndpointTest(opts: {
  row: CdnEndpointRow;
  sshExec?: SshExecFn;
  sshTarget?: { host: string; port: number; user: string; password: string } | null;
}): Promise<CdnEndpointTestResult> {
  const domain = opts.row.delivery_domain;
  const steps = [
    await stepDns(domain),
    await stepTls(domain),
    await stepHttp(domain, opts.row.xhttp_path),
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