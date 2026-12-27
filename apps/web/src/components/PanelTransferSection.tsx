import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type CSSProperties, type FormEvent } from "react";
import { apiFetch } from "../api/client";
import type { VpnProfile } from "../pages/VpnsPage";
import {
  deleteStandbyMirror,
  fetchPanelTransferStatus,
  panelTransferStatusQueryKey,
  pollPanelTransferJobUntilDone,
  postPanelTransferAcknowledgeRetire,
  postPanelTransferExecute,
  postPanelTransferPreflight,
  postStandbyMirrorConfigure,
  postStandbySyncNow,
  postSwitchPrimaryToStandby,
  type PanelTransferJob,
  type PanelTransferPreflight,
  type TransferStep,
} from "../api/panelTransfer";
import { ApiError } from "../api/client";
import {
  canExecutePanelTransfer,
  getStandbySetupDisabledReason,
  getTransferDisabledReason,
  panelTransferExecuteButtonLabel,
  panelTransferPreflightButtonLabel,
} from "./panelTransferUi";

const profilesQueryKey = ["profiles", "panel-transfer"] as const;

function fetchProfiles() {
  return apiFetch<VpnProfile[]>("/api/profiles");
}

function statusBadge(status: "ok" | "warn" | "fail") {
  const colors = { ok: "#059669", warn: "#d97706", fail: "#dc2626" };
  return (
    <span style={{ ...badgeStyle, background: colors[status] }}>{status}</span>
  );
}

