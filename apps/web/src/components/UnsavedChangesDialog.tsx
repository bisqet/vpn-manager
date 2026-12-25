import type { CSSProperties } from "react";

export type UnsavedChangesDialogProps = {
  open: boolean;
  title: string;
  message: string;
  saveLabel?: string;
  saving?: boolean;
  saveError?: string | null;
  onSave: () => void;
  onDiscard: () => void;
  onCancel: () => void;
};

export function UnsavedChangesDialog({
  open,
  title,
  message,
  saveLabel = "Save",
  saving = false,
  saveError = null,
  onSave,
  onDiscard,
  onCancel,
}: UnsavedChangesDialogProps) {
  if (!open) return null;

  return (
    <div className="vm-modal-backdrop" style={backdropStyle} role="presentation" onClick={onCancel}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="unsaved-changes-title"
        className="vm-modal-dialog"
        style={dialogStyle}
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id="unsaved-changes-title" style={titleStyle}>
          {title}
        </h3>
        <p style={messageStyle}>{message}</p>
        {saveError ? <div style={errorStyle}>{saveError}</div> : null}
        <div style={actionsStyle}>
          <button type="button" disabled={saving} onClick={onCancel} style={secondaryButtonStyle}>
            Cancel
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={onDiscard}
            style={secondaryButtonStyle}
          >
            Discard
          </button>
          <button type="button" disabled={saving} onClick={onSave} style={primaryButtonStyle}>
            {saving ? "Saving…" : saveLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

const backdropStyle: CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: 50,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: "16px",
  background: "rgba(15, 23, 42, 0.45)",
};

const dialogStyle: CSSProperties = {
  width: "min(440px, 100%)",
  padding: "20px",
  borderRadius: "12px",
  background: "#ffffff",
  border: "1px solid #d1d5db",
  boxShadow: "0 20px 40px rgba(0,0,0,0.12)",
};

const titleStyle: CSSProperties = {
  margin: 0,
  fontSize: "17px",
  fontWeight: 700,
  color: "#111827",
};

const messageStyle: CSSProperties = {
  margin: "10px 0 0",
  fontSize: "14px",
  lineHeight: 1.5,
  color: "#4b5563",
};

const errorStyle: CSSProperties = {
  marginTop: "12px",
  padding: "8px 10px",
  borderRadius: "8px",
  background: "#fef2f2",
  border: "1px solid #fecaca",
  color: "#991b1b",
  fontSize: "13px",
};

const actionsStyle: CSSProperties = {
  display: "flex",
  justifyContent: "flex-end",
  gap: "8px",
  flexWrap: "wrap",
  marginTop: "18px",
};

const primaryButtonStyle: CSSProperties = {
  padding: "8px 14px",
  borderRadius: "8px",
  border: "1px solid #111827",
  background: "#111827",
  color: "#ffffff",
  fontWeight: 600,
  fontSize: "13px",
  cursor: "pointer",
};

const secondaryButtonStyle: CSSProperties = {
  padding: "8px 14px",
  borderRadius: "8px",
  border: "1px solid #d1d5db",
  background: "#ffffff",
  color: "#111827",
  fontWeight: 500,
  fontSize: "13px",
  cursor: "pointer",
};