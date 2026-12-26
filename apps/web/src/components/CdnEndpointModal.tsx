import { useQuery } from "@tanstack/react-query";
import { useEffect, useState, type CSSProperties, type FormEvent } from "react";
import {
  createCdnEndpoint,
  patchCdnEndpoint,
  type CdnEndpointDto,
} from "../api/cdnEndpoints";
import { ApiError, apiFetch } from "../api/client";

type ProfileOption = { id: number; label: string; host: string };

export type CdnEndpointModalProps = {
  endpoint: CdnEndpointDto | null;
  onClose: () => void;
  onSaved: () => void;
};

type CdnProviderGuideId = "yandex" | "vk" | "other";

function getErrorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return "Request failed";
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

function providerToGuide(provider: CdnEndpointDto["provider"]): CdnProviderGuideId {
  if (provider === "vk-cdn") return "vk";
  if (provider === "custom") return "other";
  return "yandex";
}

function GuideValueCopy(props: {
  copyKey: string;
  value: string;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
}) {
  const { copyKey, value, copiedKey, onCopy } = props;
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
      <code>{value}</code>
      <button
        type="button"
        onClick={() => void onCopy(copyKey, value)}
        style={guideCopyButtonStyle}
      >
        {copiedKey === copyKey ? "Copied!" : "Copy"}
      </button>
    </span>
  );
}

