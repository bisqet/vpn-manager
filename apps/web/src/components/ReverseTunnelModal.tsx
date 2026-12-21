import { useEffect, useState, type CSSProperties, type FormEvent } from "react";
import { ApiError, apiFetch } from "../api/client";

export type MgmtTunnelMode = "none" | "vless-reality" | "cdn-ws";

export type MgmtTunnelSummary = {
  enabled: boolean;
  mode: MgmtTunnelMode;
  localPort: number | null;
  cdnDomain: string | null;
};

type MgmtTunnelDto = {
  profileId: number;
  mode: MgmtTunnelMode;
  enabled: boolean;
  localPort: number;
  reverseDomain: string;
  panelHost: string | null;
  realityPort: number | null;
  realitySni: string | null;
  cdnDomain: string | null;
  cdnPath: string | null;
  cdnOriginPort: number | null;
};

type MgmtTunnelGetResponse = {
  profile: { id: number; label: string; host: string; sshPort: number };
  tunnel: MgmtTunnelDto | null;
  panelDefaults: {
    panelHost: string;
    realityPort: number;
    realitySni: string;
    realityPublicKey: string;
    realityShortId: string;
    cdnOriginPort: number;
  };
  nginxSnippet: string;
  uninstallCommand: string;
};

type MgmtTunnelSaveResponse = {
  tunnel: MgmtTunnelDto;
  bootstrapToken: string;
  bootstrapUrl: string;
  bootstrapCommand: string;
  bootstrapExpiresAt: string;
  nginxSnippet: string | null;
  uninstallCommand: string;
  portalApply: {
    applied: boolean;
    activeTunnels: number;
    error?: string;
  };
};

type MgmtTunnelTokenResponse = {
  bootstrapToken: string;
  bootstrapUrl: string;
  bootstrapCommand: string;
  bootstrapExpiresAt: string;
};

type MgmtTunnelDeleteResponse = {
  ok: true;
  uninstallCommand: string;
  portalApply: {
    applied: boolean;
    activeTunnels: number;
    error?: string;
  };
};

export type ReverseTunnelCheckOutcome = {
  reachable: boolean;
  latencyMs?: number;
  error?: string;
  transport?: "direct" | "vless-reality" | "cdn";
};

export type ReverseTunnelModalProps = {
  profile: {
    id: number;
    label: string;
    host: string;
    sshPort: number;
    serverStatusError: string | null;
    mgmtTunnel?: MgmtTunnelSummary | null;
  };
  triggeredByFailure?: boolean;
  onClose: () => void;
  onTunnelChanged: () => Promise<void> | void;
  onTestConnection: () => Promise<ReverseTunnelCheckOutcome>;
};

function getErrorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return "Request failed";
}

