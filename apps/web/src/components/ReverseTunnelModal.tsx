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

type MgmtTunnelSetupGuide = {
  targetServerLabel: string;
  targetServerHost: string;
  targetServerSshPort: number;
  panelPublicHost: string;
  bridgeSystemdUnit: string;
  portalSystemdUnit: string;
  vlessReality: {
    portalTcpPort: number;
    targetSni: string;
  };
  cdn: {
    deliveryDomain: string | null;
    originHost: string;
    originHttpsPort: number;
    webSocketPath: string;
    hostHeader: string | null;
    panelLoopbackOriginPort: number;
  };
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
  setupGuide: MgmtTunnelSetupGuide;
};

type MgmtTunnelSaveResponse = {
  tunnel: MgmtTunnelDto;
  bootstrapToken: string;
  bootstrapUrl: string;
  bootstrapCommand: string;
  inlineScript: string;
  inlineCommand: string;
  bootstrapExpiresAt: string;
  nginxSnippet: string | null;
  uninstallCommand: string;
  setupGuide: MgmtTunnelSetupGuide;
  nginxConfigured: boolean;
  nginxError?: string;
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
  inlineScript: string;
  inlineCommand: string;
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

function mergeSetupGuide(
  base: MgmtTunnelSetupGuide | null,
  profile: ReverseTunnelModalProps["profile"],
  form: {
    panelHost: string;
    realityPort: string;
    realitySni: string;
    cdnDomain: string;
    cdnPath: string;
    cdnOriginPort: string;
  },
): MgmtTunnelSetupGuide {
  const panelPublicHost = form.panelHost.trim() || base?.panelPublicHost || defaultBrowserHost();
  const trimmedPath = form.cdnPath.trim() || "mgmt-tunnel";
  const webSocketPath = trimmedPath.startsWith("/") ? trimmedPath : `/${trimmedPath}`;
  const deliveryDomain = form.cdnDomain.trim() || base?.cdn.deliveryDomain || null;

  return {
    targetServerLabel: profile.label,
    targetServerHost: profile.host,
    targetServerSshPort: profile.sshPort,
    panelPublicHost,
    bridgeSystemdUnit: base?.bridgeSystemdUnit ?? "vpn-manager-mgmt-bridge.service",
    portalSystemdUnit: base?.portalSystemdUnit ?? "vpn-manager-mgmt-portal.service",
    vlessReality: {
      portalTcpPort:
        Number(form.realityPort) || base?.vlessReality.portalTcpPort || 24443,
      targetSni: form.realitySni.trim() || base?.vlessReality.targetSni || "www.microsoft.com",
    },
    cdn: {
      deliveryDomain,
      originHost: panelPublicHost,
      originHttpsPort: 443,
      webSocketPath,
      hostHeader: deliveryDomain,
      panelLoopbackOriginPort:
        Number(form.cdnOriginPort) || base?.cdn.panelLoopbackOriginPort || 24444,
    },
  };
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
  const [inlineCommand, setInlineCommand] = useState<string | null>(null);
  const [bootstrapExpiresAt, setBootstrapExpiresAt] = useState<string | null>(null);
  const [nginxSnippet, setNginxSnippet] = useState<string | null>(null);
  const [uninstallCommand, setUninstallCommand] = useState<string | null>(null);
  const [setupGuideBase, setSetupGuideBase] = useState<MgmtTunnelSetupGuide | null>(null);
  const [nginxConfigured, setNginxConfigured] = useState(false);
  const [nginxError, setNginxError] = useState<string | null>(null);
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
        setSetupGuideBase(data.setupGuide);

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
    setNginxConfigured(false);
    setNginxError(null);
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
      setInlineCommand(res.inlineCommand);
      setBootstrapExpiresAt(res.bootstrapExpiresAt);
      if (res.nginxSnippet) setNginxSnippet(res.nginxSnippet);
      setUninstallCommand(res.uninstallCommand);
      setSetupGuideBase(res.setupGuide);
      if (selectedMode === "cdn-ws") {
        setNginxConfigured(res.nginxConfigured);
        setNginxError(res.nginxError ?? null);
      }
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
      setInlineCommand(res.inlineCommand);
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
      setInlineCommand(null);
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

  const effectiveCdnPath = cdnPath.trim().startsWith("/")
    ? cdnPath.trim()
    : `/${cdnPath.trim() || "mgmt-tunnel"}`;
  const effectiveCdnOriginPort = Number(cdnOriginPort) || 24444;
  const guide = mergeSetupGuide(setupGuideBase, profile, {
    panelHost,
    realityPort,
    realitySni,
    cdnDomain,
    cdnPath,
    cdnOriginPort,
  });
  const cdnDeliveryLabel =
    guide.cdn.deliveryDomain ?? (cdnDomain.trim() || "your CDN delivery domain from the form above");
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
                  Masks the reverse SSH tunnel as TLS 1.3 traffic to a whitelisted SNI.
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

            {selectedMode === "cdn-ws" && nginxConfigured ? (
              <p role="status" style={successBoxStyle}>
                Nginx on this panel was updated automatically for WebSocket path{" "}
                <code>{guide.cdn.webSocketPath}</code> (validated with <code>nginx -t</code> and
                reloaded).
              </p>
            ) : null}

            {selectedMode === "cdn-ws" && nginxError ? (
              <p role="alert" style={warningBoxStyle}>
                Automatic nginx setup could not run: {nginxError} Use the manual nginx snippet in the
                step-by-step guide below.
              </p>
            ) : null}

            {bootstrapCommand ? (
              <div style={codeSectionStyle}>
                <div style={codeHeaderStyle}>
                  <strong>One-line bootstrap command (single-use, expires in 15 min)</strong>
                  <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                    <button
                      onClick={() => void handleCopy("bootstrap", bootstrapCommand)}
                      style={smallButtonStyle}
                      type="button"
                    >
                      {copiedKey === "bootstrap" ? "Copied!" : "Copy command"}
                    </button>
                    {inlineCommand ? (
                      <button
                        onClick={() => void handleCopy("inline", inlineCommand)}
                        style={smallButtonStyle}
                        type="button"
                      >
                        {copiedKey === "inline" ? "Copied!" : "Copy inline script"}
                      </button>
                    ) : null}
                  </div>
                </div>
                <pre style={codeBlockStyle}>{bootstrapCommand}</pre>
                <div style={hintTextStyle}>
                  If your panel uses a self-signed TLS certificate, replace <code>curl -fsSL</code>{" "}
                  with <code>curl -kfsSL</code>. If the remote server cannot reach this panel on
                  port 2053 (common with CDN mode or blocked management ports), use{" "}
                  <strong>Copy inline script</strong> and paste it into your provider&apos;s web
                  console instead of curling the bootstrap URL.
                  {bootstrapExpiresAt
                    ? ` Token expires at ${new Date(bootstrapExpiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.`
                    : ""}
                </div>
              </div>
            ) : null}

            <details
              data-testid="mgmt-tunnel-setup-guide"
              style={instructionsDetailsStyle}
            >
              <summary style={instructionsSummaryStyle}>
                Step-by-step instructions (
                {selectedMode === "vless-reality" ? "VLESS-Reality" : "Reverse tunnel SSH through CDN"})
              </summary>
              {selectedMode === "vless-reality" ? (
                <ol style={instructionsListStyle}>
                  <li>
                    On this panel server (
                    <GuideValueCopy
                      copyKey="guide-panel-host"
                      value={guide.panelPublicHost}
                      copiedKey={copiedKey}
                      onCopy={handleCopy}
                    />
                    ), open inbound TCP{" "}
                    <GuideValueCopy
                      copyKey="guide-reality-port"
                      value={String(guide.vlessReality.portalTcpPort)}
                      copiedKey={copiedKey}
                      onCopy={handleCopy}
                    />{" "}
                    (Reality portal port). UFW on the panel is updated automatically when the tunnel
                    is active.
                  </li>
                  <li>
                    Click <strong>Enable &amp; generate command</strong> above. That starts{" "}
                    <GuideValueCopy
                      copyKey="guide-portal-unit"
                      value={guide.portalSystemdUnit}
                      copiedKey={copiedKey}
                      onCopy={handleCopy}
                    />{" "}
                    on the panel and issues a single-use bootstrap token (the outbound bridge targets
                    SNI{" "}
                    <GuideValueCopy
                      copyKey="guide-reality-sni"
                      value={guide.vlessReality.targetSni}
                      copiedKey={copiedKey}
                      onCopy={handleCopy}
                    />
                    ).
                  </li>
                  <li>
                    Open your VPS provider&apos;s web console for{" "}
                    <strong>
                      {guide.targetServerLabel}
                    </strong>{" "}
                    (
                    <GuideValueCopy
                      copyKey="guide-target-host"
                      value={guide.targetServerHost}
                      copiedKey={copiedKey}
                      onCopy={handleCopy}
                    />
                    , SSH port{" "}
                    <GuideValueCopy
                      copyKey="guide-target-ssh"
                      value={String(guide.targetServerSshPort)}
                      copiedKey={copiedKey}
                      onCopy={handleCopy}
                    />
                    ) and run the bootstrap:
                    <ul style={instructionsSubListStyle}>
                      <li>
                        If the server can reach this panel&apos;s HTTPS bootstrap URL, copy{" "}
                        <strong>Copy command</strong> and paste the one-line{" "}
                        <code>curl … | sudo bash</code> command.
                        {bootstrapCommand ? (
                          <>
                            {" "}
                            Current command:{" "}
                            <GuideValueCopy
                              copyKey="guide-bootstrap-curl"
                              value={bootstrapCommand}
                              copiedKey={copiedKey}
                              onCopy={handleCopy}
                            />
                          </>
                        ) : (
                          <> Generate it with <strong>Enable &amp; generate command</strong> first.</>
                        )}
                      </li>
                      <li>
                        If the server cannot <code>curl</code> the panel (for example management port{" "}
                        <code>2053</code> or the bootstrap URL is blocked), use{" "}
                        <strong>Copy inline script</strong> instead and paste the heredoc into the
                        console (installs{" "}
                        <GuideValueCopy
                          copyKey="guide-bridge-unit"
                          value={guide.bridgeSystemdUnit}
                          copiedKey={copiedKey}
                          onCopy={handleCopy}
                        />
                        ).
                      </li>
                    </ul>
                  </li>
                  <li>
                    Return here and click <strong>Test connection</strong> to confirm SSH to{" "}
                    <strong>{guide.targetServerLabel}</strong> works over VLESS-Reality to{" "}
                    <code>{guide.panelPublicHost}:{guide.vlessReality.portalTcpPort}</code>.
                  </li>
                </ol>
              ) : (
                <ol style={instructionsListStyle}>
                  <li>
                    In <strong>Yandex Cloud CDN</strong> or <strong>Cloudflare</strong>, create (or
                    edit) a CDN resource with these exact origin settings:
                    <ul style={instructionsSubListStyle}>
                      <li>
                        Origin host / address:{" "}
                        <GuideValueCopy
                          copyKey="guide-cdn-origin-host"
                          value={guide.cdn.originHost}
                          copiedKey={copiedKey}
                          onCopy={handleCopy}
                        />
                      </li>
                      <li>
                        Origin port:{" "}
                        <GuideValueCopy
                          copyKey="guide-cdn-origin-https"
                          value={String(guide.cdn.originHttpsPort)}
                          copiedKey={copiedKey}
                          onCopy={handleCopy}
                        />{" "}
                        (HTTPS to nginx on this panel)
                      </li>
                      <li>
                        WebSocket path to forward:{" "}
                        <GuideValueCopy
                          copyKey="guide-cdn-ws-path"
                          value={guide.cdn.webSocketPath}
                          copiedKey={copiedKey}
                          onCopy={handleCopy}
                        />{" "}
                        — enable <strong>WebSocket</strong> / long-lived HTTP upgrades in the CDN
                        provider.
                      </li>
                      <li>
                        Delivery domain (copy into <strong>CDN Delivery Domain</strong> above if not
                        saved yet):{" "}
                        {guide.cdn.deliveryDomain ? (
                          <GuideValueCopy
                            copyKey="guide-cdn-delivery"
                            value={guide.cdn.deliveryDomain}
                            copiedKey={copiedKey}
                            onCopy={handleCopy}
                          />
                        ) : (
                          <code>{cdnDeliveryLabel}</code>
                        )}
                      </li>
                      <li>
                        <code>Host</code> / SNI header the edge should send to origin:{" "}
                        {guide.cdn.hostHeader ? (
                          <GuideValueCopy
                            copyKey="guide-cdn-host-header"
                            value={guide.cdn.hostHeader}
                            copiedKey={copiedKey}
                            onCopy={handleCopy}
                          />
                        ) : (
                          <em>same as your delivery domain once entered</em>
                        )}
                      </li>
                    </ul>
                  </li>
                  <li>
                    {nginxConfigured ? (
                      <>
                        Nginx on this panel was configured automatically for{" "}
                        <code>{guide.cdn.webSocketPath}</code> →{" "}
                        <code>127.0.0.1:{guide.cdn.panelLoopbackOriginPort}</code> (
                        <code>nginx -t</code> + reload). No manual edit needed.
                      </>
                    ) : (
                      <>
                        On this panel server, add this nginx location block (proxy to loopback port{" "}
                        <GuideValueCopy
                          copyKey="guide-cdn-loopback"
                          value={String(guide.cdn.panelLoopbackOriginPort)}
                          copiedKey={copiedKey}
                          onCopy={handleCopy}
                        />
                        ), then reload:{" "}
                        <GuideValueCopy
                          copyKey="guide-nginx-reload"
                          value="sudo nginx -t && sudo systemctl reload nginx"
                          copiedKey={copiedKey}
                          onCopy={handleCopy}
                        />
                        <pre style={{ ...codeBlockStyle, marginTop: "8px" }}>{liveNginxSnippet}</pre>
                        <button
                          onClick={() => void handleCopy("nginx", liveNginxSnippet)}
                          style={smallButtonStyle}
                          type="button"
                        >
                          {copiedKey === "nginx" ? "Copied!" : "Copy nginx snippet"}
                        </button>
                      </>
                    )}
                  </li>
                  <li>
                    Click <strong>Enable &amp; generate command</strong> (starts{" "}
                    <code>{guide.portalSystemdUnit}</code> on the panel).
                  </li>
                  <li>
                    On{" "}
                    <strong>{guide.targetServerLabel}</strong> (
                    <GuideValueCopy
                      copyKey="guide-target-host-cdn"
                      value={guide.targetServerHost}
                      copiedKey={copiedKey}
                      onCopy={handleCopy}
                    />
                    ) open the provider web console and install the bridge (
                    <code>{guide.bridgeSystemdUnit}</code>):
                    <ul style={instructionsSubListStyle}>
                      <li>
                        Preferred when reachable: <strong>Copy command</strong> (
                        <code>curl … | sudo bash</code> via CDN / HTTPS).
                      </li>
                      <li>
                        If the server cannot reach the panel bootstrap URL on port{" "}
                        <code>2053</code> or your management HTTPS port, use{" "}
                        <strong>Copy inline script</strong> (outbound tunnel uses delivery domain{" "}
                        {guide.cdn.deliveryDomain ? (
                          <code>{guide.cdn.deliveryDomain}</code>
                        ) : (
                          <code>{cdnDeliveryLabel}</code>
                        )}{" "}
                        on <code>443</code>).
                      </li>
                    </ul>
                  </li>
                  <li>
                    Click <strong>Test connection</strong> to verify SSH to{" "}
                    <strong>{guide.targetServerLabel}</strong> via CDN WebSocket path{" "}
                    <code>{guide.cdn.webSocketPath}</code>.
                  </li>
                </ol>
              )}
            </details>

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

const instructionsListStyle: CSSProperties = {
  margin: "8px 0 0",
  paddingLeft: "20px",
  display: "grid",
  gap: "8px",
  fontSize: "13px",
  color: "#334155",
  lineHeight: 1.55,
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