export function CdnEndpointModal({ endpoint, onClose, onSaved }: CdnEndpointModalProps) {
  const profilesQuery = useQuery({
    queryKey: ["profiles-minimal"],
    queryFn: () => apiFetch<ProfileOption[]>("/api/profiles"),
  });

  const [label, setLabel] = useState(endpoint?.label ?? "");
  const [provider, setProvider] = useState<CdnEndpointDto["provider"]>(endpoint?.provider ?? "yandex-cdn");
  const [providerGuide, setProviderGuide] = useState<CdnProviderGuideId>(providerToGuide(endpoint?.provider ?? "yandex-cdn"));
  const [originProfileId, setOriginProfileId] = useState(String(endpoint?.originProfileId ?? ""));
  const [deliveryDomain, setDeliveryDomain] = useState(endpoint?.deliveryDomain ?? "");
  const [cdnCnameTarget, setCdnCnameTarget] = useState(endpoint?.cdnCnameTarget ?? "");
  const [xhttpPath, setXhttpPath] = useState(endpoint?.xhttpPath ?? "");
  const [originLockdown, setOriginLockdown] = useState<"prep" | "enforced">(endpoint?.originLockdown ?? "prep");
  const [vlessencEnabled, setVlessencEnabled] = useState(endpoint?.vlessencEnabled ?? true);
  const [quotaGuardEnabled, setQuotaGuardEnabled] = useState(endpoint?.quotaGuardEnabled ?? true);
  const [monthlyQuotaGb, setMonthlyQuotaGb] = useState(String(endpoint?.monthlyQuotaGb ?? 1000));
  const [notes, setNotes] = useState(endpoint?.notes ?? "");
  const [actionError, setActionError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!endpoint && profilesQuery.data?.length && !originProfileId) {
      setOriginProfileId(String(profilesQuery.data[0]!.id));
    }
  }, [endpoint, profilesQuery.data, originProfileId]);

  useEffect(() => {
    setProviderGuide(providerToGuide(provider));
  }, [provider]);

  const originHost =
    profilesQuery.data?.find((p) => String(p.id) === originProfileId)?.host ??
    endpoint?.originHost ??
    "";
  const effectivePath =
    xhttpPath.trim() || endpoint?.xhttpPath || (endpoint ? "" : "/assets/v2/feed (auto on save)");
  const deliveryForHeader = deliveryDomain.trim() || "<delivery domain>";

  async function handleCopy(key: string, text: string) {
    const ok = await copyText(text);
    if (ok) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 2000);
    }
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setActionError(null);
    if (!label.trim()) {
      setActionError("Label is required.");
      return;
    }
    if (!deliveryDomain.trim()) {
      setActionError("Delivery domain is required.");
      return;
    }
    if (!endpoint && (!originProfileId || !Number.isInteger(Number(originProfileId)))) {
      setActionError("Select an origin VPN profile.");
      return;
    }

    setSaving(true);
    try {
      const body: Record<string, unknown> = {
        label: label.trim(),
        provider,
        deliveryDomain: deliveryDomain.trim(),
        cdnCnameTarget: cdnCnameTarget.trim() || undefined,
        xhttpPath: xhttpPath.trim() || undefined,
        originLockdown,
        vlessencEnabled,
        quotaGuardEnabled,
        monthlyQuotaGb: Number(monthlyQuotaGb),
        notes: notes.trim() || null,
      };
      if (!endpoint) {
        body.originProfileId = Number(originProfileId);
        await createCdnEndpoint(body);
      } else {
        await patchCdnEndpoint(endpoint.id, body);
      }
      onSaved();
      onClose();
    } catch (err) {
      setActionError(getErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="vm-modal-backdrop"
      role="presentation"
      style={backdropStyle}
      onClick={onClose}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="cdn-endpoint-modal-title"
        className="vm-modal-dialog"
        style={cardStyle}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={headerStyle}>
          <div>
            <div style={eyebrowStyle}>Whitelist / CDN bypass</div>
            <h3 id="cdn-endpoint-modal-title" style={titleStyle}>
              {endpoint ? `Edit ${endpoint.label}` : "Add CDN bypass endpoint"}
            </h3>
          </div>
          <button aria-label="Close" onClick={onClose} style={closeButtonStyle} type="button">
            Close
          </button>
        </div>

        <p style={introTextStyle}>
          Configure your CDN resource first in the provider console, then save this endpoint. Use{" "}
          <strong>Configure origin</strong> on Settings after save to push nginx on the exit server.
        </p>

        <details open style={instructionsDetailsStyle} data-testid="cdn-endpoint-provider-guide">
          <summary style={instructionsSummaryStyle}>CDN provider setup (action first)</summary>
          <p style={hintTextStyle}>
            Pick your provider, follow the walkthrough (console links only — no copy buttons in the
            prose), then paste values from <strong>Copy these values</strong> into the CDN UI.
          </p>
          <div
            role="tablist"
            aria-label="CDN provider setup guide"
            style={cdnProviderPillsStyle}
            data-testid="cdn-provider-guide-tabs"
          >
            {(
              [
                ["yandex", "Yandex Cloud CDN"],
                ["vk", "VK Cloud CDN"],
                ["other", "Other whitelisted CDN"],
              ] as const
            ).map(([id, tabLabel]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={providerGuide === id}
                data-testid={`cdn-provider-guide-${id}`}
                onClick={() => {
                  setProviderGuide(id);
                  if (id === "yandex") setProvider("yandex-cdn");
                  else if (id === "vk") setProvider("vk-cdn");
                  else setProvider("custom");
                }}
                style={providerGuide === id ? cdnProviderPillSelectedStyle : cdnProviderPillStyle}
              >
                {tabLabel}
              </button>
            ))}
          </div>
          {providerGuide === "yandex" ? (
            <ol style={providerWalkthroughStyle}>
              <li>
                Open the{" "}
                <a href="https://console.yandex.cloud/" target="_blank" rel="noreferrer">
                  Yandex Cloud Console
                </a>{" "}
                (CDN section) and keep the{" "}
                <a href="https://yandex.cloud/en/docs/cdn/" target="_blank" rel="noreferrer">
                  CDN docs
                </a>{" "}
                handy.
              </li>
              <li>
                Under <strong>Origin group</strong>, add a <strong>Custom source</strong> with the exit
                server host (see <strong>Origin host</strong> below).
              </li>
              <li>
                Set origin protocol <strong>HTTPS</strong> on port <strong>443</strong>.
              </li>
              <li>
                Enable <strong>WebSocket</strong> / HTTP upgrade for the XHTTP path below.
              </li>
              <li>
                Set edge <strong>Host</strong> / SNI to your delivery hostname.
              </li>
              <li>Copy the CDN resource hostname into <strong>Delivery domain</strong> in the form.</li>
            </ol>
          ) : null}
          {providerGuide === "vk" ? (
            <ol style={providerWalkthroughStyle}>
              <li>
                Open the{" "}
                <a href="https://msk.cloud.vk.com/app/" target="_blank" rel="noreferrer">
                  VK Cloud Console
                </a>{" "}
                and refer to the{" "}
                <a href="https://cloud.vk.com/docs/en/networks/cdn" target="_blank" rel="noreferrer">
                  VK Cloud CDN docs
                </a>
                .
              </li>
              <li>
                Go to <strong>CDN</strong> → <strong>Origin group</strong> and set the exit server as
                origin.
              </li>
              <li>
                Use <strong>HTTPS</strong> on port <strong>443</strong>.
              </li>
              <li>
                Enable <strong>WebSocket</strong> for the XHTTP path below.
              </li>
              <li>
                Set the <strong>Host</strong> header the edge sends to origin to your delivery domain.
              </li>
              <li>Copy the CDN delivery domain into <strong>Delivery domain</strong> above.</li>
            </ol>
          ) : null}
          {providerGuide === "other" ? (
            <p style={providerGenericIntroStyle}>
              Point the CDN origin to your exit server over HTTPS on port 443, forward WebSocket upgrades
              on the XHTTP path, set <code>Host</code> / SNI to the delivery hostname, and paste that
              hostname into <strong>Delivery domain</strong>.
            </p>
          ) : null}
          <div style={cdnCopyValuesHeadingStyle}>Copy these values</div>
          <ul style={instructionsSubListStyle}>
            <li>
              Origin host:{" "}
              <GuideValueCopy
                copyKey="cdn-origin-host"
                value={originHost || "<select origin server>"}
                copiedKey={copiedKey}
                onCopy={handleCopy}
              />
            </li>
            <li>
              Origin port:{" "}
              <GuideValueCopy
                copyKey="cdn-origin-port"
                value="443"
                copiedKey={copiedKey}
                onCopy={handleCopy}
              />
            </li>
            <li>
              XHTTP path:{" "}
              <GuideValueCopy
                copyKey="cdn-xhttp-path"
                value={effectivePath}
                copiedKey={copiedKey}
                onCopy={handleCopy}
              />
            </li>
            <li>
              Host / SNI to origin:{" "}
              <GuideValueCopy
                copyKey="cdn-host-header"
                value={deliveryForHeader}
                copiedKey={copiedKey}
                onCopy={handleCopy}
              />
            </li>
            {cdnCnameTarget.trim() ? (
              <li>
                DNS CNAME target:{" "}
                <GuideValueCopy
                  copyKey="cdn-cname-target"
                  value={cdnCnameTarget.trim()}
                  copiedKey={copiedKey}
                  onCopy={handleCopy}
                />
              </li>
            ) : null}
          </ul>
        </details>

        <form onSubmit={handleSubmit} style={formStyle}>
          <div style={fieldsGridStyle}>
            <label style={labelStyle}>
              Label
              <input value={label} onChange={(e) => setLabel(e.target.value)} style={inputStyle} required />
            </label>
            <label style={labelStyle}>
              Provider
              <select
                value={provider}
                onChange={(e) => setProvider(e.target.value as CdnEndpointDto["provider"])}
                style={inputStyle}
              >
                <option value="yandex-cdn">Yandex Cloud CDN</option>
                <option value="vk-cdn">VK Cloud CDN</option>
                <option value="custom">Other whitelisted CDN</option>
              </select>
            </label>
          </div>

          {!endpoint ? (
            <label style={labelStyle}>
              Origin server (exit VPN profile)
              <select
                value={originProfileId}
                onChange={(e) => setOriginProfileId(e.target.value)}
                style={inputStyle}
                required
              >
                {(profilesQuery.data ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label} ({p.host})
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p style={hintTextStyle}>
              Origin server: <strong>{endpoint.originLabel}</strong> ({endpoint.originHost}) — fixed after
              creation.
            </p>
          )}

          <label style={labelStyle}>
            Delivery domain
            <input
              value={deliveryDomain}
              onChange={(e) => setDeliveryDomain(e.target.value)}
              style={inputStyle}
              placeholder="cdn.example.com"
              required
            />
          </label>

          <label style={labelStyle}>
            CNAME target (optional)
            <input
              value={cdnCnameTarget}
              onChange={(e) => setCdnCnameTarget(e.target.value)}
              style={inputStyle}
              placeholder="Provider GSLB hostname"
            />
          </label>

          <label style={labelStyle}>
            XHTTP path on origin
            <input
              value={xhttpPath}
              onChange={(e) => setXhttpPath(e.target.value)}
              style={inputStyle}
              placeholder={endpoint ? endpoint.xhttpPath : "Auto-generated on create if empty"}
            />
          </label>

          <div style={fieldsGridStyle}>
            <label style={labelStyle}>
              Origin lockdown
              <select
                value={originLockdown}
                onChange={(e) => setOriginLockdown(e.target.value as "prep" | "enforced")}
                style={inputStyle}
              >
                <option value="prep">Prep (permissive until verified)</option>
                <option value="enforced">Enforced (X-Edge-Token required)</option>
              </select>
            </label>
            <label style={labelStyle}>
              Monthly quota (GB)
              <input
                type="number"
                min={1}
                value={monthlyQuotaGb}
                onChange={(e) => setMonthlyQuotaGb(e.target.value)}
                style={inputStyle}
              />
            </label>
          </div>

          <label style={checkboxRowStyle}>
            <input
              type="checkbox"
              checked={vlessencEnabled}
              onChange={(e) => setVlessencEnabled(e.target.checked)}
            />
            <span>Enable vlessenc (client encryption)</span>
          </label>

          <label style={checkboxRowStyle}>
            <input
              type="checkbox"
              checked={quotaGuardEnabled}
              onChange={(e) => setQuotaGuardEnabled(e.target.checked)}
            />
            <span>Enable monthly quota guard (nftables timer)</span>
          </label>

          <label style={labelStyle}>
            Notes
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              style={{ ...inputStyle, minHeight: "72px" }}
            />
          </label>

          {actionError ? (
            <p role="alert" style={errorBoxStyle}>
              {actionError}
            </p>
          ) : null}

          <div style={footerStyle}>
            <button type="button" onClick={onClose} style={secondaryButtonStyle}>
              Cancel
            </button>
            <button type="submit" disabled={saving} style={primaryButtonStyle}>
              {saving ? "Saving…" : endpoint ? "Save changes" : "Save endpoint"}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

const backdropStyle: CSSProperties = {
  position: "fixed",
  inset: 0,
  background: "rgba(15, 23, 42, 0.55)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: "20px",
  zIndex: 60,
  overflowY: "auto",
};

const cardStyle: CSSProperties = {
  width: "min(760px, 100%)",
  maxHeight: "90vh",
  overflowY: "auto",
  borderRadius: "20px",
  background: "#ffffff",
  border: "1px solid #e2e8f0",
  boxShadow: "0 24px 60px rgba(15, 23, 42, 0.25)",
  padding: "24px",
  display: "grid",
  gap: "16px",
};

const headerStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "flex-start",
  gap: "12px",
};

const eyebrowStyle: CSSProperties = {
  fontSize: "11px",
  fontWeight: 700,
  letterSpacing: "0.1em",
  textTransform: "uppercase",
  color: "#475569",
};

const titleStyle: CSSProperties = {
  margin: "4px 0 0",
  fontSize: "20px",
  color: "#0f172a",
};

const closeButtonStyle: CSSProperties = {
  borderRadius: "10px",
  border: "1px solid #cbd5e1",
  background: "#ffffff",
  color: "#0f172a",
  padding: "8px 14px",
  fontSize: "13px",
  fontWeight: 600,
  cursor: "pointer",
};

const introTextStyle: CSSProperties = {
  margin: 0,
  fontSize: "13px",
  color: "#475569",
  lineHeight: 1.5,
};

const instructionsDetailsStyle: CSSProperties = {
  fontSize: "13px",
  color: "#374151",
  background: "#f9fafb",
  border: "1px solid #e5e7eb",
  borderRadius: "10px",
  padding: "10px 12px",
};

const instructionsSummaryStyle: CSSProperties = {
  cursor: "pointer",
  fontWeight: 600,
  color: "#0f172a",
};

const hintTextStyle: CSSProperties = {
  fontSize: "12px",
  color: "#475569",
  lineHeight: 1.4,
  margin: "8px 0 0",
};

const instructionsSubListStyle: CSSProperties = {
  margin: "6px 0 0",
  paddingLeft: "18px",
  display: "grid",
  gap: "6px",
  fontSize: "12px",
  color: "#475569",
  lineHeight: 1.5,
};

const cdnProviderPillsStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "6px",
  marginTop: "10px",
  marginBottom: "8px",
};

const cdnProviderPillStyle: CSSProperties = {
  borderRadius: "999px",
  border: "1px solid #cbd5e1",
  background: "#ffffff",
  color: "#334155",
  padding: "5px 12px",
  fontSize: "11px",
  fontWeight: 600,
  cursor: "pointer",
};

const cdnProviderPillSelectedStyle: CSSProperties = {
  ...cdnProviderPillStyle,
  border: "1px solid #0f172a",
  background: "#0f172a",
  color: "#ffffff",
};

const providerWalkthroughStyle: CSSProperties = {
  margin: "4px 0 0",
  paddingLeft: "18px",
  display: "grid",
  gap: "6px",
  fontSize: "12px",
  color: "#475569",
  lineHeight: 1.5,
};

const providerGenericIntroStyle: CSSProperties = {
  margin: "6px 0 0",
  fontSize: "12px",
  color: "#475569",
  lineHeight: 1.5,
};

const cdnCopyValuesHeadingStyle: CSSProperties = {
  marginTop: "10px",
  fontSize: "11px",
  fontWeight: 700,
  letterSpacing: "0.04em",
  textTransform: "uppercase",
  color: "#64748b",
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
  verticalAlign: "middle",
};

const formStyle: CSSProperties = {
  display: "grid",
  gap: "12px",
};

const fieldsGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: "12px",
};

