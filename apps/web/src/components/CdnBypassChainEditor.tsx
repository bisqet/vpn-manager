import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { apiFetch } from "../api/client";
import { fetchCdnDomains, type CdnDomainSuggestionDto } from "../api/cdnDomains";
import { CdnBypassSetupGuide, type CdnBypassProvider } from "./CdnBypassSetupGuide";

export function newRandomCdnXhttpPath(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `/assets/v2/${hex}`;
}

type CdnInstructionsSecrets = {
  secretsPreview: { edgeToken: string };
};

export type CdnBypassChainEditorProps = {
  entryProfileId: number | null;
  exitProfileId: number | null;
  originHost?: string;
  provider: CdnBypassProvider;
  onProviderChange: (provider: CdnBypassProvider) => void;
  deliveryDomain: string;
  onDeliveryDomainChange: (value: string) => void;
  xhttpPath: string;
  onXhttpPathChange: (value: string) => void;
  /** When set, fetches edge token for operator copy (embedded relay pair). */
  relayPairId?: number | null;
  showEdgeTokenReveal?: boolean;
  disabled?: boolean;
};

function mapProviderFromApi(raw: string): CdnBypassProvider {
  if (raw === "vk-cdn") return "vk-cdn";
  if (raw === "custom") return "custom";
  return "yandex-cdn";
}

function suggestionApplyReuseMode(s: CdnDomainSuggestionDto, currentDomain: string): boolean {
  return (
    s.shareable &&
    currentDomain.trim().toLowerCase() === s.domain.trim().toLowerCase() &&
    (s.usedPaths.length > 0 || Boolean(s.cdnEndpointId))
  );
}

