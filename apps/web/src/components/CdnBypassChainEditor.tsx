import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { apiFetch } from "../api/client";
import { fetchCdnDomains, type CdnDomainSuggestionDto } from "../api/cdnDomains";
import { CdnBypassSetupGuide, type CdnBypassProvider } from "./CdnBypassSetupGuide";

export function newRandomCdnXhttpPath(): string {
  const bytes = new Uint8Array(4);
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
  exitLabel?: string;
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
  /** Create-chain form only: prefill from existingShared once; never overwrite relay panel fields. */
  createFormMode?: boolean;
  onAttachCdnEndpoint?: (cdnEndpointId: number) => void;
  attachedCdnEndpointId?: number | null;
  onClearCdnEndpoint?: () => void;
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

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through
  }
  return false;
}

export function CdnBypassChainEditor({
  entryProfileId,
  exitProfileId,
  exitLabel = "this exit",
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
  createFormMode = false,
  onAttachCdnEndpoint,
  attachedCdnEndpointId = null,
  onClearCdnEndpoint,
}: CdnBypassChainEditorProps) {
  const profilePairKey =
    entryProfileId != null && exitProfileId != null
      ? `${entryProfileId}:${exitProfileId}`
      : null;

  const providerDirtyRef = useRef(false);
  const domainDirtyRef = useRef(false);
  const pathDirtyRef = useRef(false);
  const lastPairKeyRef = useRef<string | null>(null);
  const createPrefilledRef = useRef(false);
  const deliveryDomainRef = useRef(deliveryDomain);
  deliveryDomainRef.current = deliveryDomain;

  const [revealSecrets, setRevealSecrets] = useState(false);
  const [reuseMode, setReuseMode] = useState(false);
  const [edgeTokenCopied, setEdgeTokenCopied] = useState(false);

  useEffect(() => {
    if (profilePairKey !== lastPairKeyRef.current) {
      lastPairKeyRef.current = profilePairKey;
      providerDirtyRef.current = false;
      domainDirtyRef.current = false;
      pathDirtyRef.current = false;
      setReuseMode(false);
      createPrefilledRef.current = false;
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
    if (!createFormMode || createPrefilledRef.current) return;
    const shared = domainsQuery.data?.existingShared;
    if (!shared?.deliveryDomain) return;
    createPrefilledRef.current = true;
    onDeliveryDomainChange(shared.deliveryDomain);
    if (shared.provider) {
      onProviderChange(mapProviderFromApi(shared.provider));
    }
    if (shared.xhttpPath) {
      onXhttpPathChange(shared.xhttpPath);
    }
    if (shared.cdnEndpointId != null && onAttachCdnEndpoint) {
      onAttachCdnEndpoint(shared.cdnEndpointId);
    }
  }, [
    createFormMode,
    domainsQuery.data,
    onAttachCdnEndpoint,
    onDeliveryDomainChange,
    onProviderChange,
    onXhttpPathChange,
  ]);

  useEffect(() => {
    const trimmed = deliveryDomain.trim();
    if (!trimmed) {
      setReuseMode(false);
      return;
    }
    const s = domainsQuery.data?.domainsOnExit.find(
      (d) => d.shareable && d.domain.toLowerCase() === trimmed.toLowerCase(),
    );
    setReuseMode(s ? suggestionApplyReuseMode(s, trimmed) : false);
  }, [deliveryDomain, domainsQuery.data]);

  function applyDomainSuggestion(s: CdnDomainSuggestionDto) {
    domainDirtyRef.current = true;
    pathDirtyRef.current = true;
    providerDirtyRef.current = true;
    onDeliveryDomainChange(s.domain);
    onProviderChange(mapProviderFromApi(s.provider));
    onXhttpPathChange(s.suggestedPath);
  }

  function applyReuseSuggestion(s: CdnDomainSuggestionDto) {
    if (s.cdnEndpointId != null && onAttachCdnEndpoint) {
      onAttachCdnEndpoint(s.cdnEndpointId);
      onDeliveryDomainChange(s.domain);
      return;
    }
    applyDomainSuggestion(s);
    setReuseMode(suggestionApplyReuseMode(s, s.domain));
  }

  function handleProviderChange(v: CdnBypassProvider) {
    providerDirtyRef.current = true;
    onProviderChange(v);
  }

  function handleDomainChange(v: string) {
    domainDirtyRef.current = true;
    onDeliveryDomainChange(v);
    if (attachedCdnEndpointId != null && onClearCdnEndpoint) {
      onClearCdnEndpoint();
    }
  }

  function handlePathChange(v: string) {
    pathDirtyRef.current = true;
    onXhttpPathChange(v);
  }

  const trimmedDomain = deliveryDomain.trim().toLowerCase();
  const suggestions = domainsQuery.data?.domainsOnExit ?? [];
  const matchingShareable = suggestions.find(
    (s) => s.shareable && s.domain.toLowerCase() === trimmedDomain && trimmedDomain.length > 0,
  );
  const otherOriginMatch =
    trimmedDomain.length > 0
      ? (domainsQuery.data?.domainsOnOtherOrigins ?? []).find(
          (o) => o.domain.toLowerCase() === trimmedDomain,
        )
      : undefined;

  const providerLabel =
    provider === "yandex-cdn"
      ? "Yandex Cloud CDN"
      : provider === "vk-cdn"
        ? "VK Cloud CDN"
        : "Other CDN";

  const edgeTokenValue = instructionsQuery.data?.secretsPreview.edgeToken?.trim() ?? "";

  return (
    <div style={rootStyle} data-testid="cdn-bypass-chain-editor">
      {domainsQuery.isError ? (
        <p role="alert" style={warnStyle}>
          Could not load CDN domain suggestions. You can still enter values manually.
        </p>
      ) : null}

      {createFormMode && domainsQuery.data?.existingShared?.deliveryDomain ? (
        <p style={sharedHintStyle} data-testid="cdn-existing-shared-hint">
          CDN settings are shared with relay pair #{domainsQuery.data.existingShared.relayPairId} on this
          entry/exit path. Prefilled below — save applies to the same shared delivery domain.
        </p>
      ) : null}

      {attachedCdnEndpointId != null ? (
        <a role="status" style={attachedEndpointStyle} data-testid="cdn-attached-endpoint">
          Will use dedicated CDN endpoint #{attachedCdnEndpointId}.{" "}
          {onClearCdnEndpoint ? (
            <button type="button" style={linkButtonStyle} onClick={() => onClearCdnEndpoint()}>
              Undo
            </button>
          ) : null}
        </a>
      ) : null}

      {matchingShareable && matchingShareable.usedPaths.length > 0 ? (
        <div style={reuseBannerStyle} data-testid="cdn-domain-reuse-banner">
          <span>
            <code>{matchingShareable.domain}</code> is already used on <strong>{exitLabel}</strong>.
          </span>
          <button
            type="button"
            disabled={disabled}
            style={reuseButtonStyle}
            data-testid="cdn-use-domain-button"
            onClick={() => applyReuseSuggestion(matchingShareable)}
          >
            Use this domain
          </button>
        </div>
      ) : null}

      {otherOriginMatch ? (
        <div style={warnBoxStyle} data-testid="cdn-other-origin-warning">
          <strong>{otherOriginMatch.domain}</strong> is already configured on exit{" "}
          <strong>{otherOriginMatch.originLabel}</strong>. A CDN delivery domain must point at this chain&apos;s
          exit server.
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
            disabled={disabled || attachedCdnEndpointId != null}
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
            disabled={disabled || attachedCdnEndpointId != null}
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
            disabled={disabled || attachedCdnEndpointId != null}
            value={xhttpPath}
            onChange={(e) => handlePathChange(e.target.value)}
            style={inputStyle}
          />
        </label>
      </div>

      <CdnBypassSetupGuide
        provider={provider}
        providerLabel={providerLabel}
        originHost={originHost}
        deliveryDomain={deliveryDomain}
        xhttpPath={xhttpPath}
        reuseMode={reuseMode}
      />

      {showEdgeTokenReveal && relayPairId ? (
        <EdgeTokenRevealBox
          revealSecrets={revealSecrets}
          onRevealChange={setRevealSecrets}
          edgeTokenValue={edgeTokenValue}
          instructionsLoading={instructionsQuery.isLoading}
          instructionsError={instructionsQuery.isError}
          edgeTokenCopied={edgeTokenCopied}
          onCopy={async () => {
            if (!edgeTokenValue) return;
            const ok = await copyText(edgeTokenValue);
            if (ok) {
              setEdgeTokenCopied(true);
              setTimeout(() => setEdgeTokenCopied(false), 2000);
            }
          }}
        />
      ) : null}
    </div>
  );
}

function EdgeTokenRevealBox(props: {
  revealSecrets: boolean;
  onRevealChange: (v: boolean) => void;
  edgeTokenValue: string;
  instructionsLoading: boolean;
  instructionsError: boolean;
  edgeTokenCopied: boolean;
  onCopy: () => void;
}) {
  const {
    revealSecrets,
    onRevealChange,
    edgeTokenValue,
    instructionsLoading,
    instructionsError,
    edgeTokenCopied,
    onCopy,
  } = props;
  return (
    <div style={edgeTokenBoxStyle}>
      <label style={edgeTokenLabelStyle}>
        <input type="checkbox" checked={revealSecrets} onChange={(e) => onRevealChange(e.target.checked)} />
        Reveal X-Edge-Token for origin lockdown tests
      </label>
      {edgeTokenValue ? (
        <p style={edgeTokenValueStyle}>
          X-Edge-Token:{" "}
          <code data-testid="cdn-edge-token-preview">{edgeTokenValue}</code>{" "}
          <button type="button" style={guideCopyButtonStyle} data-testid="cdn-edge-token-copy" onClick={() => void onCopy()}>
            {edgeTokenCopied ? "Copied!" : "Copy"}
          </button>
        </p>
      ) : instructionsError ? (
        <p style={fieldHintStyle}>Save CDN settings and apply once to generate edge token instructions.</p>
      ) : instructionsLoading && revealSecrets ? (
        <p style={fieldHintStyle}>Loading…</p>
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
  gap: "4px",
  fontSize: "13px",
  fontWeight: 600,
  color: "#111827",
};

const fieldHintStyle: CSSProperties = {
  fontSize: "11px",
  fontWeight: 400,
  color: "#6b7280",
};

const inputStyle: CSSProperties = {
  padding: "8px 10px",
  borderRadius: "8px",
  border: "1px solid #d1d5db",
  fontSize: "14px",
};

const warnStyle: CSSProperties = {
  fontSize: "12px",
  color: "#b45309",
  margin: 0,
};

const warnBoxStyle: CSSProperties = {
  fontSize: "12px",
  color: "#92400e",
  background: "#fffbeb",
  border: "1px solid #fde68a",
  borderRadius: "8px",
  padding: "8px 10px",
};

const unavailableListStyle: CSSProperties = {
  margin: 0,
  paddingLeft: "18px",
  fontSize: "12px",
  color: "#6b7280",
};

const reuseBannerStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "10px",
  padding: "8px 10px",
  borderRadius: "8px",
  background: "#ecfdf5",
  border: "1px solid #a7f3d0",
  fontSize: "13px",
};

const reuseButtonStyle: CSSProperties = {
  borderRadius: "8px",
  border: "1px solid #059669",
  background: "#ffffff",
  color: "#047857",
  padding: "4px 10px",
  fontSize: "12px",
  fontWeight: 600,
  cursor: "pointer",
};

const sharedHintStyle: CSSProperties = {
  margin: 0,
  fontSize: "12px",
  color: "#1e40af",
  background: "#eff6ff",
  border: "1px solid #bfdbfe",
  borderRadius: "8px",
  padding: "8px 10px",
};

const attachedEndpointStyle: CSSProperties = {
  margin: 0,
  fontSize: "13px",
  color: "#065f46",
};

const linkButtonStyle: CSSProperties = {
  border: "none",
  background: "none",
  color: "#047857",
  textDecoration: "underline",
  cursor: "pointer",
  padding: 0,
  fontSize: "inherit",
};

const edgeTokenBoxStyle: CSSProperties = {
  padding: "10px",
  borderRadius: "8px",
  border: "1px solid #e5e7eb",
  background: "#f9fafb",
};

const edgeTokenLabelStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "8px",
  fontSize: "13px",
  fontWeight: 500,
};

const edgeTokenValueStyle: CSSProperties = {
  margin: "8px 0 0",
  fontSize: "12px",
  wordBreak: "break-all",
};

const guideCopyButtonStyle: CSSProperties = {
  borderRadius: "6px",
  border: "1px solid #cbd5e1",
  background: "#ffffff",
  color: "#0f172a",
  padding: "2px 8px",
  fontSize: "11px",
  fontWeight: 600,
  cursor: "pointer",
};