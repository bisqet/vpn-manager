import type { Database } from "bun:sqlite";
import { httpStatusMeansReachable } from "../net/panelReachabilityProbe";
import type { ProbeTarget } from "./probeTargets";
import type { ProbeSample } from "./types";

export type TcpConnectFn = (host: string, port: number, timeoutMs: number) => Promise<{ ok: boolean; latencyMs: number }>;

export async function defaultTcpConnect(
  host: string,
  port: number,
  timeoutMs: number,
): Promise<{ ok: boolean; latencyMs: number }> {
  const started = performance.now();
  return new Promise((resolve) => {
    const timer = setTimeout(
      () => resolve({ ok: false, latencyMs: Math.round(performance.now() - started) }),
      timeoutMs,
    );
  void Bun.connect({
      hostname: host,
      port,
      socket: {
        open(sock) {
          clearTimeout(timer);
          sock.end();
          resolve({ ok: true, latencyMs: Math.round(performance.now() - started) });
        },
        data() {},
        connectError() {
          clearTimeout(timer);
          resolve({ ok: false, latencyMs: Math.round(performance.now() - started) });
        },
      },
    }).catch(() => {
      clearTimeout(timer);
      resolve({ ok: false, latencyMs: Math.round(performance.now() - started) });
    });
  });
}

export type ProbeDeps = {
  fetchFn?: typeof fetch;
  tcpConnect?: TcpConnectFn;
  timeoutMs?: number;
};

export async function runTargetProbe(
  target: ProbeTarget,
  deps: ProbeDeps = {},
): Promise<ProbeSample> {
  const at = new Date().toISOString();
  const timeoutMs = deps.timeoutMs ?? 4000;
  const fetchFn = deps.fetchFn ?? fetch;

  if (target.probeUrl) {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), timeoutMs);
    const started = performance.now();
    try {
      const res = await fetchFn(target.probeUrl, { method: "HEAD", signal: controller.signal });
      clearTimeout(t);
      const latencyMs = Math.round(performance.now() - started);
      const ok = httpStatusMeansReachable(res.status) || res.status === 405;
      return { at, ok, latencyMs, detail: ok ? null : `HTTP ${res.status}` };
    } catch (err) {
      clearTimeout(t);
      return {
        at,
        ok: false,
        latencyMs: Math.round(performance.now() - started),
        detail: err instanceof Error ? err.message.slice(0, 120) : "fetch failed",
      };
    }
  }

  const tcp = deps.tcpConnect ?? defaultTcpConnect;
  const result = await tcp(target.host, target.port, timeoutMs);
  return {
    at,
    ok: result.ok,
    latencyMs: result.ok ? result.latencyMs : null,
    detail: result.ok ? null : "TCP connect failed",
  };
}

export function readRelayHealthDetail(db: Database, relayPairId: number): string | null {
  const row = db
    .query<{ health_json: string | null }, [number]>(`SELECT health_json FROM relay_pairs WHERE id = ?`)
    .get(relayPairId);
  if (!row?.health_json) return null;
  try {
    const h = JSON.parse(row.health_json) as { detail?: string | null; backboneV4Healthy?: boolean | null };
    if (h.backboneV4Healthy === false) return h.detail ?? "backbone unhealthy";
    return null;
  } catch {
    return null;
  }
}