export function CdnBypassChainEditor({
  entryProfileId,
  exitProfileId,
  originHost = "",
  provider,
  onProviderChange,
  deliveryDomain,
  onDeliveryDomainChange,
  xhttpPath,
  onXhttpPathChange,
  relayPairId,
  showEdgeTokenReveal = false,
  disabled = false,
}: CdnBypassChainEditorProps) {
  const profilePairKey =
    entryProfileId != null && exitProfileId != null
      ? `${entryProfileId}:${exitProfileId}`
      : null;

  const providerDirtyRef = useRef(false);
  const domainDirtyRef = useRef(false);
  const pathDirtyRef = useRef(false);
  const lastPairKeyRef = useRef<string | null>(null);
  const deliveryDomainRef = useRef(deliveryDomain);
  deliveryDomainRef.current = deliveryDomain;

  const [revealSecrets, setRevealSecrets] = useState(false);
  const [reuseMode, setReuseMode] = useState(false);

  useEffect(() => {
    if (profilePairKey !== lastPairKeyRef.current) {
      lastPairKeyRef.current = profilePairKey;
      providerDirtyRef.current = false;
      domainDirtyRef.current = false;
      pathDirtyRef.current = false;
      setReuseMode(false);
    }
  }, [profilePairKey]);

  const domainsQuery = useQuery({
    queryKey: ["cdn-domains", entryProfileId, exitProfileId],
    queryFn: () => fetchCdnDomains(entryProfileId!, exitProfileId!),
    enabled: entryProfileId != null && exitProfileId != null,
    staleTime: 30_000,
  });

  const instructionsQuery = useQuery({
    queryKey: ["relay-pairs", relayPairId, "cdn-instructions-secrets", revealSecrets],
    queryFn: () =>
      apiFetch<CdnInstructionsSecrets>(
        `/api/relay-pairs/${relayPairId}/cdn-fallback/instructions${revealSecrets ? "?revealSecrets=1" : ""}`,
      ),
    enabled: showEdgeTokenReveal && relayPairId != null && relayPairId > 0,
    retry: false,
  });

  useEffect(() => {
    const data = domainsQuery.data;
    if (!data) return;

    if (data.existingShared?.deliveryDomain && !domainDirtyRef.current) {
      onDeliveryDomainChange(data.existingShared.deliveryDomain);
    }

    const shareable = data.domainsOnExit.filter((d) => d.shareable);
    if (!domainDirtyRef.current && !deliveryDomainRef.current.trim() && shareable.length === 1) {
      const s = shareable[0]!;
      onDeliveryDomainChange(s.domain);
      if (!providerDirtyRef.current) {
        onProviderChange(mapProviderFromApi(s.provider));
      }
      if (!pathDirtyRef.current) {
        onXhttpPathChange(s.suggestedPath);
      }
      setReuseMode(suggestionApplyReuseMode(s, s.domain));
    }
  }, [domainsQuery.data, onDeliveryDomainChange, onProviderChange, onXhttpPathChange]);

  useEffect(() => {
    const shareable = domainsQuery.data?.domainsOnExit.filter((d) => d.shareable) ?? [];
    const trimmed = deliveryDomain.trim();
    if (!trimmed) {
      setReuseMode(false);
      return;
    }
    const s = shareable.find((d) => d.domain.toLowerCase() === trimmed.toLowerCase());
    setReuseMode(s ? suggestionApplyReuseMode(s, trimmed) : false);
  }, [deliveryDomain, domainsQuery.data]);

  function applySuggestion(s: CdnDomainSuggestionDto) {
    domainDirtyRef.current = true;
    pathDirtyRef.current = true;
    providerDirtyRef.current = true;
    onDeliveryDomainChange(s.domain);
    onProviderChange(mapProviderFromApi(s.provider));
    onXhttpPathChange(s.suggestedPath);
    setReuseMode(s.shareable && (s.usedPaths.length > 0 || Boolean(s.cdnEndpointId)));
  }

  function handleProviderChange(v: CdnBypassProvider) {
    providerDirtyRef.current = true;
    onProviderChange(v);
  }

  function handleDomainChange(v: string) {
    domainDirtyRef.current = true;
    onDeliveryDomainChange(v);
    const match = domainsQuery.data?.domainsOnExit.find(
      (d) => d.domain.toLowerCase() === v.trim().toLowerCase() && d.shareable,
    );
    if (match) {
      setReuseMode(suggestionApplyReuseMode(match, v));
    } else {
      setReuseMode(false);
    }
  }

  function handlePathChange(v: string) {
    pathDirtyRef.current = true;
    onXhttpPathChange(v);
  }

  const otherOrigins = domainsQuery.data?.domainsOnOtherOrigins ?? [];
  const suggestions = domainsQuery.data?.domainsOnExit ?? [];
  const shareableSuggestions = suggestions.filter((s) => s.shareable);

  return (
    <div style={rootStyle} data-testid="cdn-bypass-chain-editor">
      {domainsQuery.isError ? (
        <p role="alert" style={warnStyle}>
          Could not load CDN domain suggestions. You can still enter values manually.
        </p>
      ) : null}

      {otherOrigins.length > 0 ? (
        <div style={warnBoxStyle} data-testid="cdn-other-origin-warning">
          <strong>Delivery domains on other exits:</strong>{" "}
          {otherOrigins
            .map((o) => `${o.domain} (${o.originLabel})`)
            .slice(0, 4)
            .join("; ")}
          {otherOrigins.length > 4 ? ` (+${otherOrigins.length - 4} more)` : ""}. A CDN origin must point at
          this chain&apos;s exit server.
        </div>
      ) : null}

      {shareableSuggestions.length > 0 ? (
        <div style={suggestionRowStyle}>
          <span style={suggestionLabelStyle}>Suggested on this exit:</span>
          <div style={suggestionButtonsStyle}>
            {shareableSuggestions.map((s) => (
              <button
                key={s.domain}
                type="button"
                disabled={disabled}
                data-testid={`cdn-suggestion-${s.domain}`}
                onClick={() => applySuggestion(s)}
                style={suggestionButtonStyle}
                title={s.reason}
              >
                {s.domain}
                {s.usedPaths.length > 0 ? " · share path" : " · new"}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {suggestions.some((s) => !s.shareable && s.reason) ? (
        <ul style={unavailableListStyle}>
          {suggestions
            .filter((s) => !s.shareable && s.reason)
            .map((s) => (
              <li key={s.domain}>
                <code>{s.domain}</code> — {s.reason}
              </li>
            ))}
        </ul>
      ) : null}

      <div style={fieldsGridStyle}>
        <label style={fieldLabelStyle}>
          Provider
          <span style={fieldHintStyle}>
            Yandex Cloud CDN, VK Cloud CDN, or another whitelisted CDN in front of the exit nginx.
          </span>
          <select
            value={provider}
            disabled={disabled}
            onChange={(e) => handleProviderChange(e.target.value as CdnBypassProvider)}
            style={inputStyle}
          >
            <option value="yandex-cdn">Yandex Cloud CDN</option>
            <option value="vk-cdn">VK Cloud CDN</option>
            <option value="custom">Other CDN</option>
          </select>
        </label>
        <label style={fieldLabelStyle}>
          Delivery domain
          <span style={fieldHintStyle}>
            HTTPS hostname clients connect through (from your CDN resource / CNAME).
          </span>
          <input
            type="text"
            placeholder="cdn.example.com"
            disabled={disabled}
            value={deliveryDomain}
            onChange={(e) => handleDomainChange(e.target.value)}
            style={inputStyle}
          />
        </label>
        <label style={fieldLabelStyle}>
          XHTTP path
          <span style={fieldHintStyle}>
            Secret path on the exit nginx and Xray CDN inbound (e.g. /assets/v2/…).
          </span>
          <input
            type="text"
            placeholder="/assets/v2/…"
            disabled={disabled}
            value={xhttpPath}
            onChange={(e) => handlePathChange(e.target.value)}
            style={inputStyle}
          />
        </label>
      </div>

      <CdnBypassSetupGuide
        provider={provider}
        originHost={originHost}
        deliveryDomain={deliveryDomain}
        xhttpPath={xhttpPath}
        reuseMode={reuseMode}
      />

      {showEdgeTokenReveal && relayPairId ? (
        <div style={edgeTokenBoxStyle}>
          <label style={edgeTokenLabelStyle}>
            <input
              type="checkbox"
              checked={revealSecrets}
              onChange={(e) => setRevealSecrets(e.target.checked)}
            />
            Reveal X-Edge-Token for origin lockdown tests
          </label>
          {instructionsQuery.data ? (
            <p style={edgeTokenValueStyle}>
              X-Edge-Token:{" "}
              <code data-testid="cdn-edge-token-preview">
                {instructionsQuery.data.secretsPreview.edgeToken || "—"}
              </code>
            </p>
          ) : instructionsQuery.isError ? (
            <p style={fieldHintStyle}>Save CDN settings and apply once to generate edge token instructions.</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const rootStyle: CSSProperties = {
  display: "grid",
  gap: "12px",
};

const fieldsGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: "10px",
};

const fieldLabelStyle: CSSProperties = {
  display: "grid",
  gap: "6px",
  fontSize: "14px",
  fontWeight: 500,
  color: "#111827",
};

const fieldHintStyle: CSSProperties = {
  fontSize: "12px",
  color: "#6b7280",
  fontWeight: 400,
};

const inputStyle: CSSProperties = {
  borderRadius: "10px",
  border: "1px solid #d1d5db",
  padding: "9px 11px",
  fontSize: "14px",
  color: "#111827",
  background: "#ffffff",
};

const warnStyle: CSSProperties = {
  margin: 0,
  fontSize: "13px",
  color: "#b45309",
};

const warnBoxStyle: CSSProperties = {
  fontSize: "12px",
  color: "#92400e",
  background: "#fffbeb",
  border: "1px solid #fde68a",
  borderRadius: "10px",
  padding: "8px 10px",
  lineHeight: 1.45,
};

const suggestionRowStyle: CSSProperties = {
  display: "grid",
  gap: "6px",
};

const suggestionLabelStyle: CSSProperties = {
  fontSize: "12px",
  fontWeight: 600,
  color: "#374151",
};

const suggestionButtonsStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "6px",
};

const suggestionButtonStyle: CSSProperties = {
  borderRadius: "999px",
  border: "1px solid #cbd5e1",
  background: "#ffffff",
  color: "#0f172a",
  padding: "4px 10px",
  fontSize: "12px",
  fontWeight: 600,
  cursor: "pointer",
};

const unavailableListStyle: CSSProperties = {
  margin: 0,
  paddingLeft: "18px",
  fontSize: "12px",
  color: "#6b7280",
  display: "grid",
  gap: "4px",
};

const edgeTokenBoxStyle: CSSProperties = {
  fontSize: "13px",
  color: "#374151",
  padding: "8px 10px",
  borderRadius: "10px",
  border: "1px solid #e5e7eb",
  background: "#f9fafb",
};

const edgeTokenLabelStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "8px",
  fontWeight: 500,
  cursor: "pointer",
};

const edgeTokenValueStyle: CSSProperties = {
  margin: "8px 0 0",
  fontSize: "12px",
  wordBreak: "break-all",
};