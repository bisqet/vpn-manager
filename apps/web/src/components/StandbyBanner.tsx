import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type CSSProperties } from "react";
import {
  fetchPanelTransferStatus,
  panelTransferStatusQueryKey,
  postPanelTransferPromote,
} from "../api/panelTransfer";

export default function StandbyBanner() {
  const queryClient = useQueryClient();
  const [confirmPromote, setConfirmPromote] = useState(false);
  const statusQuery = useQuery({
    queryKey: panelTransferStatusQueryKey,
    queryFn: fetchPanelTransferStatus,
    refetchInterval: 60_000,
  });

  const promoteMutation = useMutation({
    mutationFn: () => postPanelTransferPromote(),
    onSuccess: () => {
      setConfirmPromote(false);
      void queryClient.invalidateQueries({ queryKey: panelTransferStatusQueryKey });
    },
  });

  const status = statusQuery.data;
  if (!status || status.role !== "standby") {
    return null;
  }

  return (
    <div style={bannerStyle} role="status">
      <strong>Read-only standby panel (epoch {status.epoch})</strong>
      {status.lastFencedReason ? (
        <span style={reasonStyle}>{status.lastFencedReason}</span>
      ) : null}
      <div style={actionsStyle}>
        {status.standbySourceUrl ? (
          <a href={status.standbySourceUrl} style={linkStyle} target="_blank" rel="noreferrer">
            Open active panel
          </a>
        ) : null}
        {!confirmPromote ? (
          <button type="button" style={buttonStyle} onClick={() => setConfirmPromote(true)}>
            Promote to Primary
          </button>
        ) : (
          <span style={confirmRowStyle}>
            <span>Take over as primary panel?</span>
            <button
              type="button"
              style={buttonStyle}
              disabled={promoteMutation.isPending}
              onClick={() => promoteMutation.mutate()}
            >
              Confirm promote
            </button>
            <button type="button" style={cancelStyle} onClick={() => setConfirmPromote(false)}>
              Cancel
            </button>
          </span>
        )}
      </div>
      {promoteMutation.isError ? (
        <span style={errorStyle}>Promotion failed. Try again or check SSH settings.</span>
      ) : null}
    </div>
  );
}

const bannerStyle: CSSProperties = {
  background: "#fef3c7",
  borderBottom: "1px solid #f59e0b",
  color: "#92400e",
  padding: "10px 16px",
  display: "flex",
  flexDirection: "column",
  gap: "8px",
  fontSize: "0.9rem",
};

const reasonStyle: CSSProperties = { opacity: 0.9 };

const actionsStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "12px",
  alignItems: "center",
};

const linkStyle: CSSProperties = {
  color: "#b45309",
  fontWeight: 600,
};

const buttonStyle: CSSProperties = {
  padding: "6px 12px",
  borderRadius: "8px",
  border: "none",
  background: "#b45309",
  color: "#fff",
  fontWeight: 600,
  cursor: "pointer",
};

const cancelStyle: CSSProperties = {
  padding: "6px 12px",
  borderRadius: "8px",
  border: "1px solid #d97706",
  background: "transparent",
  color: "#92400e",
  cursor: "pointer",
};

const confirmRowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "8px",
  alignItems: "center",
};

const errorStyle: CSSProperties = { color: "#b91c1c" };