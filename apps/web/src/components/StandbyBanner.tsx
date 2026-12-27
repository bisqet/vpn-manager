import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type CSSProperties } from "react";
import {
  fetchPanelTransferStatus,
  panelTransferStatusQueryKey,
  pollPanelTransferJobUntilDone,
  postPanelTransferPromote,
  type PanelTransferJob,
} from "../api/panelTransfer";

type PromoteResult = {
  repoint?: {
    perTunnel?: Array<{ ok: boolean; detail: string; label?: string }>;
  };
  stampResults?: Array<{ ok: boolean; detail: string; name?: string }>;
};

export default function StandbyBanner() {
  const queryClient = useQueryClient();
  const [confirmPromote, setConfirmPromote] = useState(false);
  const [promoteJob, setPromoteJob] = useState<PanelTransferJob | null>(null);
  const [promoteError, setPromoteError] = useState<string | null>(null);
  const [promoteWarnings, setPromoteWarnings] = useState<string | null>(null);
  const [promoteSuccess, setPromoteSuccess] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const statusQuery = useQuery({
    queryKey: panelTransferStatusQueryKey,
    queryFn: fetchPanelTransferStatus,
    refetchInterval: promoteJob?.status === "running" ? 2_000 : 60_000,
  });

  const promoteMutation = useMutation({
    mutationFn: async () => {
      setPromoteError(null);
      setPromoteWarnings(null);
      setPromoteSuccess(false);
      const started = await postPanelTransferPromote();
      const job = await pollPanelTransferJobUntilDone(started.jobId);
      setPromoteJob(job);
      return job;
    },
    onSuccess: (job) => {
      setConfirmPromote(false);
      void queryClient.invalidateQueries({ queryKey: panelTransferStatusQueryKey });
      if (job.status === "fail") {
        setPromoteError(job.errorDetail ?? "Promotion failed");
        return;
      }
      setPromoteSuccess(true);
      const result = job.result as PromoteResult | undefined;
      const lines: string[] = [];
      const badTunnels = (result?.repoint?.perTunnel ?? []).filter((t) => !t.ok);
      for (const t of badTunnels) {
        lines.push(t.detail);
      }
      const badStamps = (result?.stampResults ?? []).filter((s) => !s.ok);
      for (const s of badStamps) {
        lines.push(s.detail || `stamp failed: ${s.name ?? "node"}`);
      }
      if (lines.length) setPromoteWarnings(lines.join(" "));
    },
    onError: (e: Error) => {
      setPromoteError(e.message);
    },
  });

  const status = statusQuery.data;
  const promoting = promoteJob?.status === "running" || promoteMutation.isPending;
  if (!status || dismissed) return null;
  const showBanner =
    status.role === "standby" ||
    promoting ||
    promoteError != null ||
    promoteWarnings != null ||
    promoteSuccess;
  if (!showBanner) return null;

  const headline = promoting
    ? "Promoting to primary…"
    : promoteSuccess
      ? "Panel promoted to primary"
      : `Read-only standby panel (epoch ${status.epoch})`;

  return (
    <div style={bannerStyle} role="status">
      <strong>{headline}</strong>
      {!promoteSuccess && status.lastFencedReason ? (
        <span style={reasonStyle}>{status.lastFencedReason}</span>
      ) : null}
      <div style={actionsStyle}>
        {!promoteSuccess && status.standbySourceUrl ? (
          <a href={status.standbySourceUrl} style={linkStyle} target="_blank" rel="noreferrer">
            Open active panel
          </a>
        ) : null}
        {!promoting && !promoteSuccess && !confirmPromote ? (
          <button type="button" style={buttonStyle} onClick={() => setConfirmPromote(true)}>
            Promote to Primary
          </button>
        ) : !promoting && !promoteSuccess && confirmPromote ? (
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
        ) : null}
        {(promoteSuccess || promoteError || promoteWarnings) && !promoting ? (
          <button type="button" style={cancelStyle} onClick={() => setDismissed(true)}>
            Dismiss
          </button>
        ) : null}
      </div>
      {promoteError ? <span style={errorStyle}>{promoteError}</span> : null}
      {promoteWarnings ? <span style={reasonStyle}>{promoteWarnings}</span> : null}
      {promoteMutation.isError && !promoteError ? (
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