function defaultBrowserHost(): string {
  if (typeof window !== "undefined" && window.location?.hostname) {
    return window.location.hostname;
  }
  return "";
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

export function ReverseTunnelModal({
  profile,
  triggeredByFailure = false,
  onClose,
  onTunnelChanged,
  onTestConnection,
}: ReverseTunnelModalProps) {
  const [selectedMode, setSelectedMode] = useState<"vless-reality" | "cdn-ws">(
    profile.mgmtTunnel?.mode === "cdn-ws" ? "cdn-ws" : "vless-reality",
  );
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // VLESS-Reality fields
  const [panelHost, setPanelHost] = useState(defaultBrowserHost());
  const [realityPort, setRealityPort] = useState("24443");
  const [realitySni, setRealitySni] = useState("www.microsoft.com");

  // CDN fields
  const [cdnDomain, setCdnDomain] = useState("");
  const [cdnPath, setCdnPath] = useState("/mgmt-tunnel");
  const [cdnOriginPort, setCdnOriginPort] = useState("24444");

  // Active state & generated artifacts
  const [currentTunnel, setCurrentTunnel] = useState<MgmtTunnelDto | null>(null);
  const [bootstrapCommand, setBootstrapCommand] = useState<string | null>(null);
  const [bootstrapExpiresAt, setBootstrapExpiresAt] = useState<string | null>(null);
  const [nginxSnippet, setNginxSnippet] = useState<string | null>(null);
  const [uninstallCommand, setUninstallCommand] = useState<string | null>(null);
  const [portalWarning, setPortalWarning] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [disabling, setDisabling] = useState(false);
  const [testing, setTesting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<ReverseTunnelCheckOutcome | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);

    apiFetch<MgmtTunnelGetResponse>(`/api/profiles/${profile.id}/mgmt-tunnel`)
      .then((data) => {
        if (cancelled) return;
        setCurrentTunnel(data.tunnel);
        setNginxSnippet(data.nginxSnippet);
        setUninstallCommand(data.uninstallCommand);

        const initialHost =
          data.tunnel?.panelHost || data.panelDefaults.panelHost || defaultBrowserHost();
        setPanelHost(initialHost);
        setRealityPort(String(data.tunnel?.realityPort ?? data.panelDefaults.realityPort ?? 24443));
        setRealitySni(data.tunnel?.realitySni || data.panelDefaults.realitySni || "www.microsoft.com");
        setCdnDomain(data.tunnel?.cdnDomain ?? "");
        setCdnPath(data.tunnel?.cdnPath || "/mgmt-tunnel");
        setCdnOriginPort(
          String(data.tunnel?.cdnOriginPort ?? data.panelDefaults.cdnOriginPort ?? 24444),
        );

        if (data.tunnel?.enabled && (data.tunnel.mode === "vless-reality" || data.tunnel.mode === "cdn-ws")) {
          setSelectedMode(data.tunnel.mode);
        }
      })
      .catch((err) => {
        if (!cancelled) setLoadError(getErrorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [profile.id]);

  async function handleCopy(key: string, text: string) {
    const ok = await copyText(text);
    if (ok) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 2000);
    }
  }

  async function handleEnable(event: FormEvent) {
    event.preventDefault();
    setActionError(null);
    setPortalWarning(null);
    setTestResult(null);

    if (selectedMode === "vless-reality") {
      if (!panelHost.trim()) {
        setActionError("Enter the panel server's public IP or hostname.");
        return;
      }
      const parsedPort = Number(realityPort);
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        setActionError("Reality port must be a number between 1 and 65535.");
        return;
      }
    } else {
      if (!cdnDomain.trim()) {
        setActionError("Enter your CDN delivery domain (e.g. cdn.example.com).");
        return;
      }
      const parsedOrigin = Number(cdnOriginPort);
      if (!Number.isInteger(parsedOrigin) || parsedOrigin < 1024 || parsedOrigin > 65535) {
        setActionError("Panel origin port must be between 1024 and 65535.");
        return;
      }
    }

    setSaving(true);
    try {
      const payload =
        selectedMode === "vless-reality"
          ? {
              mode: "vless-reality" as const,
              panelHost: panelHost.trim(),
              realityPort: Number(realityPort),
              realitySni: realitySni.trim() || "www.microsoft.com",
            }
          : {
              mode: "cdn-ws" as const,
              cdnDomain: cdnDomain.trim(),
              cdnPath: cdnPath.trim() || "/mgmt-tunnel",
              cdnOriginPort: Number(cdnOriginPort),
              ...(panelHost.trim() ? { panelHost: panelHost.trim() } : {}),
            };

      const res = await apiFetch<MgmtTunnelSaveResponse>(
        `/api/profiles/${profile.id}/mgmt-tunnel`,
        { method: "POST", body: payload },
      );

      setCurrentTunnel(res.tunnel);
      setBootstrapCommand(res.bootstrapCommand);
      setBootstrapExpiresAt(res.bootstrapExpiresAt);
      if (res.nginxSnippet) setNginxSnippet(res.nginxSnippet);
      setUninstallCommand(res.uninstallCommand);
      if (!res.portalApply.applied && res.portalApply.error) {
        setPortalWarning(
          `Tunnel config saved, but reloading vpn-manager-mgmt-portal.service on this panel reported: ${res.portalApply.error}`,
        );
      }
      await onTunnelChanged();
    } catch (err) {
      setActionError(getErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleRegenerateToken() {
    setActionError(null);
    setRegenerating(true);
    try {
      const res = await apiFetch<MgmtTunnelTokenResponse>(
        `/api/profiles/${profile.id}/mgmt-tunnel/token`,
        { method: "POST" },
      );
      setBootstrapCommand(res.bootstrapCommand);
      setBootstrapExpiresAt(res.bootstrapExpiresAt);
    } catch (err) {
      setActionError(getErrorMessage(err));
    } finally {
      setRegenerating(false);
    }
  }

  async function handleDisable() {
    setActionError(null);
    setPortalWarning(null);
    setTestResult(null);
    setDisabling(true);
    try {
      const res = await apiFetch<MgmtTunnelDeleteResponse>(
        `/api/profiles/${profile.id}/mgmt-tunnel`,
        { method: "DELETE" },
      );
      setCurrentTunnel(null);
      setBootstrapCommand(null);
      setBootstrapExpiresAt(null);
      setUninstallCommand(res.uninstallCommand);
      if (!res.portalApply.applied && res.portalApply.error) {
        setPortalWarning(`Disabled in DB, but portal stop reported: ${res.portalApply.error}`);
      }
      await onTunnelChanged();
    } catch (err) {
      setActionError(getErrorMessage(err));
    } finally {
      setDisabling(false);
    }
  }

  async function handleTest() {
    setActionError(null);
    setTesting(true);
    try {
      const res = await onTestConnection();
      setTestResult(res);
    } catch (err) {
      setActionError(getErrorMessage(err));
    } finally {
      setTesting(false);
    }
  }

  const effectiveRealityPort = Number(realityPort) || 24443;
  const effectiveCdnPath = cdnPath.trim().startsWith("/")
    ? cdnPath.trim()
    : `/${cdnPath.trim() || "mgmt-tunnel"}`;
  const effectiveCdnOriginPort = Number(cdnOriginPort) || 24444;
  const liveNginxSnippet =
    nginxSnippet ??
    `location ${effectiveCdnPath} {
    proxy_pass http://127.0.0.1:${effectiveCdnOriginPort};
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_read_timeout 86400s;
    proxy_send_timeout 86400s;
}`;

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
        aria-labelledby="reverse-tunnel-modal-title"
        className="vm-modal-dialog"
        style={cardStyle}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={headerStyle}>
          <div>
            <div style={eyebrowStyle}>DPI / TSPU Bypass · Reverse SSH Tunnel</div>
            <h3 id="reverse-tunnel-modal-title" style={titleStyle}>
              Connect {profile.label} ({profile.host})
            </h3>
          </div>
          <button
            aria-label="Close reverse tunnel modal"
            onClick={onClose}
            style={closeButtonStyle}
            type="button"
          >
            Close
          </button>
        </div>

        {triggeredByFailure ? (
          <div role="status" style={failureBannerStyle}>
            <strong>Direct SSH to {profile.label} failed</strong>
            {profile.serverStatusError ? ` (${profile.serverStatusError})` : ""}. When DPI / TSPU
            blocks or throttles port 22 between servers, set up a reverse SSH tunnel so{" "}
            <strong>{profile.label}</strong> connects outward to this panel instead.
          </div>
        ) : (
          <p style={introTextStyle}>
            When direct SSH on port 22 is blocked or throttled by DPI / TSPU, the remote server can
            initiate an outbound reverse tunnel to this panel and expose its local SSH port safely.
          </p>
        )}

        {currentTunnel?.enabled ? (
          <div style={activeBadgeRowStyle}>
            <span style={activePillStyle}>
              Active mode:{" "}
              {currentTunnel.mode === "vless-reality"
                ? "VLESS-Reality"
                : "Reverse tunnel SSH through CDN"}{" "}
              · 127.0.0.1:{currentTunnel.localPort}
            </span>
          </div>
        ) : null}

        {loading ? (
          <p style={mutedTextStyle}>Loading tunnel settings…</p>
        ) : loadError ? (
          <p role="alert" style={errorBoxStyle}>
            {loadError}
          </p>
        ) : (
          <>
            <div role="tablist" aria-label="Reverse tunnel method" style={modeGridStyle}>
              <button
                role="tab"
                aria-selected={selectedMode === "vless-reality"}
                type="button"
                onClick={() => {
                  setSelectedMode("vless-reality");
                  setActionError(null);
                }}
                style={selectedMode === "vless-reality" ? modeCardSelectedStyle : modeCardStyle}
              >
                <div style={modeCardTitleStyle}>1. VLESS-Reality</div>
                <div style={modeCardDescStyle}>
                  No CDN needed. Masks the reverse SSH tunnel as TLS 1.3 traffic to a whitelisted
                  SNI.
                </div>
              </button>

              <button
                role="tab"
                aria-selected={selectedMode === "cdn-ws"}
                type="button"
                onClick={() => {
                  setSelectedMode("cdn-ws");
                  setActionError(null);
                }}
                style={selectedMode === "cdn-ws" ? modeCardSelectedStyle : modeCardStyle}
              >
                <div style={modeCardTitleStyle}>2. Reverse tunnel SSH through CDN</div>
                <div style={modeCardDescStyle}>
                  Routes through Yandex Cloud CDN or Cloudflare over HTTPS WebSocket — survives
                  panel IP blocks and strict whitelists.
                </div>
              </button>
            </div>

            <form onSubmit={(e) => void handleEnable(e)} style={formStyle}>
              {selectedMode === "vless-reality" ? (
                <div style={fieldsGridStyle}>
                  <label style={labelStyle}>
                    Panel public IP / Host
                    <input
                      value={panelHost}
                      onChange={(e) => setPanelHost(e.target.value)}
                      placeholder="panel.example.com or 203.0.113.10"
                      style={inputStyle}
                    />
                  </label>
                  <label style={labelStyle}>
                    Reality TCP Port
                    <input
                      value={realityPort}
                      onChange={(e) => setRealityPort(e.target.value)}
                      inputMode="numeric"
                      style={inputStyle}
                    />
                  </label>
                  <label style={labelStyle}>
                    Target SNI
                    <input
                      value={realitySni}
                      onChange={(e) => setRealitySni(e.target.value)}
                      placeholder="www.microsoft.com"
                      style={inputStyle}
                    />
                  </label>
                </div>
              ) : (
                <div style={fieldsGridStyle}>
                  <label style={labelStyle}>
                    CDN Delivery Domain
                    <input
                      value={cdnDomain}
                      onChange={(e) => setCdnDomain(e.target.value)}
                      placeholder="cdn.example.com"
                      style={inputStyle}
                    />
                  </label>
                  <label style={labelStyle}>
                    WebSocket Path
                    <input
                      value={cdnPath}
                      onChange={(e) => setCdnPath(e.target.value)}
                      placeholder="/mgmt-tunnel"
                      style={inputStyle}
                    />
                  </label>
                  <label style={labelStyle}>
                    Panel Origin Port (localhost)
                    <input
                      value={cdnOriginPort}
                      onChange={(e) => setCdnOriginPort(e.target.value)}
                      inputMode="numeric"
                      style={inputStyle}
                    />
                  </label>
                </div>
              )}

              <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", alignItems: "center" }}>
                <button disabled={saving} style={primaryButtonStyle} type="submit">
                  {saving ? "Configuring…" : "Enable & generate command"}
                </button>
                {currentTunnel?.enabled && currentTunnel.mode === selectedMode ? (
                  <button
                    disabled={regenerating}
                    onClick={() => void handleRegenerateToken()}
                    style={secondaryButtonStyle}
                    type="button"
                  >
                    {regenerating ? "Regenerating…" : "Regenerate token"}
                  </button>
                ) : null}
              </div>
            </form>

            {actionError ? (
              <p role="alert" style={errorBoxStyle}>
                {actionError}
              </p>
            ) : null}

            {portalWarning ? <p style={warningBoxStyle}>{portalWarning}</p> : null}

            {bootstrapCommand ? (
              <div style={codeSectionStyle}>
                <div style={codeHeaderStyle}>
                  <strong>One-line bootstrap command (single-use, expires in 15 min)</strong>
                  <button
                    onClick={() => void handleCopy("bootstrap", bootstrapCommand)}
                    style={smallButtonStyle}
                    type="button"
                  >
                    {copiedKey === "bootstrap" ? "Copied!" : "Copy command"}
                  </button>
                </div>
                <pre style={codeBlockStyle}>{bootstrapCommand}</pre>
                <div style={hintTextStyle}>
                  If your panel uses a self-signed TLS certificate, replace <code>curl -fsSL</code>{" "}
                  with <code>curl -kfsSL</code>.
                  {bootstrapExpiresAt
                    ? ` Token expires at ${new Date(bootstrapExpiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.`
                    : ""}
                </div>
              </div>
            ) : null}

            {selectedMode === "cdn-ws" ? (
              <div style={codeSectionStyle}>
                <div style={codeHeaderStyle}>
                  <strong>Nginx location block (on this panel server)</strong>
                  <button
                    onClick={() => void handleCopy("nginx", liveNginxSnippet)}
                    style={smallButtonStyle}
                    type="button"
                  >
                    {copiedKey === "nginx" ? "Copied!" : "Copy nginx snippet"}
                  </button>
                </div>
                <pre style={codeBlockStyle}>{liveNginxSnippet}</pre>
              </div>
            ) : null}

            <div style={instructionsBoxStyle}>
              <div style={instructionsTitleStyle}>
                Step-by-step instructions (
                {selectedMode === "vless-reality" ? "VLESS-Reality" : "Reverse tunnel SSH through CDN"})
              </div>
              {selectedMode === "vless-reality" ? (
                <ol style={instructionsListStyle}>
                  <li>
                    Ensure TCP port <code>{effectiveRealityPort}</code> is open in the firewall on
                    this panel server (UFW is updated automatically when active).
                  </li>
                  <li>
                    Click <strong>Enable &amp; generate command</strong> above to start the panel
                    portal and create a single-use bootstrap link.
                  </li>
                  <li>
                    Open your VPS provider&apos;s web console / VNC for{" "}
                    <strong>{profile.label}</strong>, paste and run the generated one-line command
                    (takes ~15 s and installs <code>vpn-manager-mgmt-bridge.service</code>).
                  </li>
                  <li>
                    Click <strong>Test connection</strong> below to verify SSH now works over
                    VLESS-Reality.
                  </li>
                </ol>
              ) : (
                <ol style={instructionsListStyle}>
                  <li>
                    Point your CDN origin (Yandex Cloud CDN or Cloudflare) to this panel server over
                    HTTPS and allow WebSocket upgrades on <code>{effectiveCdnPath}</code>.
                  </li>
                  <li>
                    Add the <code>location {effectiveCdnPath}</code> block shown above to nginx on
                    this panel server and reload nginx (
                    <code>sudo nginx -t &amp;&amp; sudo systemctl reload nginx</code>).
                  </li>
                  <li>
                    Click <strong>Enable &amp; generate command</strong>, then open your VPS
                    provider&apos;s web console / VNC for <strong>{profile.label}</strong> and run
                    the generated one-line command.
                  </li>
                  <li>
                    Click <strong>Test connection</strong> below to verify SSH works through the CDN
                    reverse tunnel.
                  </li>
                </ol>
              )}
            </div>

            {testResult ? (
              <div
                role="status"
                style={testResult.reachable ? successBoxStyle : errorBoxStyle}
              >
                {testResult.reachable ? (
                  <>
                    <strong>Connected!</strong> SSH is reachable
                    {testResult.latencyMs != null ? ` in ${testResult.latencyMs} ms` : ""}
                    {testResult.transport === "vless-reality"
                      ? " via VLESS-Reality"
                      : testResult.transport === "cdn"
                        ? " via CDN reverse tunnel"
                        : " (direct)"}
                    .
                  </>
                ) : (
                  <>
                    <strong>Still unreachable:</strong> {testResult.error ?? "SSH connection failed"}
                  </>
                )}
              </div>
            ) : null}

            {!currentTunnel?.enabled && uninstallCommand ? (
              <details style={{ fontSize: "12px", color: "#475569" }}>
                <summary style={{ cursor: "pointer", fontWeight: 600 }}>
                  Uninstall command for remote server
                </summary>
                <pre style={{ ...codeBlockStyle, marginTop: "6px" }}>{uninstallCommand}</pre>
              </details>
            ) : null}

            <div style={footerStyle}>
              <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
                <button
                  disabled={testing}
                  onClick={() => void handleTest()}
                  style={primaryButtonStyle}
                  type="button"
                >
                  {testing ? "Testing…" : "Test connection"}
                </button>
                {currentTunnel?.enabled ? (
                  <button
                    disabled={disabling}
                    onClick={() => void handleDisable()}
                    style={dangerButtonStyle}
                    type="button"
                  >
                    {disabling ? "Disabling…" : "Disable tunnel"}
                  </button>
                ) : null}
              </div>
              <button onClick={onClose} style={secondaryButtonStyle} type="button">
                Done
              </button>
            </div>
          </>
        )}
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

const failureBannerStyle: CSSProperties = {
  borderRadius: "12px",
  background: "#fffbeb",
  border: "1px solid #fcd34d",
  color: "#92400e",
  padding: "12px 14px",
  fontSize: "13px",
  lineHeight: 1.5,
};

const introTextStyle: CSSProperties = {
  margin: 0,
  fontSize: "13px",
  color: "#475569",
  lineHeight: 1.5,
};

const activeBadgeRowStyle: CSSProperties = {
  display: "flex",
  gap: "8px",
  flexWrap: "wrap",
};

const activePillStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  borderRadius: "999px",
  background: "#ecfdf5",
  border: "1px solid #a7f3d0",
  color: "#065f46",
  padding: "4px 12px",
  fontSize: "12px",
  fontWeight: 600,
};

const modeGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
  gap: "12px",
};

const modeCardStyle: CSSProperties = {
  textAlign: "left",
  borderRadius: "14px",
  border: "1px solid #cbd5e1",
  background: "#f8fafc",
  padding: "14px",
  cursor: "pointer",
  display: "grid",
  gap: "6px",
};

const modeCardSelectedStyle: CSSProperties = {
  ...modeCardStyle,
  border: "2px solid #0f172a",
  background: "#ffffff",
  boxShadow: "0 4px 14px rgba(15, 23, 42, 0.08)",
};

const modeCardTitleStyle: CSSProperties = {
  fontSize: "14px",
  fontWeight: 700,
  color: "#0f172a",
};

const modeCardDescStyle: CSSProperties = {
  fontSize: "12px",
  color: "#475569",
  lineHeight: 1.45,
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

const inputStyle: CSSProperties = {
  borderRadius: "10px",
  border: "1px solid #cbd5e1",
  padding: "9px 11px",
  fontSize: "13px",
  color: "#0f172a",
  background: "#ffffff",
};

const codeSectionStyle: CSSProperties = {
  borderRadius: "12px",
  border: "1px solid #e2e8f0",
  background: "#f8fafc",
  padding: "12px",
  display: "grid",
  gap: "8px",
};

const codeHeaderStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  gap: "8px",
  fontSize: "12px",
  color: "#0f172a",
};

const codeBlockStyle: CSSProperties = {
  margin: 0,
  padding: "10px 12px",
  borderRadius: "8px",
  background: "#0f172a",
  color: "#f8fafc",
  fontSize: "12px",
  lineHeight: 1.45,
  overflowX: "auto",
  whiteSpace: "pre-wrap",
  wordBreak: "break-all",
};

const hintTextStyle: CSSProperties = {
  fontSize: "12px",
  color: "#475569",
  lineHeight: 1.4,
};

const instructionsBoxStyle: CSSProperties = {
  borderRadius: "12px",
  border: "1px solid #e2e8f0",
  background: "#f8fafc",
  padding: "14px 16px",
};

const instructionsTitleStyle: CSSProperties = {
  fontSize: "13px",
  fontWeight: 700,
  color: "#0f172a",
  marginBottom: "8px",
};

const instructionsListStyle: CSSProperties = {
  margin: 0,
  paddingLeft: "20px",
  display: "grid",
  gap: "6px",
  fontSize: "13px",
  color: "#334155",
  lineHeight: 1.5,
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

const smallButtonStyle: CSSProperties = {
  borderRadius: "8px",
  border: "1px solid #cbd5e1",
  background: "#ffffff",
  color: "#0f172a",
  padding: "5px 10px",
  fontSize: "12px",
  fontWeight: 600,
  cursor: "pointer",
};

const dangerButtonStyle: CSSProperties = {
  borderRadius: "10px",
  border: "1px solid #fecaca",
  background: "#fef2f2",
  color: "#b91c1c",
  padding: "9px 14px",
  fontSize: "13px",
  fontWeight: 600,
  cursor: "pointer",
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

const warningBoxStyle: CSSProperties = {
  margin: 0,
  borderRadius: "10px",
  border: "1px solid #fcd34d",
  background: "#fffbeb",
  color: "#92400e",
  padding: "10px 12px",
  fontSize: "12px",
};

const successBoxStyle: CSSProperties = {
  margin: 0,
  borderRadius: "10px",
  border: "1px solid #a7f3d0",
  background: "#ecfdf5",
  color: "#065f46",
  padding: "10px 12px",
  fontSize: "13px",
};

const mutedTextStyle: CSSProperties = {
  margin: 0,
  fontSize: "13px",
  color: "#64748b",
};

const footerStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  gap: "12px",
  flexWrap: "wrap",
  paddingTop: "8px",
  borderTop: "1px solid #e2e8f0",
};
