import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  fetchPanelTransferJob,
  fetchPanelTransferStatus,
  panelTransferStatusQueryKey,
  postDismissLastPromote,
  postPanelTransferPromote,
  type PanelTransferJob,
  type PanelTransferStatus,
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
  error?: string;
};

const PROMOTE_POLL_MS = 1500;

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
  return undefined;
}

function promoteResultFromLast(status: PanelTransferStatus["lastPromote"]): PromoteResult | undefined {
  if (!status?.result || typeof status.result !== "object") return undefined;
  return status.result as PromoteResult;
}

function lastPromoteFailed(status: PanelTransferStatus["lastPromote"]): boolean {
  return status?.status === "fail";
}

export default function StandbyBanner() {
  const queryClient = useQueryClient();
  const [confirmPromote, setConfirmPromote] = useState(false);
  const [promoteJob, setPromoteJob] = useState<PanelTransferJob | null>(null);
  const [trackedPromoteJobId, setTrackedPromoteJobId] = useState<string | null>(null);
  const [promoteError, setPromoteError] = useState<string | null>(null);
  const [promoteWarnings, setPromoteWarnings] = useState<string[]>([]);
  const [promoteSuccess, setPromoteSuccess] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);

  const applyTerminalPromoteJob = useCallback((job: PanelTransferJob) => {
    if (job.status === "fail") {
      setPromoteSuccess(false);
      setPromoteError(job.errorDetail ?? "Promotion failed");
      setPromoteWarnings([]);
      return;
    }
    setPromoteError(null);
    setPromoteSuccess(true);
    const lines = collectPromoteWarningLines(job.result as PromoteResult | undefined);
    setPromoteWarnings(lines);
  }, []);

  const statusQuery = useQuery({
    queryKey: panelTransferStatusQueryKey,
    queryFn: fetchPanelTransferStatus,
    refetchInterval: (query) => {
      const pollingPromote =
        trackedPromoteJobId != null || query.state.data?.activeJob?.kind === "promote";
      if (pollingPromote) return 5_000;
      return 60_000;
    },
  });

  const status = statusQuery.data;
  const activePromoteJobId =
    status?.activeJob?.kind === "promote" ? status.activeJob.id : null;
  const pollJobId = trackedPromoteJobId ?? activePromoteJobId;

  useEffect(() => {
    if (activePromoteJobId && trackedPromoteJobId == null) {
      setTrackedPromoteJobId(activePromoteJobId);
    }
  }, [activePromoteJobId, trackedPromoteJobId]);

  const isPromoteInFlight =
    pollJobId != null && (promoteJob == null || promoteJob.status === "running");

  const lastPromote = status?.lastPromote ?? null;
  const showPersistedLastPromote =
    lastPromote != null && pollJobId !== lastPromote.jobId && !isPromoteInFlight;

  useEffect(() => {
    if (!pollJobId) return undefined;

    let cancelled = false;
    let inFlight = false;

    const pollOnce = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const job = await fetchPanelTransferJob(pollJobId);
        if (cancelled) return;
        setPromoteJob(job);
        if (job.status !== "running") {
          setTrackedPromoteJobId(null);
          applyTerminalPromoteJob(job);
          void queryClient.invalidateQueries({ queryKey: panelTransferStatusQueryKey });
        }
      } catch {
        /* tolerate transient fetch errors */
      } finally {
        inFlight = false;
      }
    };

    void pollOnce();
    const intervalId = setInterval(() => void pollOnce(), PROMOTE_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(intervalId);
    };
  }, [pollJobId, applyTerminalPromoteJob, queryClient]);

  const promoteMutation = useMutation({
    mutationFn: async () => {
      setPromoteError(null);
      setPromoteWarnings([]);
      setPromoteSuccess(false);
      const started = await postPanelTransferPromote();
      setTrackedPromoteJobId(started.jobId);
      setPromoteJob({
        id: started.jobId,
        kind: "promote",
        status: "running",
        steps: [],
        startedAt: new Date().toISOString(),
      });
      return started;
    },
    onSuccess: () => {
      setConfirmPromote(false);
    },
    onError: (e: Error) => {
      setPromoteError(e.message);
    },
  });

  const dismissMutation = useMutation({
    mutationFn: async (jobId: string) => postDismissLastPromote(jobId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: panelTransferStatusQueryKey });
    },
  });

  useEffect(() => {
    const running = promoteJob?.status === "running" || pollJobId != null;
    if (!running) return undefined;
    const startMs = promoteJob?.startedAt ? Date.parse(promoteJob.startedAt) : Date.now();
    const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - startMs) / 1000)));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [promoteJob?.status, promoteJob?.startedAt, pollJobId]);

  useEffect(() => {
    if (!showPersistedLastPromote || !lastPromote) return;
    setPromoteJob({
      id: lastPromote.jobId,
      kind: "promote",
      status: lastPromoteFailed(lastPromote) ? "fail" : "ok",
      steps: lastPromote.steps ?? [],
      result: lastPromote.result,
      startedAt: lastPromote.at,
      finishedAt: lastPromote.at,
    });
    const result = promoteResultFromLast(lastPromote);
    if (lastPromoteFailed(lastPromote)) {
      setPromoteError(result?.error ?? "Promotion failed");
      setPromoteSuccess(false);
    } else {
      setPromoteSuccess(true);
      setPromoteError(null);
      setPromoteWarnings(collectPromoteWarningLines(result));
    }
  }, [showPersistedLastPromote, lastPromote?.jobId]);

  const clearPromoteFeedback = () => {
    const jobId = promoteJob?.id ?? lastPromote?.jobId ?? null;
    if (jobId) {
      dismissMutation.mutate(jobId);
    }
    setPromoteJob(null);
    setTrackedPromoteJobId(null);
    setPromoteError(null);
    setPromoteWarnings([]);
    setPromoteSuccess(false);
    setConfirmPromote(false);
    setElapsedSec(0);
  };

  const promoteFeedbackVisible =
    promoteSuccess || promoteError != null || promoteWarnings.length > 0;

  const displaySteps = promoteJob?.steps ?? [];
  const runningStep = useMemo(
    () => (isPromoteInFlight ? currentRunningStep(displaySteps) : undefined),
    [displaySteps, isPromoteInFlight],
  );

  if (!status) return null;
  const showBanner =
    status.role === "standby" || isPromoteInFlight || promoteFeedbackVisible || showPersistedLastPromote;
  if (!showBanner) return null;

  const canOfferPromote = status.role === "standby" && !isPromoteInFlight && !promoteSuccess;

  const headline = isPromoteInFlight
    ? "Promoting to primary…"
    : promoteSuccess
      ? "Panel promoted to primary"
      : promoteError
        ? "Promotion failed"
        : `Read-only standby panel (epoch ${status.epoch})`;

  return (
    <div className="vm-standby-banner" role="status">
      <strong>{headline}</strong>
      {isPromoteInFlight ? (
        <span className="vm-standby-banner-muted">
          Elapsed {elapsedSec}s
          {runningStep ? ` — ${runningStep.step.replace(/_/g, " ")}` : ""}
        </span>
      ) : null}
      {!promoteSuccess && status.lastFencedReason && !isPromoteInFlight ? (
        <span className="vm-standby-banner-muted">{status.lastFencedReason}</span>
      ) : null}
      <div className="vm-standby-banner-actions">
        {!promoteSuccess && status.standbySourceUrl ? (
          <a href={status.standbySourceUrl} className="vm-standby-banner-link" target="_blank" rel="noreferrer">
            Open active panel
          </a>
        ) : null}
        {canOfferPromote && !confirmPromote ? (
          <button type="button" className="vm-standby-banner-btn" onClick={() => setConfirmPromote(true)}>
            Promote to Primary
          </button>
        ) : canOfferPromote && confirmPromote ? (
          <span className="vm-standby-banner-confirm">
            <span>Take over as primary panel?</span>
            <button
              type="button"
              className="vm-standby-banner-btn"
              disabled={promoteMutation.isPending}
              onClick={() => promoteMutation.mutate()}
            >
              Confirm promote
            </button>
            <button type="button" className="vm-standby-banner-btn-secondary" onClick={() => setConfirmPromote(false)}>
              Cancel
            </button>
          </span>
        ) : null}
        {promoteFeedbackVisible && !isPromoteInFlight ? (
          <button
            type="button"
            className="vm-standby-banner-btn-secondary"
            disabled={dismissMutation.isPending}
            onClick={clearPromoteFeedback}
          >
            Dismiss
          </button>
        ) : null}
      </div>
      {displaySteps.length > 0 ? (
        <ol className="vm-standby-banner-steps">
          {displaySteps.map((step, idx) => (
            <li
              key={`${step.at ?? "na"}-${step.step}-${idx}-${step.status}`}
              className="vm-standby-banner-step"
            >
              <span className="vm-standby-banner-step-meta">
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
      {promoteError ? <span className="vm-standby-banner-error">{promoteError}</span> : null}
      {promoteWarnings.length > 0 ? (
        <ul className="vm-standby-banner-warnings">
          {promoteWarnings.map((w, i) => (
            <li key={`${i}-${w}`}>{w}</li>
          ))}
        </ul>
      ) : null}
      {promoteMutation.isError && !promoteError ? (
        <span className="vm-standby-banner-error">Promotion failed. Try again or check SSH settings.</span>
      ) : null}
    </div>
  );
}