import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import {
  fetchPanelTransferJob,
  fetchPanelTransferStatus,
  panelTransferStatusQueryKey,
  pollPanelTransferJobUntilDone,
  postPanelTransferPromote,
  type PanelTransferJob,
  type TransferStep,
} from "../api/panelTransfer";

type PromoteResult = {
  repoint?: {
    ok?: boolean;
    detail?: string;
    warnings?: string[];
    perTunnel?: Array<{ ok: boolean; detail: string; label?: string }>;
  };
  stampResults?: Array<{ ok: boolean; detail: string; name?: string }>;
  warnings?: string[];
  dnsReminders?: string[];
};

function formatStepTime(at?: string): string {
  if (!at) return "";
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString();
}

function collectPromoteWarningLines(result: PromoteResult | undefined): string[] {
  const lines: string[] = [];
  if (result?.warnings?.length) lines.push(...result.warnings);
  if (result?.dnsReminders?.length) lines.push(...result.dnsReminders);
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

function currentRunningStep(steps: TransferStep[]): TransferStep | undefined {
  for (let i = steps.length - 1; i >= 0; i--) {
  const s = steps[i]!;
  if (s.status === "running") return s;
  }
  return steps[steps.length - 1];
}

export default function StandbyBanner() {
  const queryClient = useQueryClient();
  const [confirmPromote, setConfirmPromote] = useState(false);
  const [promoteJob, setPromoteJob] = useState<PanelTransferJob | null>(null);
  const [promoteError, setPromoteError] = useState<string | null>(null);
  const [promoteWarnings, setPromoteWarnings] = useState<string[]>([]);
  const [promoteSuccess, setPromoteSuccess] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);

  const statusQuery = useQuery({
    queryKey: panelTransferStatusQueryKey,
    queryFn: fetchPanelTransferStatus,
    refetchInterval: (query) => {
      const job = promoteJob;
      if (job?.status === "running") return 2_000;
      const active = query.state.data?.activeJob;
      if (active) return 2_000;
      return 60_000;
    },
  });

  const clearPromoteFeedback = () => {
    setPromoteJob(null);
    setPromoteError(null);
    setPromoteWarnings([]);
    setPromoteSuccess(false);
    setConfirmPromote(false);
    setElapsedSec(0);
  };

  const promoteMutation = useMutation({
    mutationFn: async () => {
      setPromoteError(null);
      setPromoteWarnings([]);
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
      if (lines.length) setPromoteWarnings(lines);
    },
    onError: (e: Error) => {
      setPromoteError(e.message);
    },
  });

  const promoteMutationPending = promoteMutation.isPending;

  useEffect(() => {
    const active = statusQuery.data?.activeJob;
    if (!active || promoteJob?.status === "running") return;
    let cancelled = false;
    void (async () => {
      const job = await fetchPanelTransferJob(active.id);
      if (cancelled) return;
      setPromoteJob(job);
      if (job.status === "running") return;
      if (job.status === "fail") {
        setPromoteError(job.errorDetail ?? "Promotion failed");
        return;
      }
      setPromoteSuccess(true);
      const lines = collectPromoteWarningLines(job.result as PromoteResult | undefined);
      if (lines.length) setPromoteWarnings(lines);
    })();
    return () => {
      cancelled = true;
    };
  }, [statusQuery.data?.activeJob?.id, promoteJob?.status]);

  useEffect(() => {
    if (promoteJob?.status !== "running" && !promoteMutationPending) {
      return undefined;
    }
    const startMs = promoteJob?.startedAt ? Date.parse(promoteJob.startedAt) : Date.now();
    const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - startMs) / 1000)));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [promoteJob?.status, promoteJob?.startedAt, promoteMutationPending]);
  const status = statusQuery.data;
  const promoting =
    promoteJob?.status === "running" || promoteMutationPending || !!status?.activeJob;
  const promoteFeedbackVisible =
    promoteSuccess || promoteError != null || promoteWarnings.length > 0;

  const displaySteps = promoteJob?.steps ?? [];
  const runningStep = useMemo(
    () => (promoting ? currentRunningStep(displaySteps) : undefined),
    [displaySteps, promoting],
  );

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
    <div className="vm-standby-banner" style={bannerStyle} role="status">
      <strong>{headline}</strong>
      {promoting ? (
        <span style={reasonStyle}>
          Elapsed {elapsedSec}s
          {runningStep ? ` — ${runningStep.step.replace(/_/g, " ")}` : ""}
        </span>
      ) : null}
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
      {displaySteps.length > 0 ? (
        <ol style={stepListStyle}>
          {displaySteps.map((step, idx) => (
            <li key={`${step.step}-${step.at ?? idx}`} style={stepItemStyle}>
              <span style={stepMetaStyle}>
                {formatStepTime(step.at)} {step.node ? `· ${step.node.label}` : ""} · {step.status}
                {step.durationMs > 0 ? ` · ${step.durationMs}ms` : ""}
              </span>
              <span>
                {step.step.replace(/_/g, " ")}: {step.detail}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
      {promoteError ? <span style={errorStyle}>{promoteError}</span> : null}
      {promoteWarnings.length > 0 ? (
        <ul style={warningListStyle}>
          {promoteWarnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      ) : null}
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

const stepListStyle: CSSProperties = {
  margin: 0,
  paddingLeft: "1.25rem",
  maxHeight: "220px",
  overflowY: "auto",
  fontSize: "0.82rem",
  lineHeight: 1.45,
};

const stepItemStyle: CSSProperties = { marginBottom: "4px" };

const stepMetaStyle: CSSProperties = {
  display: "block",
  opacity: 0.75,
  fontSize: "0.78rem",
};

const warningListStyle: CSSProperties = {
  margin: 0,
  paddingLeft: "1.25rem",
  fontSize: "0.85rem",
};