export default function PanelTransferSection() {
  const queryClient = useQueryClient();
  const statusQuery = useQuery({
    queryKey: panelTransferStatusQueryKey,
    queryFn: fetchPanelTransferStatus,
  });
  const profilesQuery = useQuery({
    queryKey: profilesQueryKey,
    queryFn: fetchProfiles,
  });

  const [targetProfileId, setTargetProfileId] = useState<number | "">("");
  const [targetPanelHost, setTargetPanelHost] = useState("");
  const [targetPanelPort, setTargetPanelPort] = useState("2053");
  const [retireSource, setRetireSource] = useState(true);
  const [updateMgmtTunnels, setUpdateMgmtTunnels] = useState(true);
  const [preflight, setPreflight] = useState<PanelTransferPreflight | null>(null);
  const [conflictAck, setConflictAck] = useState(false);
  const [transferSteps, setTransferSteps] = useState<TransferStep[] | null>(null);
  const [transferWarnings, setTransferWarnings] = useState<string[] | null>(null);
  const [newPanelUrl, setNewPanelUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [standbyProfileId, setStandbyProfileId] = useState<number | "">("");
  const [standbyPanelHost, setStandbyPanelHost] = useState("");
  const [standbyPanelPort, setStandbyPanelPort] = useState("2053");
  const [standbyConflictAck, setStandbyConflictAck] = useState(false);
  const [standbyPreflight, setStandbyPreflight] = useState<PanelTransferPreflight | null>(null);
  const [standbyError, setStandbyError] = useState<string | null>(null);
  const [switchConfirm, setSwitchConfirm] = useState(false);

  const preflightMutation = useMutation({
    mutationFn: () =>
      postPanelTransferPreflight({
        targetProfileId: Number(targetProfileId),
        targetPanelHost: targetPanelHost.trim() || undefined,
        targetPanelPort: Number(targetPanelPort) || undefined,
      }),
    onSuccess: (data) => {
      setPreflight(data);
      setConflictAck(false);
      setError(null);
      setTransferSteps(null);
      setTransferWarnings(null);
      setNewPanelUrl(null);
    },
    onError: (e) => {
      setError(e instanceof ApiError ? e.message : "Preflight failed");
    },
  });

  const executeMutation = useMutation({
    mutationFn: async () => {
      const started = await postPanelTransferExecute({
        targetProfileId: Number(targetProfileId),
        targetPanelHost: targetPanelHost.trim() || undefined,
        targetPanelPort: Number(targetPanelPort) || undefined,
        conflictStrategy: preflight?.existingPanel.detected ? "backup_and_replace" : undefined,
        retireSource,
        updateMgmtTunnels,
      });
      return pollPanelTransferJobUntilDone(started.jobId);
    },
    onSuccess: (job: PanelTransferJob) => {
      setTransferSteps(job.steps);
      const result = job.result as {
        ok?: boolean;
        newPanelUrl?: string;
        detail?: string;
        preflight?: { warnings?: string[] };
      } | undefined;
      const warnList = result?.preflight?.warnings?.filter(Boolean) ?? [];
      setTransferWarnings(warnList.length > 0 ? warnList : null);
      if (job.status === "ok" && result?.newPanelUrl) {
        setNewPanelUrl(result.newPanelUrl);
        setError(null);
        if (job.pendingRetireSource && !job.retireAcknowledged) {
          void postPanelTransferAcknowledgeRetire(job.id).catch(() => undefined);
        }
      } else {
        setError(job.errorDetail ?? result?.detail ?? "Transfer failed");
      }
      void queryClient.invalidateQueries({ queryKey: panelTransferStatusQueryKey });
    },
    onError: (e) => {
      if (e instanceof ApiError && e.status === 409) {
        setError("Existing panel detected on target. Run preflight and confirm replacement.");
        const body = e.body as { preflight?: PanelTransferPreflight };
        if (body.preflight) setPreflight(body.preflight);
      } else {
        setError(e instanceof ApiError ? e.message : "Transfer failed");
      }
    },
  });

  const status = statusQuery.data;

  const standbyPreflightMutation = useMutation({
    mutationFn: () =>
      postPanelTransferPreflight({
        targetProfileId: Number(standbyProfileId),
        targetPanelHost: standbyPanelHost.trim() || undefined,
        targetPanelPort: Number(standbyPanelPort) || undefined,
      }),
    onSuccess: (data) => {
      setStandbyPreflight(data);
      setStandbyConflictAck(false);
      setStandbyError(null);
    },
    onError: (e) => {
      setStandbyError(e instanceof ApiError ? e.message : "Standby preflight failed");
    },
  });

  const configureStandbyMutation = useMutation({
    mutationFn: async () => {
      const started = await postStandbyMirrorConfigure({
        targetProfileId: Number(standbyProfileId),
        targetPanelHost: standbyPanelHost.trim() || undefined,
        targetPanelPort: Number(standbyPanelPort) || undefined,
        conflictStrategy: standbyPreflight?.existingPanel.detected ? "backup_and_replace" : undefined,
      });
      return pollPanelTransferJobUntilDone(started.jobId);
    },
    onSuccess: (job) => {
      if (job.status !== "ok") {
        setStandbyError(job.errorDetail ?? "Setup failed");
        return;
      }
      setStandbyError(null);
      void queryClient.invalidateQueries({ queryKey: panelTransferStatusQueryKey });
    },
    onError: (e) => {
      if (e instanceof ApiError && e.status === 409) {
        setStandbyError("Existing panel on standby target — run preflight and confirm replacement.");
      } else {
        setStandbyError(e instanceof ApiError ? e.message : "Setup failed");
      }
    },
  });

  const syncNowMutation = useMutation({
    mutationFn: async () => {
      const started = await postStandbySyncNow();
      if (started.jobId) {
        return pollPanelTransferJobUntilDone(started.jobId);
      }
      return started;
    },
    onSuccess: () => {
      setStandbyError(null);
      void queryClient.invalidateQueries({ queryKey: panelTransferStatusQueryKey });
    },
    onError: (e) => {
      setStandbyError(e instanceof ApiError ? e.message : "Sync failed");
    },
  });

  const switchPrimaryMutation = useMutation({
    mutationFn: async () => {
      const started = await postSwitchPrimaryToStandby();
      return pollPanelTransferJobUntilDone(started.jobId);
    },
    onSuccess: (job) => {
      const result = job.result as { ok?: boolean; newPanelUrl?: string } | undefined;
      if (job.status !== "ok" || !result?.newPanelUrl) {
        setStandbyError(job.errorDetail ?? "Switch failed");
        return;
      }
      setSwitchConfirm(false);
      setStandbyError(null);
      void queryClient.invalidateQueries({ queryKey: panelTransferStatusQueryKey });
      window.location.href = result.newPanelUrl;
    },
    onError: (e) => {
      setStandbyError(e instanceof ApiError ? e.message : "Switch failed");
    },
  });

  const unlinkMutation = useMutation({
    mutationFn: deleteStandbyMirror,
    onSuccess: () => {
      setStandbyPreflight(null);
      void queryClient.invalidateQueries({ queryKey: panelTransferStatusQueryKey });
    },
    onError: (e) => {
      setStandbyError(e instanceof ApiError ? e.message : "Unlink failed");
    },
  });

  const canConfigureStandby =
    status?.role === "primary" &&
    !status.standbyMirror &&
    standbyProfileId !== "" &&
    standbyPreflight?.ok &&
    (!standbyPreflight.existingPanel.detected || standbyConflictAck);

  const canTransfer = canExecutePanelTransfer({
    preflight,
    conflictAck,
    targetProfileId,
    isStandby: status?.role === "standby",
  });

  const transferDisabledReason = getTransferDisabledReason({
    preflight,
    conflictAck,
    targetProfileId,
    isStandby: status?.role === "standby",
  });

  const transferFormBusy = preflightMutation.isPending || executeMutation.isPending;
  const standbySetupBusy =
    standbyPreflightMutation.isPending || configureStandbyMutation.isPending;
  const standbyMirrorBusy =
    syncNowMutation.isPending || switchPrimaryMutation.isPending || unlinkMutation.isPending;

  const standbySetupDisabledReason = getStandbySetupDisabledReason({
    standbyProfileId,
    standbyPreflight,
    standbyConflictAck,
    hasMirror: Boolean(status?.standbyMirror),
    isPrimary: status?.role === "primary",
  });

  const canSetupStandby =
    canConfigureStandby && !standbySetupBusy && standbySetupDisabledReason === null;

  function onPreflightSubmit(e: FormEvent) {
    e.preventDefault();
    if (targetProfileId === "") return;
    setError(null);
    preflightMutation.mutate();
  }

  return (
    <section style={cardStyle} aria-labelledby="panel-transfer-heading">
      <div>
        <h2 id="panel-transfer-heading" style={titleStyle}>
          Panel transfer
        </h2>
        <p style={mutedStyle}>
          Move this VPN Manager control plane to another server profile with preflight checks and
          split-brain protection.
        </p>
        {status ? (
          <p style={roleStyle}>
            <span
              style={{
                ...roleBadgeStyle,
                background: status.role === "primary" ? "#ecfdf5" : "#fffbeb",
                color: status.role === "primary" ? "#065f46" : "#92400e",
              }}
            >
              {status.role === "primary" ? "Primary" : "Standby"} · epoch {status.epoch}
            </span>
            <span style={instanceStyle}>instance {status.instanceId.slice(0, 8)}…</span>
          </p>
        ) : null}
      </div>

      <form onSubmit={onPreflightSubmit} style={formStyle}>
        <label style={labelStyle}>
          Target server
          <select
            value={targetProfileId}
            onChange={(e) => {
              setTargetProfileId(e.target.value ? Number(e.target.value) : "");
              setPreflight(null);
              setError(null);
            }}
            style={inputStyle}
            disabled={transferFormBusy}
          >
            <option value="">Select profile…</option>
            {(profilesQuery.data ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.label} ({p.host})
              </option>
            ))}
          </select>
        </label>

        <label style={labelStyle}>
          Target panel host (optional)
          <input
            style={inputStyle}
            value={targetPanelHost}
            onChange={(e) => setTargetPanelHost(e.target.value)}
            placeholder="198-51-100-10.sslip.io"
          />
        </label>

        <label style={labelStyle}>
          Target panel port
          <input
            style={inputStyle}
            value={targetPanelPort}
            onChange={(e) => setTargetPanelPort(e.target.value)}
            inputMode="numeric"
          />
        </label>

        <label style={checkboxStyle}>
          <input
            type="checkbox"
            checked={retireSource}
            onChange={(e) => setRetireSource(e.target.checked)}
          />
          Retire this panel after cutover
        </label>

        <label style={checkboxStyle}>
          <input
            type="checkbox"
            checked={updateMgmtTunnels}
            onChange={(e) => setUpdateMgmtTunnels(e.target.checked)}
          />
          Check/update management reverse tunnels
        </label>

        <div style={actionsStyle}>
          <button
            type="submit"
            style={actionBtnStyle(
              transferFormBusy || targetProfileId === "",
              "primary",
            )}
            disabled={transferFormBusy || targetProfileId === ""}
          >
            {panelTransferPreflightButtonLabel(preflightMutation.isPending)}
          </button>
          <button
            type="button"
            style={actionBtnStyle(!canTransfer || transferFormBusy, "primary")}
            disabled={!canTransfer || transferFormBusy}
            onClick={() => {
              setError(null);
              executeMutation.mutate();
            }}
          >
            {panelTransferExecuteButtonLabel(executeMutation.isPending)}
          </button>
        </div>
        {targetProfileId === "" ? (
          <p style={hintStyle}>Select a server first.</p>
        ) : transferDisabledReason && !canTransfer ? (
          <p style={hintStyle}>{transferDisabledReason}</p>
        ) : null}
      </form>

      {error ? <p style={errorStyle} role="alert">{error}</p> : null}

      {preflight ? (
        <div style={checklistStyle}>
          <h3 style={subTitleStyle}>Preflight checklist</h3>
          <ul style={listStyle}>
            {preflight.checks.map((c) => (
              <li key={c.id} style={listItemStyle}>
                {statusBadge(c.status)} <strong>{c.label}</strong> — {c.detail}
              </li>
            ))}
          </ul>
          {preflight.dnsReminders.length > 0 ? (
            <div>
              <h4 style={subTitleStyle}>DNS reminders</h4>
              <ul style={listStyle}>
                {preflight.dnsReminders.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {preflight.existingPanel.detected ? (
            <div style={warnBoxStyle}>
              <strong>Existing panel detected</strong>
              <p style={mutedStyle}>
                Role: {preflight.existingPanel.remoteRole ?? "unknown"}, epoch{" "}
                {preflight.existingPanel.remoteEpoch ?? "?"}, service{" "}
                {preflight.existingPanel.serviceActive === true
                  ? "active"
                  : preflight.existingPanel.serviceActive === false
                    ? "inactive"
                    : "unknown"}
              </p>
              <label style={checkboxStyle}>
                <input
                  type="checkbox"
                  checked={conflictAck}
                  onChange={(e) => setConflictAck(e.target.checked)}
                />
                Back up existing DB on target and replace
              </label>
            </div>
          ) : null}
        </div>
      ) : null}

      {transferSteps ? (
        <div>
          <h3 style={subTitleStyle}>Transfer steps</h3>
          <ul style={listStyle}>
            {transferSteps.map((s) => (
              <li key={s.step}>
                <strong>{s.step}</strong> [{s.status}] {s.detail}
              </li>
            ))}
          </ul>
          {transferWarnings ? (
            <div style={warnBoxStyle}>
              <strong>Warnings</strong>
              <ul style={listStyle}>
                {transferWarnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {newPanelUrl ? (
            <p>
              <a href={newPanelUrl} target="_blank" rel="noreferrer">
                Open new panel
              </a>
            </p>
          ) : null}
        </div>
      ) : null}

      <div style={checklistStyle}>
        <h3 style={subTitleStyle}>Hot-Standby Mirror</h3>
        <p style={mutedStyle}>
          Provision a standby server that receives periodic database snapshots for fast planned
          failover.
        </p>
        {standbyError ? <p style={errorStyle} role="alert">{standbyError}</p> : null}

        {status?.standbyMirror ? (
          <div style={formStyle}>
            <p>
              Target profile #{status.standbyMirror.targetProfileId} ·{" "}
              <a href={status.standbyMirror.panelUrl} target="_blank" rel="noreferrer">
                {status.standbyMirror.panelUrl}
              </a>
            </p>
            <p style={mutedStyle}>
              Last sync:{" "}
              {status.standbyMirror.lastSyncAt
                ? new Date(status.standbyMirror.lastSyncAt).toLocaleString()
                : "never"}{" "}
              {status.standbyMirror.lastSyncStatus
                ? statusBadge(
                    status.standbyMirror.lastSyncStatus === "ok" ? "ok" : "fail",
                  )
                : null}
            </p>
            {status.standbyMirror.lastSyncError ? (
              <p style={errorStyle}>{status.standbyMirror.lastSyncError}</p>
            ) : null}
            <div style={actionsStyle}>
              <button
                type="button"
                style={actionBtnStyle(
                  standbyMirrorBusy || status.role !== "primary",
                  "primary",
                )}
                disabled={standbyMirrorBusy || status.role !== "primary"}
                onClick={() => {
                  setStandbyError(null);
                  syncNowMutation.mutate();
                }}
              >
                {syncNowMutation.isPending ? "Syncing…" : "Sync Now"}
              </button>
              <button
                type="button"
                style={actionBtnStyle(
                  standbyMirrorBusy || status.role !== "primary",
                  "primary",
                )}
                disabled={standbyMirrorBusy || status.role !== "primary"}
                onClick={() => setSwitchConfirm(true)}
              >
                Switch Primary → Standby
              </button>
              <button
                type="button"
                style={actionBtnStyle(
                  standbyMirrorBusy || status.role !== "primary",
                  "secondary",
                )}
                disabled={standbyMirrorBusy || status.role !== "primary"}
                onClick={() => {
                  setStandbyError(null);
                  unlinkMutation.mutate();
                }}
              >
                {unlinkMutation.isPending ? "Unlinking…" : "Unlink Mirror"}
              </button>
            </div>
            {switchConfirm ? (
              <div style={warnBoxStyle}>
                <p style={{ margin: "0 0 8px" }}>
                  This will freeze the current primary and promote the hot-standby mirror. Continue?
                </p>
                <ConfirmActions
                  onCancel={() => setSwitchConfirm(false)}
                  onConfirm={() => {
                    setStandbyError(null);
                    switchPrimaryMutation.mutate();
                  }}
                  confirmLabel="Confirm switch"
                  pendingLabel="Switching primary…"
                  pending={switchPrimaryMutation.isPending}
                  disabled={standbyMirrorBusy}
                />
              </div>
            ) : null}
          </div>
        ) : status?.role === "primary" ? (
          <div style={formStyle}>
            <label style={labelStyle}>
              Standby server
              <select
                value={standbyProfileId}
                onChange={(e) => {
                  setStandbyProfileId(e.target.value ? Number(e.target.value) : "");
                  setStandbyPreflight(null);
                  setStandbyError(null);
                }}
                style={inputStyle}
                disabled={standbySetupBusy}
              >
                <option value="">Select profile…</option>
                {(profilesQuery.data ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label} ({p.host})
                  </option>
                ))}
              </select>
            </label>
            <label style={labelStyle}>
              Standby panel host (optional)
              <input
                style={inputStyle}
                value={standbyPanelHost}
                onChange={(e) => setStandbyPanelHost(e.target.value)}
                placeholder="standby.panel.example.test"
              />
            </label>
            <label style={labelStyle}>
              Standby panel port
              <input
                style={inputStyle}
                value={standbyPanelPort}
                onChange={(e) => setStandbyPanelPort(e.target.value)}
                inputMode="numeric"
              />
            </label>
            <button
              type="button"
              style={actionBtnStyle(
                standbySetupBusy || standbyProfileId === "",
                "primary",
              )}
              disabled={standbySetupBusy || standbyProfileId === ""}
              onClick={() => {
                setStandbyError(null);
                standbyPreflightMutation.mutate();
              }}
            >
              {standbyPreflightMutation.isPending
                ? "Running standby preflight…"
                : "Run standby preflight"}
            </button>
            {standbyProfileId === "" ? (
              <p style={hintStyle}>Select a server first.</p>
            ) : null}
            {standbyPreflight ? (
              <>
                <ul style={listStyle}>
                  {standbyPreflight.checks.map((c) => (
                    <li key={c.id}>
                      {statusBadge(c.status)} {c.label} — {c.detail}
                    </li>
                  ))}
                </ul>
                {standbyPreflight.missingTools.length > 0 ? (
                  <p style={mutedStyle}>
                    Will auto-install: {standbyPreflight.missingTools.join(", ")}
                  </p>
                ) : null}
                {standbyPreflight.existingPanel.detected ? (
                  <label style={checkboxStyle}>
                    <input
                      type="checkbox"
                      checked={standbyConflictAck}
                      onChange={(e) => setStandbyConflictAck(e.target.checked)}
                    />
                    Back up existing panel on standby target and replace
                  </label>
                ) : null}
                <button
                  type="button"
                  style={actionBtnStyle(!canSetupStandby, "primary")}
                  disabled={!canSetupStandby}
                  onClick={() => {
                    setStandbyError(null);
                    configureStandbyMutation.mutate();
                  }}
                >
                  {configureStandbyMutation.isPending
                    ? "Setting up standby…"
                    : "Setup Standby Mirror"}
                </button>
                {standbySetupDisabledReason && !canSetupStandby && standbyProfileId !== "" ? (
                  <p style={hintStyle}>{standbySetupDisabledReason}</p>
                ) : null}
              </>
            ) : null}
          </div>
        ) : (
          <p style={mutedStyle}>Standby mirror can only be configured on the primary panel.</p>
        )}
      </div>
    </section>
  );
}

function ConfirmActions(props: {
  onConfirm: () => void;
  onCancel: () => void;
  confirmLabel: string;
  pendingLabel?: string;
  pending?: boolean;
  disabled?: boolean;
}) {
  const confirmBlocked = Boolean(props.pending || props.disabled);
  return (
    <div style={actionsStyle}>
      <button type="button" style={actionBtnStyle(false, "secondary")} onClick={props.onCancel}>
        Cancel
      </button>
      <button
        type="button"
        style={actionBtnStyle(confirmBlocked, "primary")}
        disabled={confirmBlocked}
        onClick={props.onConfirm}
      >
        {props.pending ? (props.pendingLabel ?? `${props.confirmLabel}…`) : props.confirmLabel}
      </button>
    </div>
  );
}

function actionBtnStyle(disabled: boolean, variant: "primary" | "secondary"): CSSProperties {
  const base = variant === "primary" ? primaryBtn : secondaryBtn;
  if (!disabled) return base;
  return { ...base, opacity: 0.45, cursor: "not-allowed" };
}

const cardStyle: CSSProperties = {
  display: "grid",
  gap: "16px",
  padding: "24px",
  borderRadius: "16px",
  background: "#ffffff",
  boxShadow: "0 16px 40px rgba(15, 23, 42, 0.08)",
  marginTop: "20px",
};

const titleStyle: CSSProperties = { margin: "0 0 8px", fontSize: "1.25rem", color: "#111827" };
const subTitleStyle: CSSProperties = { margin: "0 0 8px", fontSize: "1rem" };
const mutedStyle: CSSProperties = { margin: 0, color: "#6b7280", fontSize: "0.9rem" };
const roleStyle: CSSProperties = { display: "flex", gap: "12px", alignItems: "center", marginTop: "8px" };
const roleBadgeStyle: CSSProperties = {
  padding: "4px 10px",
  borderRadius: "999px",
  fontSize: "0.85rem",
  fontWeight: 600,
};
const instanceStyle: CSSProperties = { fontSize: "0.85rem", color: "#6b7280" };
const formStyle: CSSProperties = { display: "grid", gap: "12px" };
const labelStyle: CSSProperties = { display: "grid", gap: "6px", fontWeight: 600, fontSize: "0.9rem" };
const checkboxStyle: CSSProperties = { display: "flex", gap: "8px", alignItems: "center", fontSize: "0.9rem" };
const inputStyle: CSSProperties = {
  padding: "10px 12px",
  borderRadius: "10px",
  border: "1px solid #d1d5db",
  fontSize: "1rem",
};
const actionsStyle: CSSProperties = { display: "flex", flexWrap: "wrap", gap: "12px" };
const primaryBtn: CSSProperties = {
  padding: "10px 16px",
  borderRadius: "10px",
  border: "none",
  background: "#111827",
  color: "#fff",
  fontWeight: 600,
  cursor: "pointer",
};
const secondaryBtn: CSSProperties = {
  ...primaryBtn,
  background: "#e5e7eb",
  color: "#111827",
};
const errorStyle: CSSProperties = { color: "#b91c1c", margin: 0 };
const hintStyle: CSSProperties = { margin: 0, color: "#6b7280", fontSize: "0.85rem" };
const checklistStyle: CSSProperties = {
  borderTop: "1px solid #e5e7eb",
  paddingTop: "16px",
};
const listStyle: CSSProperties = { margin: 0, paddingLeft: "1.25rem", lineHeight: 1.6 };
const listItemStyle: CSSProperties = { marginBottom: "6px" };
const badgeStyle: CSSProperties = {
  color: "#fff",
  fontSize: "0.7rem",
  fontWeight: 700,
  padding: "2px 6px",
  borderRadius: "6px",
  marginRight: "6px",
  textTransform: "uppercase",
};
const warnBoxStyle: CSSProperties = {
  marginTop: "12px",
  padding: "12px",
  borderRadius: "10px",
  background: "#fff7ed",
  border: "1px solid #fdba74",
};