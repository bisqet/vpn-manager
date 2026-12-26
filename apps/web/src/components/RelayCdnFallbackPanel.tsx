import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type CSSProperties } from "react";
import { apiFetch } from "../api/client";
import { YandexCdnVisualGuide } from "./YandexCdnVisualGuide";

export type CdnFallbackConfig = {
  enabled?: boolean;
  provider?: "yandex-cdn" | "vk-cdn" | "custom";
  deliveryDomain?: string;
  cdnCnameTarget?: string;
  xhttpPath?: string;
  uplinkHTTPMethod?: "GET" | "POST";
  uplinkDataPlacement?: "header" | "body";
  scMaxEachPostBytes?: number;
  scMinPostsIntervalMs?: number;
  vlessencEnabled?: boolean;
  hcDelayEnabled?: boolean;
  healthcheckDelayMs?: number;
  originLockdown?: "prep" | "enforced";
  xrayCdnListenHost?: string;
  xrayCdnListenPort?: number;
  quotaGuardEnabled?: boolean;
  monthlyQuotaGb?: number;
  quotaGuardInterval?: string;
  quotaGuardPort?: number;
  serviceName?: string;
  nginxConfName?: string;
  skipNginxOrigin?: boolean;
  skipXrayService?: boolean;
};

type InstructionsResponse = {
  instructions: {
    provider: string;
    deliveryDomain: string;
    originLockdown: string;
    clientCompatibilityNote: string;
    privacyNote: string;
    steps: {
      id: string;
      title: string;
      body: string;
      copyValues?: { label: string; value: string; secret?: boolean }[];
    }[];
  };
  secretsPreview: { edgeToken: string; vlessencClientEncryption: string };
};

type ProbeResponse = {
  ok: boolean;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  message: string;
};

type Props = {
  pairId: number;
  cdnFallback?: CdnFallbackConfig | null;
  onApplied?: () => void;
};

