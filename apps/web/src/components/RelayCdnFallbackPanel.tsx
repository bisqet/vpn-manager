import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type CSSProperties } from "react";
import { apiFetch } from "../api/client";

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

type Props = {
  pairId: number;
  cdnEnabled?: boolean;
  deliveryDomain?: string;
  originLockdown?: string;
};

export default function RelayCdnFallbackPanel({ pairId, cdnEnabled, deliveryDomain, originLockdown }: Props) {
  const qc = useQueryClient();
  const [domain, setDomain] = useState(deliveryDomain ?? "cdn.example.com");
  const [provider, setProvider] = useState<"yandex-cdn" | "vk-cdn" | "custom">("yandex-cdn");
  const [lockdown, setLockdown] = useState<"prep" | "enforced">((originLockdown as "prep" | "enforced") ?? "prep");
  const [cnameTarget, setCnameTarget] = useState("");
  const [reveal, setReveal] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const instructionsQuery = useQuery({
    queryKey: ["relay-pairs", pairId, "cdn-instructions", reveal],
    queryFn: () =>
      apiFetch<InstructionsResponse>(
        `/api/relay-pairs/${pairId}/cdn-fallback/instructions${reveal ? "?revealSecrets=1" : ""}`,
      ),
    enabled: Boolean(cdnEnabled),
    retry: false,
  });

  const saveMutation = useMutation({
    mutationFn: () =>
      apiFetch(`/api/relay-pairs/${pairId}/cdn-fallback`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cdnFallback: {
            enabled: true,
            provider,
            deliveryDomain: domain.trim(),
            cdnCnameTarget: cnameTarget.trim() || undefined,
            originLockdown: lockdown,
          },
        }),
      }),
    onSuccess: () => {
      setMessage("CDN fallback saved. Run exit apply to push origin + xray-cdn.");
      qc.invalidateQueries({ queryKey: ["relay-pairs"] });
      qc.invalidateQueries({ queryKey: ["relay-pairs", pairId, "cdn-instructions"] });
    },
    onError: (e: Error) => setMessage(e.message),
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
      qc.invalidateQueries({ queryKey: ["relay-pairs"] });
    },
  });

  async function copy(text: string) {
    await navigator.clipboard.writeText(text);
    setMessage("Copied to clipboard.");
  }

  return (
    <div style={{ marginTop: 24, paddingTop: 16, borderTop: "1px solid #e5e7eb" }}>
      <h3 style={{ margin: "0 0 8px" }}>CDN fallback</h3>
      <p style={{ fontSize: "0.9rem", color: "#4b5563", maxWidth: 720 }}>
        Optional Yandex/VK/generic CDN path for strict mobile whitelists. Off by default; see{" "}
        <code>docs/CDN-FALLBACK.md</code>.
      </p>
      {message ? <p style={{ fontSize: "0.85rem" }}>{message}</p> : null}
      <div style={grid}>
        <label>
          Delivery domain
          <input value={domain} onChange={(e) => setDomain(e.target.value)} style={input} />
        </label>
        <label>
          Provider preset
          <select value={provider} onChange={(e) => setProvider(e.target.value as typeof provider)} style={input}>
            <option value="yandex-cdn">Yandex Cloud CDN</option>
            <option value="vk-cdn">VK Cloud CDN</option>
            <option value="custom">Custom</option>
          </select>
        </label>
        <label>
          DNS CNAME target (hint)
          <input
            value={cnameTarget}
            onChange={(e) => setCnameTarget(e.target.value)}
            placeholder="gv-edge.example.net"
            style={input}
          />
        </label>
        <label>
          Origin lockdown
          <select value={lockdown} onChange={(e) => setLockdown(e.target.value as typeof lockdown)} style={input}>
            <option value="prep">prep — setup without token rejection</option>
            <option value="enforced">enforced — HTTPS token required</option>
          </select>
        </label>
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 12 }}>
        <button type="button" style={btn} disabled={saveMutation.isPending} onClick={() => saveMutation.mutate()}>
          Save CDN config
        </button>
        {cdnEnabled ? (
          <button type="button" style={btnMuted} onClick={() => disableMutation.mutate()}>
            Disable
          </button>
        ) : null}
        {cdnEnabled ? (
          <label style={{ fontSize: "0.85rem", display: "flex", alignItems: "center", gap: 6 }}>
            <input type="checkbox" checked={reveal} onChange={(e) => setReveal(e.target.checked)} />
            Reveal secrets in checklist
          </label>
        ) : null}
      </div>

      {cdnEnabled && instructionsQuery.data ? (
        <div style={{ marginTop: 16 }}>
          <p style={{ fontSize: "0.85rem", color: "#6b7280" }}>{instructionsQuery.data.instructions.privacyNote}</p>
          <p style={{ fontSize: "0.85rem" }}>{instructionsQuery.data.instructions.clientCompatibilityNote}</p>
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

const grid: CSSProperties = { display: "grid", gap: 10, maxWidth: 520 };
const input: CSSProperties = { display: "block", width: "100%", marginTop: 4, padding: 8 };
const btn: CSSProperties = {
  padding: "8px 14px",
  borderRadius: 8,
  border: "none",
  background: "#1d4ed8",
  color: "#fff",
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