import { useState, type CSSProperties, type ReactNode } from "react";
import { GuideScreenshotLightbox } from "./GuideScreenshotLightbox";
import {
  YANDEX_CDN_GUIDE_STEPS,
  yandexGuideImageUrl,
} from "./yandexCdnGuideAssets";

export type YandexCdnVisualGuideProps = {
  mode: "cdn-bypass" | "reverse-tunnel";
};

export function YandexCdnVisualGuide({ mode }: YandexCdnVisualGuideProps) {
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);

  return (
    <div data-testid="yandex-cdn-visual-guide" style={rootStyle}>
      <h4 style={guideHeadingStyle}>Yandex Cloud CDN console walkthrough</h4>
      <p style={introStyle}>
        Yandex Cloud CDN has no built-in Let&apos;s Encrypt toggle inside the CDN wizard — complete these
        console steps in order, then paste values from <strong>Copy these values</strong> where noted.
      </p>
      <ol style={listStyle}>
        {YANDEX_CDN_GUIDE_STEPS.map((step, index) => (
          <li
            key={step.id}
            data-testid={`yandex-guide-step-${index + 1}`}
            style={stepItemStyle}
          >
            <div style={stepHeaderStyle}>
              <span style={stepNumberStyle}>{index + 1}</span>
              <div>
                <strong style={stepTitleStyle}>{stepBodyForStep(step.id, mode).title}</strong>
                <div style={stepBodyStyle}>{stepBodyForStep(step.id, mode).body}</div>
              </div>
            </div>
            <button
              type="button"
              data-testid={`yandex-guide-screenshot-${index + 1}`}
              aria-label={`Enlarge screenshot for step ${index + 1}: ${step.title}`}
              style={thumbButtonStyle}
              onMouseEnter={(e) => {
                e.currentTarget.style.borderColor = "#93c5fd";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.borderColor = "#e5e7eb";
              }}
              onClick={() => setLightboxIndex(index)}
            >
              <img
                src={yandexGuideImageUrl(step.screenshot.filename)}
                alt={step.screenshot.alt}
                style={thumbImageStyle}
                loading="lazy"
              />
              <span style={zoomBadgeStyle}>Click to enlarge</span>
            </button>
          </li>
        ))}
      </ol>
      {lightboxIndex !== null ? (
        <GuideScreenshotLightbox
          steps={YANDEX_CDN_GUIDE_STEPS}
          stepIndex={lightboxIndex}
          onStepIndexChange={setLightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      ) : null}
    </div>
  );
}

type StepContent = { title: string; body: ReactNode };