export default function RelayCdnFallbackPanel({ pairId, cdnFallback, onApplied }: Props) {
  const qc = useQueryClient();
  const cdnEnabled = Boolean(cdnFallback?.enabled);

  const [domain, setDomain] = useState(cdnFallback?.deliveryDomain ?? "");
  const [provider, setProvider] = useState<"yandex-cdn" | "vk-cdn" | "custom">(cdnFallback?.provider ?? "yandex-cdn");
  const [cnameTarget, setCnameTarget] = useState(cdnFallback?.cdnCnameTarget ?? "");
  const [lockdown, setLockdown] = useState<"prep" | "enforced">(cdnFallback?.originLockdown ?? "prep");
  const [xhttpPath, setXhttpPath] = useState(cdnFallback?.xhttpPath ?? "/assets/v2/feed");
  const [xrayCdnListenPort, setXrayCdnListenPort] = useState(String(cdnFallback?.xrayCdnListenPort ?? 20443));
  const [vlessencEnabled, setVlessencEnabled] = useState(cdnFallback?.vlessencEnabled ?? true);
  const [uplinkHTTPMethod, setUplinkHTTPMethod] = useState<"GET" | "POST">(cdnFallback?.uplinkHTTPMethod ?? "GET");
  const [uplinkDataPlacement, setUplinkDataPlacement] = useState<"header" | "body">(
    cdnFallback?.uplinkDataPlacement ?? "header",
  );
  const [quotaGuardEnabled, setQuotaGuardEnabled] = useState(cdnFallback?.quotaGuardEnabled ?? true);
  const [monthlyQuotaGb, setMonthlyQuotaGb] = useState(String(cdnFallback?.monthlyQuotaGb ?? 1000));
  const [quotaGuardInterval, setQuotaGuardInterval] = useState(cdnFallback?.quotaGuardInterval ?? "1h");
  const [quotaGuardPort, setQuotaGuardPort] = useState(String(cdnFallback?.quotaGuardPort ?? 443));
  const [hcDelayEnabled, setHcDelayEnabled] = useState(cdnFallback?.hcDelayEnabled ?? false);
  const [healthcheckDelayMs, setHealthcheckDelayMs] = useState(String(cdnFallback?.healthcheckDelayMs ?? 450));
  const [serviceName, setServiceName] = useState(cdnFallback?.serviceName ?? "xray-cdn");
  const [nginxConfName, setNginxConfName] = useState(cdnFallback?.nginxConfName ?? "vpn-manager-cdn-origin.conf");
  const [skipNginxOrigin, setSkipNginxOrigin] = useState(cdnFallback?.skipNginxOrigin ?? false);
  const [skipXrayService, setSkipXrayService] = useState(cdnFallback?.skipXrayService ?? false);
  const [reveal, setReveal] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [probeResult, setProbeResult] = useState<ProbeResponse | null>(null);

  useEffect(() => {
    setDomain(cdnFallback?.deliveryDomain ?? "");
    setProvider(cdnFallback?.provider ?? "yandex-cdn");
    setCnameTarget(cdnFallback?.cdnCnameTarget ?? "");
    setLockdown(cdnFallback?.originLockdown ?? "prep");
    setXhttpPath(cdnFallback?.xhttpPath ?? "/assets/v2/feed");
    setXrayCdnListenPort(String(cdnFallback?.xrayCdnListenPort ?? 20443));
    setVlessencEnabled(cdnFallback?.vlessencEnabled ?? true);
    setUplinkHTTPMethod(cdnFallback?.uplinkHTTPMethod ?? "GET");
    setUplinkDataPlacement(cdnFallback?.uplinkDataPlacement ?? "header");
    setQuotaGuardEnabled(cdnFallback?.quotaGuardEnabled ?? true);
    setMonthlyQuotaGb(String(cdnFallback?.monthlyQuotaGb ?? 1000));
    setQuotaGuardInterval(cdnFallback?.quotaGuardInterval ?? "1h");
    setQuotaGuardPort(String(cdnFallback?.quotaGuardPort ?? 443));
    setHcDelayEnabled(cdnFallback?.hcDelayEnabled ?? false);
    setHealthcheckDelayMs(String(cdnFallback?.healthcheckDelayMs ?? 450));
    setServiceName(cdnFallback?.serviceName ?? "xray-cdn");
    setNginxConfName(cdnFallback?.nginxConfName ?? "vpn-manager-cdn-origin.conf");
    setSkipNginxOrigin(cdnFallback?.skipNginxOrigin ?? false);
    setSkipXrayService(cdnFallback?.skipXrayService ?? false);
    setProbeResult(null);
  }, [pairId, cdnFallback]);

  const instructionsQuery = useQuery({
    queryKey: ["relay-pairs", pairId, "cdn-instructions", reveal],
    queryFn: () =>
      apiFetch<InstructionsResponse>(
        `/api/relay-pairs/${pairId}/cdn-fallback/instructions${reveal ? "?revealSecrets=1" : ""}`,
      ),
    enabled: cdnEnabled,
    retry: false,
  });

  function buildPayload(): Record<string, unknown> {
    const port = Number(xrayCdnListenPort) || 20443;
    const quotaGb = Number(monthlyQuotaGb) || 1000;
    const qPort = Number(quotaGuardPort) || 443;
    const delayMs = Number(healthcheckDelayMs) || 450;
    return {
      enabled: true,
      provider,
      deliveryDomain: domain.trim(),
      cdnCnameTarget: cnameTarget.trim() || undefined,
      originLockdown: lockdown,
      xhttpPath: xhttpPath.trim() || "/assets/v2/feed",
      xrayCdnListenPort: port,
      vlessencEnabled,
      uplinkHTTPMethod,
      uplinkDataPlacement,
      quotaGuardEnabled,
      monthlyQuotaGb: quotaGb,
      quotaGuardInterval: quotaGuardInterval.trim() || "1h",
      quotaGuardPort: qPort,
      hcDelayEnabled,
      healthcheckDelayMs: delayMs,
      serviceName: serviceName.trim() || "xray-cdn",
      nginxConfName: nginxConfName.trim() || "vpn-manager-cdn-origin.conf",
      skipNginxOrigin,
      skipXrayService,
    };
  }

  const saveMutation = useMutation({
    mutationFn: () =>
      apiFetch(`/api/relay-pairs/${pairId}/cdn-fallback`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cdnFallback: buildPayload() }),
      }),
    onSuccess: () => {
      setMessage("CDN fallback saved. Click 'Save & Apply to exit' or Apply to deploy to the exit server.");
      qc.invalidateQueries({ queryKey: ["relay-pairs"] });
      qc.invalidateQueries({ queryKey: ["relay-pairs", pairId, "cdn-instructions"] });
    },
    onError: (e: Error) => setMessage(e.message),
  });

  const saveAndApplyMutation = useMutation({
    mutationFn: async () => {
      await apiFetch(`/api/relay-pairs/${pairId}/cdn-fallback`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cdnFallback: buildPayload() }),
      });
      return apiFetch(`/api/relay-pairs/${pairId}/apply`, { method: "POST" });
    },
    onSuccess: () => {
      setMessage("CDN fallback saved and applied to exit server.");
      qc.invalidateQueries({ queryKey: ["relay-pairs"] });
      qc.invalidateQueries({ queryKey: ["relay-pairs", pairId, "cdn-instructions"] });
      onApplied?.();
    },
    onError: (e: Error) => setMessage(`Save & Apply failed: ${e.message}`),
  });

  const disableMutation = useMutation({
    mutationFn: () =>
      apiFetch(`/api/relay-pairs/${pairId}/cdn-fallback`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cdnFallback: { enabled: false } }),
      }),
    onSuccess: () => {
      setMessage("CDN fallback disabled (no-op render on next apply).");
      setProbeResult(null);
      qc.invalidateQueries({ queryKey: ["relay-pairs"] });
    },
    onError: (e: Error) => setMessage(e.message),
  });

  const probeMutation = useMutation({
    mutationFn: () =>
      apiFetch<ProbeResponse>(`/api/relay-pairs/${pairId}/cdn-fallback/probe`, {
        method: "POST",
      }),
    onSuccess: (res) => {
      setProbeResult(res);
      setMessage(res.message);
    },
    onError: (e: Error) => setMessage(`CDN probe failed: ${e.message}`),
  });

  async function copy(text: string) {
    await navigator.clipboard.writeText(text);
    setMessage("Copied to clipboard.");
  }

  const busy = saveMutation.isPending || saveAndApplyMutation.isPending || disableMutation.isPending;

  return (
    <div style={{ marginTop: 24, paddingTop: 16, borderTop: "1px solid #e5e7eb" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 8 }}>
        <h3 style={{ margin: 0 }}>CDN fallback (обход БС)</h3>
        <span style={cdnEnabled ? badgeOn : badgeOff}>{cdnEnabled ? "Enabled" : "Disabled"}</span>
      </div>
      <p style={{ fontSize: "0.9rem", color: "#4b5563", maxWidth: 720, marginTop: 0 }}>
        Yandex/VK/generic CDN path (VLESS + XHTTP + vlessenc + nftables monthly quota guard) for strict mobile
        whitelists. Configure below and click <strong>Save &amp; Apply to exit</strong>.
      </p>
      {message ? <p style={{ fontSize: "0.85rem", color: "#1f2937" }}>{message}</p> : null}

      <div style={grid}>
        <label>
          Delivery domain (CDN hostname)
          <input
            value={domain}
            onChange={(e) => setDomain(e.target.value)}
            placeholder="cdn.example.com"
            style={input}
          />
        </label>
        <label>
          Provider preset
          <select value={provider} onChange={(e) => setProvider(e.target.value as typeof provider)} style={input}>
            <option value="yandex-cdn">Yandex Cloud CDN</option>
            <option value="vk-cdn">VK Cloud CDN</option>
            <option value="custom">Custom CDN</option>
          </select>
        </label>
        <label>
          DNS CNAME target (hint for checklist)
          <input
            value={cnameTarget}
            onChange={(e) => setCnameTarget(e.target.value)}
            placeholder="example.gcdn.co"
            style={input}
          />
        </label>
        <label>
          Origin lockdown
          <select value={lockdown} onChange={(e) => setLockdown(e.target.value as typeof lockdown)} style={input}>
            <option value="prep">prep — setup without X-Edge-Token rejection</option>
            <option value="enforced">enforced — HTTPS X-Edge-Token required</option>
          </select>
        </label>
        <label>
          XHTTP path
          <input value={xhttpPath} onChange={(e) => setXhttpPath(e.target.value)} style={input} />
        </label>
        <label>
          Xray CDN listen port (localhost)
          <input
            type="number"
            value={xrayCdnListenPort}
            onChange={(e) => setXrayCdnListenPort(e.target.value)}
            style={input}
          />
        </label>
        <div className="vm-grid-2" style={twoCol}>
          <label>
            Uplink HTTP method
            <select
              value={uplinkHTTPMethod}
              onChange={(e) => setUplinkHTTPMethod(e.target.value as "GET" | "POST")}
              style={input}
            >
              <option value="GET">GET (recommended)</option>
              <option value="POST">POST</option>
            </select>
          </label>
          <label>
            Uplink data placement
            <select
              value={uplinkDataPlacement}
              onChange={(e) => setUplinkDataPlacement(e.target.value as "header" | "body")}
              style={input}
            >
              <option value="header">header (recommended)</option>
              <option value="body">body</option>
            </select>
          </label>
        </div>
        <label style={checkboxLabel}>
          <input
            type="checkbox"
            checked={vlessencEnabled}
            onChange={(e) => setVlessencEnabled(e.target.checked)}
          />
          Enable VLESS encryption (vlessenc)
        </label>
      </div>

      <fieldset style={fieldset}>
        <legend style={{ fontWeight: 600, fontSize: "0.9rem" }}>Monthly traffic quota guard (nftables)</legend>
        <label style={checkboxLabel}>
          <input
            type="checkbox"
            checked={quotaGuardEnabled}
            onChange={(e) => setQuotaGuardEnabled(e.target.checked)}
          />
          Enable monthly quota guard timer
        </label>
        {quotaGuardEnabled ? (
          <div style={{ ...threeCol, marginTop: 8 }}>
            <label>
              Monthly limit (GB)
              <input
                type="number"
                min={1}
                value={monthlyQuotaGb}
                onChange={(e) => setMonthlyQuotaGb(e.target.value)}
                style={input}
              />
            </label>
            <label>
              Check interval
              <input
                value={quotaGuardInterval}
                onChange={(e) => setQuotaGuardInterval(e.target.value)}
                placeholder="1h"
                style={input}
              />
            </label>
            <label>
              Guarded port
              <input
                type="number"
                min={1}
                max={65535}
                value={quotaGuardPort}
                onChange={(e) => setQuotaGuardPort(e.target.value)}
                style={input}
              />
            </label>
          </div>
        ) : null}
      </fieldset>

      <details style={{ marginTop: 12, maxWidth: 560 }}>
        <summary style={{ cursor: "pointer", fontWeight: 600, fontSize: "0.9rem" }}>
          Advanced / Shared host options
        </summary>
        <div style={{ ...grid, marginTop: 10 }}>
          <label>
            Xray CDN systemd service name
            <input value={serviceName} onChange={(e) => setServiceName(e.target.value)} style={input} />
          </label>
          <label>
            Nginx origin conf filename
            <input value={nginxConfName} onChange={(e) => setNginxConfName(e.target.value)} style={input} />
          </label>
          <label style={checkboxLabel}>
            <input
              type="checkbox"
              checked={skipNginxOrigin}
              onChange={(e) => setSkipNginxOrigin(e.target.checked)}
            />
            Skip managing nginx origin config (keep existing nginx intact)
          </label>
          <label style={checkboxLabel}>
            <input
              type="checkbox"
              checked={skipXrayService}
              onChange={(e) => setSkipXrayService(e.target.checked)}
            />
            Skip managing xray-cdn systemd service (keep existing service intact)
          </label>
          <label style={checkboxLabel}>
            <input
              type="checkbox"
              checked={hcDelayEnabled}
              onChange={(e) => setHcDelayEnabled(e.target.checked)}
            />
            Enable legacy healthcheck delay sidecar (off by default)
          </label>
          {hcDelayEnabled ? (
            <label>
              Healthcheck delay (ms)
              <input
                type="number"
                min={1}
                value={healthcheckDelayMs}
                onChange={(e) => setHealthcheckDelayMs(e.target.value)}
                style={input}
              />
            </label>
          ) : null}
        </div>
      </details>

      {provider === "yandex-cdn" ? (
        <details style={{ marginTop: 14, maxWidth: 720 }}>
          <summary style={{ cursor: "pointer", fontWeight: 600, fontSize: "0.9rem" }}>
            Yandex Cloud CDN visual setup guide (annotated screenshots)
          </summary>
          <YandexCdnVisualGuide mode="cdn-bypass" />
        </details>
      ) : null}

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 14 }}>
        <button
          type="button"
          style={btn}
          disabled={!domain.trim() || busy}
          onClick={() => saveAndApplyMutation.mutate()}
        >
          {saveAndApplyMutation.isPending ? "Saving & Applying…" : "Save & Apply to exit"}
        </button>
        <button
          type="button"
          style={btnSecondary}
          disabled={!domain.trim() || busy}
          onClick={() => saveMutation.mutate()}
        >
          {saveMutation.isPending ? "Saving…" : "Save CDN config"}
        </button>
        {cdnEnabled ? (
          <button
            type="button"
            style={btnSecondary}
            disabled={probeMutation.isPending}
            onClick={() => probeMutation.mutate()}
          >
            {probeMutation.isPending ? "Probing…" : "Run CDN probe"}
          </button>
        ) : null}
        {cdnEnabled ? (
          <button type="button" style={btnMuted} disabled={busy} onClick={() => disableMutation.mutate()}>
            Disable
          </button>
        ) : null}
        {cdnEnabled ? (
          <label style={checkboxLabel}>
            <input type="checkbox" checked={reveal} onChange={(e) => setReveal(e.target.checked)} />
            Reveal secrets in checklist
          </label>
        ) : null}
      </div>

      {probeResult ? (
        <div style={{ marginTop: 12, maxWidth: 720 }}>
          <strong style={{ color: probeResult.ok ? "#065f46" : "#b91c1c", fontSize: "0.9rem" }}>
            Probe: {probeResult.ok ? "OK" : "Failed"}
            {probeResult.exitCode != null ? ` (exit ${probeResult.exitCode})` : ""}
          </strong>
          {probeResult.stdout || probeResult.stderr ? (
            <pre style={preStyle}>{[probeResult.stdout, probeResult.stderr].filter(Boolean).join("\n")}</pre>
          ) : null}
        </div>
      ) : null}

      {cdnEnabled && instructionsQuery.data ? (
        <div style={{ marginTop: 16 }}>
          <h4 style={{ margin: "0 0 6px" }}>Provider setup checklist</h4>
          <p style={{ fontSize: "0.85rem", color: "#6b7280", margin: "4px 0" }}>
            {instructionsQuery.data.instructions.privacyNote}
          </p>
          <p style={{ fontSize: "0.85rem", margin: "4px 0 10px" }}>
            {instructionsQuery.data.instructions.clientCompatibilityNote}
          </p>
          <ol style={{ paddingLeft: 20, fontSize: "0.9rem" }}>
            {instructionsQuery.data.instructions.steps.map((step) => (
              <li key={step.id} style={{ marginBottom: 12 }}>
                <strong>{step.title}</strong>
                <div>{step.body}</div>
                {step.copyValues?.map((cv) => (
                  <div key={cv.label} style={{ marginTop: 4 }}>
                    <code>
                      {cv.label}: {cv.value}
                    </code>{" "}
                    <button type="button" style={linkBtn} onClick={() => copy(cv.value)}>
                      Copy
                    </button>
                  </div>
                ))}
              </li>
            ))}
          </ol>
        </div>
      ) : null}
      {cdnEnabled && instructionsQuery.isError ? (
        <p style={{ color: "#b91c1c", fontSize: "0.85rem" }}>Save CDN config first to load the checklist.</p>
      ) : null}
    </div>
  );
}

