import { useEffect, useCallback, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import {
  yandexGuideImageUrl,
  type YandexGuideStep,
} from "./yandexCdnGuideAssets";

export type GuideScreenshotLightboxProps = {
  steps: YandexGuideStep[];
  stepIndex: number;
  onStepIndexChange: (index: number) => void;
  onClose: () => void;
};

export function GuideScreenshotLightbox({
  steps,
  stepIndex,
  onStepIndexChange,
  onClose,
}: GuideScreenshotLightboxProps) {
  const step = steps[stepIndex];
  const hasPrev = stepIndex > 0;
  const hasNext = stepIndex < steps.length - 1;

  const goPrev = useCallback(() => {
    if (hasPrev) onStepIndexChange(stepIndex - 1);
  }, [hasPrev, onStepIndexChange, stepIndex]);

  const goNext = useCallback(() => {
    if (hasNext) onStepIndexChange(stepIndex + 1);
  }, [hasNext, onStepIndexChange, stepIndex]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        e.stopPropagation();
        goPrev();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        e.stopPropagation();
        goNext();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [onClose, goPrev, goNext]);

  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, []);

  if (!step) return null;

  const content = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Step ${stepIndex + 1}: ${step.title}`}
      data-testid="guide-screenshot-lightbox"
      style={backdropStyle}
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
    >
      <div style={panelStyle} onClick={(e) => e.stopPropagation()}>
        <div style={topBarStyle}>
          <span style={stepBadgeStyle}>Step {stepIndex + 1} of {steps.length}</span>
          <button
            type="button"
            aria-label="Close enlarged screenshot"
            data-testid="guide-lightbox-close"
            style={closeBtnStyle}
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
          >
            ×
          </button>
        </div>
        <img
          src={yandexGuideImageUrl(step.screenshot.filename)}
          alt={step.screenshot.alt}
          style={imageStyle}
        />
        <h4 style={titleStyle}>{step.title}</h4>
        <p style={captionStyle}>{step.caption}</p>
        <div style={navRowStyle}>
          <button
            type="button"
            data-testid="guide-lightbox-prev"
            style={hasPrev ? navBtnStyle : navBtnDisabledStyle}
            disabled={!hasPrev}
            onClick={goPrev}
          >
            ← Previous
          </button>
          <button
            type="button"
            data-testid="guide-lightbox-next"
            style={hasNext ? navBtnStyle : navBtnDisabledStyle}
            disabled={!hasNext}
            onClick={goNext}
          >
            Next →
          </button>
        </div>
      </div>
    </div>
  );

  return createPortal(content, document.body);
}

const backdropStyle: CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: 100,
  background: "rgba(15, 23, 42, 0.88)",
  display: "flex",
  alignItems: "flex-start",
  justifyContent: "center",
  padding: "16px",
  overflowY: "auto",
};

const panelStyle: CSSProperties = {
  maxWidth: "min(1200px, 100%)",
  width: "100%",
  maxHeight: "none",
  margin: "auto",
  display: "grid",
  gap: "12px",
  justifyItems: "center",
};

const topBarStyle: CSSProperties = {
  width: "100%",
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
};

const stepBadgeStyle: CSSProperties = {
  fontSize: "12px",
  fontWeight: 700,
  letterSpacing: "0.06em",
  textTransform: "uppercase",
  color: "#e2e8f0",
};

const closeBtnStyle: CSSProperties = {
  border: "none",
  background: "rgba(255,255,255,0.12)",
  color: "#f8fafc",
  fontSize: "28px",
  lineHeight: 1,
  width: 40,
  height: 40,
  borderRadius: 10,
  cursor: "pointer",
};

const imageStyle: CSSProperties = {
  maxWidth: "min(95vw, 1200px)",
  maxHeight: "min(70vh, calc(100vh - 220px))",
  objectFit: "contain",
  borderRadius: 12,
  boxShadow: "0 24px 60px rgba(0,0,0,0.45)",
};

const titleStyle: CSSProperties = {
  margin: 0,
  fontSize: "18px",
  color: "#f8fafc",
  textAlign: "center",
  maxWidth: 720,
};

const captionStyle: CSSProperties = {
  margin: 0,
  fontSize: "14px",
  lineHeight: 1.5,
  color: "#cbd5e1",
  textAlign: "center",
  maxWidth: 720,
};

const navRowStyle: CSSProperties = {
  display: "flex",
  gap: 12,
  flexWrap: "wrap",
  justifyContent: "center",
};

const navBtnStyle: CSSProperties = {
  padding: "8px 16px",
  borderRadius: 8,
  border: "1px solid #64748b",
  background: "#1e293b",
  color: "#f1f5f9",
  fontWeight: 600,
  cursor: "pointer",
  fontSize: "13px",
};

const navBtnDisabledStyle: CSSProperties = {
  ...navBtnStyle,
  opacity: 0.4,
  cursor: "not-allowed",
};