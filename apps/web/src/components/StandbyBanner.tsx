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
    ok?: boolean;
    detail?: string;
    warnings?: string[];
    perTunnel?: Array<{ ok: boolean; detail: string; label?: string }>;
  };
  stampResults?: Array<{ ok: boolean; detail: string; name?: string }>;
};

function collectPromoteWarningLines(result: PromoteResult | undefined): string[] {
  const lines: string[] = [];
  const repoint = result?.repoint;
  if (repoint?.warnings?.length) {
    lines.push(...repoint.warnings);
  }
  if (repoint?.ok === false && repoint.detail?.trim()) {
    lines.push(repoint.detail.trim());
  }
  const warningText = (repoint?.warnings ?? []).join(" ");
  for (const t of (repoint?.perTunnel ?? []).filter((x) => !x.ok)) {
    const label = t.label?.trim() || "node";
    const line = `${label}: ${t.detail}`;
    if (warningText.includes(t.detail) || (repoint?.warnings ?? []).some((w) => w.includes(line))) {
      continue;
    }
    lines.push(line);
  }
  for (const s of (result?.stampResults ?? []).filter((x) => !x.ok)) {
    const label = s.name?.trim() || "node";
    lines.push(`${label}: ${s.detail || "stamp failed"}`);
  }
  return lines;
}

export default function StandbyBanner() {
  const queryClient = useQueryClient();
  const [confirmPromote, setConfirmPromote] = useState(false);
  const [promoteJob, setPromoteJob] = useState<PanelTransferJob | null>(null);
  const [promoteError, setPromoteError] = useState<string | null>(null);
  const [promoteWarnings, setPromoteWarnings] = useState<string | null>(null);
  const [promoteSuccess, setPromoteSuccess] = useState(false);
  const statusQuery = useQuery({
    queryKey: panelTransferStatusQueryKey,
    queryFn: fetchPanelTransferStatus,
    refetchInterval: promoteJob?.status === "running" ? 2_000 : 60_000,
  });

  const clearPromoteFeedback = () => {
    setPromoteJob(null);
    setPromoteError(null);
    setPromoteWarnings(null);
    setPromoteSuccess(false);
    setConfirmPromote(false);
  };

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
      const lines = collectPromoteWarningLines(job.result as PromoteResult | undefined);
      if (lines.length) setPromoteWarnings(lines.join(" "));
    },
    onError: (e: Error) => {
      setPromoteError(e.message);
    },
  });

  const status = statusQuery.data;
  const promoting = promoteJob?.status === "running" || promoteMutation.isPending;
  const promoteFeedbackVisible =
    promoteSuccess || promoteError != null || promoteWarnings != null;
  if (!status) return null;
  const showBanner =
    status.role === "standby" || promoting || promoteFeedbackVisible;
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
        {promoteFeedbackVisible && !promoting ? (
          <button type="button" style={cancelStyle} onClick={clearPromoteFeedback}>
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