const grid: CSSProperties = { display: "grid", gap: 10, maxWidth: 560 };
const twoCol: CSSProperties = { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 };
const threeCol: CSSProperties = { display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10 };
const input: CSSProperties = { display: "block", width: "100%", marginTop: 4, padding: 8, boxSizing: "border-box" };
const checkboxLabel: CSSProperties = { fontSize: "0.85rem", display: "flex", alignItems: "center", gap: 6 };
const fieldset: CSSProperties = {
  marginTop: 12,
  padding: 12,
  border: "1px solid #e5e7eb",
  borderRadius: 8,
  maxWidth: 560,
};
const btn: CSSProperties = {
  padding: "8px 14px",
  borderRadius: 8,
  border: "none",
  background: "#1d4ed8",
  color: "#fff",
  fontWeight: 600,
  cursor: "pointer",
};
const btnSecondary: CSSProperties = {
  padding: "8px 14px",
  borderRadius: 8,
  border: "1px solid #d1d5db",
  background: "#f9fafb",
  color: "#111827",
  fontWeight: 600,
  cursor: "pointer",
};
const btnMuted: CSSProperties = { ...btn, background: "#6b7280" };
const linkBtn: CSSProperties = {
  border: "none",
  background: "none",
  color: "#2563eb",
  cursor: "pointer",
  textDecoration: "underline",
  fontSize: "0.85rem",
};
const badgeOn: CSSProperties = {
  fontSize: "0.75rem",
  fontWeight: 600,
  padding: "2px 8px",
  borderRadius: 999,
  background: "#d1fae5",
  color: "#065f46",
};
const badgeOff: CSSProperties = {
  fontSize: "0.75rem",
  fontWeight: 600,
  padding: "2px 8px",
  borderRadius: 999,
  background: "#f3f4f6",
  color: "#4b5563",
};
const preStyle: CSSProperties = {
  fontSize: "0.75rem",
  overflow: "auto",
  maxHeight: 200,
  background: "#f3f4f6",
  padding: 10,
  borderRadius: 8,
  marginTop: 6,
};
