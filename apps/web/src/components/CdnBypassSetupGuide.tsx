import { useState, type CSSProperties } from "react";
import { YandexCdnVisualGuide } from "./YandexCdnVisualGuide";

export type CdnBypassProvider = "yandex-cdn" | "vk-cdn" | "custom";

export type CdnBypassSetupGuideProps = {
  provider: CdnBypassProvider;
  providerLabel: string;
  originHost: string;
  deliveryDomain: string;
  xhttpPath: string;
  /** When reusing a delivery domain, skip creating a new CDN resource in the provider console. */
  reuseMode?: boolean;
};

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

export function CdnBypassSetupGuide({
  provider,
  providerLabel,
  originHost,
  deliveryDomain,
  xhttpPath,
  reuseMode,
}: CdnBypassSetupGuideProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const effectivePath = xhttpPath.trim() || "/assets/v2/<auto>";
  const deliveryForHeader = deliveryDomain.trim() || "<delivery domain>";

  async function handleCopy(key: string, text: string) {
    const ok = await copyText(text);
    if (ok) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 2000);
    }
  }

  return (
    <details data-testid="cdn-setup-guide" style={instructionsDetailsStyle}>
      <summary style={instructionsSummaryStyle}>How to set up {providerLabel}</summary>
      {reuseMode ? (
        <p style={hintTextStyle} data-testid="cdn-reuse-mode-hint">
          You are <strong>reusing an existing delivery domain</strong> on this exit. You do not need to
          create a new CDN resource — VPN Manager merges your route on <strong>Apply chain</strong>.
        </p>
      ) : (
        <p style={hintTextStyle}>
          Create the CDN resource in your provider console first, then paste the delivery hostname and path
          into the fields above. Before <strong>Apply chain</strong>, the exit server needs a Let&apos;s Encrypt
          certificate at <code>/etc/letsencrypt/live/&lt;domain&gt;/</code> for the delivery domain.
        </p>
      )}

      {!reuseMode && provider === "yandex-cdn" ? (
        <>
          <p style={hintTextStyle}>
            Yandex Cloud CDN does not issue Let&apos;s Encrypt inside the CDN wizard. In{" "}
            <strong>Certificate Manager</strong>, create a managed <strong>Let&apos;s Encrypt</strong>{" "}
            certificate for the delivery domain, complete DNS validation, and wait until status is{" "}
            <strong>Issued</strong> before creating the CDN resource. See{" "}
            <a
              href="https://yandex.cloud/en/docs/cdn/operations/resources/create-resource"
              target="_blank"
              rel="noreferrer"
            >
              Creating a CDN resource
            </a>
            .
          </p>
          <YandexCdnVisualGuide mode="cdn-bypass" />
        </>
      ) : null}

      {!reuseMode && provider === "vk-cdn" ? (
        <ol style={providerWalkthroughStyle}>
          <li>
            Follow{" "}
            <a
              href="https://cloud.vk.ru/docs/en/networks/cdn/instructions/create-resource"
              target="_blank"
              rel="noreferrer"
            >
              VK Cloud: create a CDN resource
            </a>{" "}
            (console:{" "}
            <a href="https://msk.cloud.vk.com/app/" target="_blank" rel="noreferrer">
              VK Cloud Console
            </a>
            ).
          </li>
          <li>
            Origin: <strong>HTTPS</strong> on port <strong>443</strong>; set <strong>Host</strong> / SNI to the
            delivery domain.
          </li>
          <li>Disable caching and compression on the XHTTP path; allow <strong>GET</strong>.</li>
          <li>
            Add a static origin request header <code>X-Edge-Token</code> (value from VPN Manager after save).
          </li>
          <li>Create an <strong>unproxied</strong> CNAME from your delivery domain to the CDN target hostname.</li>
        </ol>
      ) : null}

      {!reuseMode && provider === "custom" ? (
        <p style={providerGenericIntroStyle}>
          Point the CDN origin to your exit server over <strong>HTTPS on port 443</strong>. Set{" "}
          <code>Host</code> / SNI to the delivery hostname, disable caching and compression on the XHTTP path,
          allow <strong>GET</strong>, add a static origin header <code>X-Edge-Token</code>, and create an
          unproxied <strong>CNAME</strong> to the CDN target. Paste the delivery hostname into{" "}
          <strong>Delivery domain</strong>.
        </p>
      ) : null}

      {!reuseMode ? (
        <>
          <div style={cdnCopyValuesHeadingStyle}>Copy these values</div>
          <ul style={instructionsSubListStyle}>
            <li>
              Origin host:{" "}
              <GuideValueCopy
                copyKey="cdn-origin-host"
                value={originHost || "<exit server host>"}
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
          </ul>
        </>
      ) : null}
    </details>
  );
}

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