const labelStyle: CSSProperties = {
  display: "grid",
  gap: "6px",
  fontSize: "12px",
  fontWeight: 600,
  color: "#334155",
};

const checkboxRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "flex-start",
  gap: "10px",
  fontSize: "13px",
  fontWeight: 500,
  color: "#374151",
  cursor: "pointer",
};

const inputStyle: CSSProperties = {
  borderRadius: "10px",
  border: "1px solid #cbd5e1",
  padding: "9px 11px",
  fontSize: "13px",
  color: "#0f172a",
  background: "#ffffff",
};

const errorBoxStyle: CSSProperties = {
  margin: 0,
  borderRadius: "10px",
  border: "1px solid #fecaca",
  background: "#fef2f2",
  color: "#b91c1c",
  padding: "10px 12px",
  fontSize: "13px",
};

const footerStyle: CSSProperties = {
  display: "flex",
  justifyContent: "flex-end",
  gap: "12px",
  flexWrap: "wrap",
  paddingTop: "8px",
  borderTop: "1px solid #e2e8f0",
};

const primaryButtonStyle: CSSProperties = {
  borderRadius: "10px",
  border: "none",
  background: "#0f172a",
  color: "#ffffff",
  padding: "9px 15px",
  fontSize: "13px",
  fontWeight: 600,
  cursor: "pointer",
};

const secondaryButtonStyle: CSSProperties = {
  borderRadius: "10px",
  border: "1px solid #cbd5e1",
  background: "#ffffff",
  color: "#0f172a",
  padding: "9px 14px",
  fontSize: "13px",
  fontWeight: 600,
  cursor: "pointer",
};