function stepBodyForStep(stepId: string, mode: YandexCdnVisualGuideProps["mode"]): StepContent {
  switch (stepId) {
    case "cert-manager":
      return {
        title: "Issue a Let's Encrypt certificate first",
        body: (
          <>
            Open the{" "}
            <a href="https://console.yandex.cloud/" target="_blank" rel="noreferrer">
              Yandex Cloud Console
            </a>{" "}
            → Certificate Manager (see{" "}
            <a
              href="https://yandex.cloud/en/docs/certificate-manager/"
              target="_blank"
              rel="noreferrer"
            >
              Certificate Manager docs
            </a>
            ). Create a <strong>managed Let&apos;s Encrypt</strong> certificate for your CDN delivery
            domain, complete <strong>DNS validation</strong>, and wait until status is{" "}
            <strong>Issued</strong> before continuing to the CDN resource wizard.
          </>
        ),
      };
    case "origin-group":
      return {
        title: "Create an origin group",
        body: (
          <>
            Cloud CDN → <strong>Origin groups</strong> → Create. Set Origin type to{" "}
            <strong>Server</strong> (not &quot;Custom source&quot;) and Priority to <strong>Active</strong>.
            {mode === "cdn-bypass" ? (
              <>
                {" "}
                Origin domain name = your <strong>exit server&apos;s public IP</strong> (see{" "}
                <strong>Origin host</strong> in the copy checklist).
              </>
            ) : (
              <div style={calloutStyle}>
                <strong>Reverse tunnel:</strong> Origin domain name must be your{" "}
                <strong>vpn-manager portal server IP</strong> — not the exit server. Use a dedicated
                management subdomain (for example <code>mgmt-cdn.example.com</code>) as the delivery
                hostname in later steps.
              </div>
            )}
          </>
        ),
      };
    case "resource-main":
      return {
        title: "Create CDN resource — main settings",
        body: (
          <>
            Content query = <strong>From origin group</strong>, Origin request protocol ={" "}
            <strong>HTTPS</strong>, Host header = <strong>Primary domain name</strong>, Domain name =
            your CDN delivery subdomain (same name you certified in step 1).
          </>
        ),
      };
    case "resource-tls":
      return {
        title: "TLS and security",
        body: (
          <>
            Certificate type = <strong>Use from Certificate Manager</strong> (select your Issued cert),
            TLS security profile = <strong>Compatible (TLSv1.2+)</strong>, Redirect clients ={" "}
            <strong>Don&apos;t use</strong>, then click <strong>Continue</strong>.
          </>
        ),
      };
    case "caching":
      return {
        title: "Disable caching and GZip",
        body: (
          <>
            <strong>CDN caching</strong> OFF, <strong>Browser caching</strong> OFF, Query parameter
            caching = <strong>Do not cache</strong>, leave <strong>GZip</strong> unticked. Compressing
            encrypted VPN or tunnel traffic at the edge adds latency without benefit.
          </>
        ),
      };
    case "headers":
      return {
        title: "HTTP headers and allowed methods",
        body: (
          <>
            Under <strong>Origin request headers</strong>, add <code>X-Edge-Token</code> with your edge
            token
            {mode === "cdn-bypass" ? (
              <> (required — copy from the checklist below)</>
            ) : (
              <> (optional if portal nginx does not enforce it yet; required when lockdown is enabled)</>
            )}
            . Set <strong>Allowed methods</strong> to <code>GET, HEAD, OPTIONS</code>. There is{" "}
            <strong>no WebSockets toggle</strong> in Yandex Cloud CDN — HTTP upgrade / WebSocket passthrough
            works without a separate switch.
          </>
        ),
      };
    case "dns-cname":
      return {
        title: "Add DNS CNAME record",
        body: (
          <>
            Open the created resource → <strong>Overview</strong> → <strong>DNS settings</strong>, copy the{" "}
            <code>*.topology.gslb.yccdn.ru</code> CNAME target, and create a{" "}
            <strong>DNS-only</strong> (grey cloud / unproxied) CNAME at your DNS provider pointing your
            delivery hostname at that target. Paste the delivery hostname into the form above when done.
          </>
        ),
      };
    default:
      return { title: stepId, body: null };
  }
}

const rootStyle: CSSProperties = {
  marginTop: 8,
};

const guideHeadingStyle: CSSProperties = {
  margin: "0 0 8px",
  fontSize: "14px",
  fontWeight: 700,
  color: "#111827",
};

const introStyle: CSSProperties = {
  margin: "0 0 12px",
  fontSize: "13px",
  lineHeight: 1.5,
  color: "#4b5563",
};

const listStyle: CSSProperties = {
  margin: 0,
  paddingLeft: 0,
  listStyle: "none",
  display: "grid",
  gap: 16,
};

const stepItemStyle: CSSProperties = {
  display: "grid",
  gap: 10,
  paddingBottom: 12,
  borderBottom: "1px solid #e5e7eb",
};

const stepHeaderStyle: CSSProperties = {
  display: "flex",
  gap: 10,
  alignItems: "flex-start",
};

const stepNumberStyle: CSSProperties = {
  flexShrink: 0,
  width: 26,
  height: 26,
  borderRadius: 999,
  background: "#1d4ed8",
  color: "#fff",
  fontSize: "12px",
  fontWeight: 700,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
};

const stepTitleStyle: CSSProperties = {
  display: "block",
  marginBottom: 4,
  color: "#111827",
};

const stepBodyStyle: CSSProperties = {
  fontSize: "13px",
  lineHeight: 1.55,
  color: "#374151",
};

const calloutStyle: CSSProperties = {
  marginTop: 8,
  padding: "10px 12px",
  borderRadius: 8,
  border: "1px solid #fcd34d",
  background: "#fffbeb",
  fontSize: "12px",
  lineHeight: 1.5,
  color: "#78350f",
};

const thumbButtonStyle: CSSProperties = {
  display: "block",
  position: "relative",
  padding: 0,
  border: "2px solid #e5e7eb",
  borderRadius: 10,
  background: "#fff",
  cursor: "pointer",
  overflow: "hidden",
  maxWidth: 420,
  transition: "border-color 0.15s ease",
};

const thumbImageStyle: CSSProperties = {
  display: "block",
  width: "100%",
  height: "auto",
  verticalAlign: "middle",
};

const zoomBadgeStyle: CSSProperties = {
  position: "absolute",
  right: 8,
  bottom: 8,
  fontSize: "11px",
  fontWeight: 600,
  padding: "4px 8px",
  borderRadius: 6,
  background: "rgba(15, 23, 42, 0.75)",
  color: "#f8fafc",
};