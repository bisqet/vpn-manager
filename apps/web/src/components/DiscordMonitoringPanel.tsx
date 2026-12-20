import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CSSProperties, FormEvent } from "react";
import { useEffect, useState } from "react";
import { ApiError } from "../api/client";
import {
  fetchMonitoringDiscord,
  fetchMonitoringStatus,
  monitoringDiscordQueryKey,
  monitoringStatusQueryKey,
  putMonitoringDiscord,
  sendMonitoringReportNow,
  sendMonitoringTest,
  type DiscordMonitoringDto,
  type MonitoringStatusDto,
} from "../api/monitoring";

function getErrorMessage(error: unknown) {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Something went wrong.";
}

export default function DiscordMonitoringPanel() {
  const queryClient = useQueryClient();
  const configQuery = useQuery({
    queryKey: monitoringDiscordQueryKey,
    queryFn: fetchMonitoringDiscord,
  });
  const statusQuery = useQuery({
    queryKey: monitoringStatusQueryKey,
    queryFn: fetchMonitoringStatus,
    refetchInterval: (q) => (q.state.data?.enabled ? 15_000 : false),
  });

  const [enabled, setEnabled] = useState(false);
  const [webhookUrl, setWebhookUrl] = useState("");
  const [botToken, setBotToken] = useState("");
  const [channelId, setChannelId] = useState("");
  const [probeIntervalSec, setProbeIntervalSec] = useState(20);
  const [alertThreshold, setAlertThreshold] = useState(2);
  const [events, setEvents] = useState<DiscordMonitoringDto["config"]["events"] | null>(null);
  const [summaryHours, setSummaryHours] = useState(24);
  const [formError, setFormError] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!configQuery.data) return;
    const d = configQuery.data;
    setEnabled(d.enabled);
    setWebhookUrl("");
    setBotToken("");
    setChannelId(d.channelId);
    setProbeIntervalSec(d.probeIntervalSec);
    setAlertThreshold(d.alertThreshold);
    setEvents(d.config.events);
    setSummaryHours(
      d.config.summary.mode === "interval_hours" ? d.config.summary.intervalHours : 24,
    );
  }, [configQuery.data]);

  const saveMutation = useMutation({
    mutationFn: () =>
      putMonitoringDiscord({
        enabled,
        probeIntervalSec,
        alertThreshold,
        channelId,
        ...(webhookUrl.trim() ? { webhookUrl: webhookUrl.trim() } : {}),
        ...(botToken.trim() ? { botToken: botToken.trim() } : {}),
        config: events
          ? {
              events,
              summary: { mode: "interval_hours", intervalHours: summaryHours },
            }
          : undefined,
      }),
    onSuccess: () => {
      setFormError(null);
      setWebhookUrl("");
      setBotToken("");
      void queryClient.invalidateQueries({ queryKey: monitoringDiscordQueryKey });
      void queryClient.invalidateQueries({ queryKey: monitoringStatusQueryKey });
    },
    onError: (e) => setFormError(getErrorMessage(e)),
  });

  const testMutation = useMutation({
    mutationFn: sendMonitoringTest,
    onSuccess: () => setActionMsg("Test message sent."),
    onError: (e) => setActionMsg(getErrorMessage(e)),
  });

  const reportMutation = useMutation({
    mutationFn: sendMonitoringReportNow,
    onSuccess: () => setActionMsg("Summary report sent."),
    onError: (e) => setActionMsg(getErrorMessage(e)),
  });

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    saveMutation.mutate();
  }

  if (configQuery.isPending) {
    return <p style={mutedStyle}>Loading Discord monitoring…</p>;
  }
  if (configQuery.isError) {
    return <p style={errorStyle}>{getErrorMessage(configQuery.error)}</p>;
  }

  const dto = configQuery.data;
  const status = statusQuery.data as MonitoringStatusDto | undefined;
  const ev = events ?? dto.config.events;

  return (
    <div style={wrapStyle}>
      <header style={headerStyle}>
        <h2 style={sectionTitleStyle}>Discord monitoring</h2>
        <p style={mutedStyle}>
          3x-ui style alerts: paste a webhook for zero-setup notifications, or add a bot token + channel for
          interactive <code>/status</code>, <code>/servers</code>, and <code>/drops</code> commands.
        </p>
      </header>

      <form onSubmit={handleSubmit} className="vm-card" style={cardStyle}>
        <label style={checkboxRowStyle}>
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          <span>Enable stability monitoring & Discord notifications</span>
        </label>

        <label style={labelStyle}>
          Discord webhook URL (optional)
          <input
            type="password"
            value={webhookUrl}
            onChange={(e) => setWebhookUrl(e.target.value)}
            placeholder={dto.webhookUrlConfigured ? `Configured (${dto.webhookUrlMasked})` : "https://discord.com/api/webhooks/…"}
            style={inputStyle}
            autoComplete="off"
          />
        </label>

        <label style={labelStyle}>
          Bot token (optional)
          <input
            type="password"
            value={botToken}
            onChange={(e) => setBotToken(e.target.value)}
            placeholder={dto.botTokenConfigured ? "Configured (••••)" : "Bot token from Discord Developer Portal"}
            style={inputStyle}
            autoComplete="off"
          />
        </label>

        <label style={labelStyle}>
          Channel ID (required for bot mode)
          <input
            type="text"
            value={channelId}
            onChange={(e) => setChannelId(e.target.value)}
            placeholder={dto.channelIdMasked || "Channel snowflake ID"}
            style={inputStyle}
            autoComplete="off"
          />
        </label>

        <div className="vm-grid-2" style={grid2Style}>
          <label style={labelStyle}>
            Probe interval (seconds)
            <input
              type="number"
              min={5}
              max={600}
              value={probeIntervalSec}
              onChange={(e) => setProbeIntervalSec(Number(e.target.value))}
              style={inputStyle}
            />
          </label>
          <label style={labelStyle}>
            Alert after N failures
            <input
              type="number"
              min={1}
              max={20}
              value={alertThreshold}
              onChange={(e) => setAlertThreshold(Number(e.target.value))}
              style={inputStyle}
            />
          </label>
        </div>

        <label style={labelStyle}>
          Summary every N hours (UTC rolling)
          <input
            type="number"
            min={1}
            max={168}
            value={summaryHours}
            onChange={(e) => setSummaryHours(Number(e.target.value))}
            style={inputStyle}
          />
        </label>

        <fieldset style={fieldsetStyle}>
          <legend style={legendStyle}>Notify on</legend>
          <label style={checkboxRowStyle}>
            <input
              type="checkbox"
              checked={ev.serverDownRecovery}
              onChange={(e) => setEvents({ ...ev, serverDownRecovery: e.target.checked })}
            />
            <span>Server / relay down & recovered</span>
          </label>
          <label style={checkboxRowStyle}>
            <input
              type="checkbox"
              checked={ev.backboneDegradation}
              onChange={(e) => setEvents({ ...ev, backboneDegradation: e.target.checked })}
            />
            <span>Backbone / high latency</span>
          </label>
          <label style={checkboxRowStyle}>
            <input
              type="checkbox"
              checked={ev.cdnFallbackFailure}
              onChange={(e) => setEvents({ ...ev, cdnFallbackFailure: e.target.checked })}
            />
            <span>CDN fallback failure</span>
          </label>
          <label style={checkboxRowStyle}>
            <input
              type="checkbox"
              checked={ev.highResourceUsage}
              onChange={(e) => setEvents({ ...ev, highResourceUsage: e.target.checked })}
            />
            <span>High resource usage (when SSH metrics are available)</span>
          </label>
          <label style={checkboxRowStyle}>
            <input
              type="checkbox"
              checked={ev.scheduledSummary}
              onChange={(e) => setEvents({ ...ev, scheduledSummary: e.target.checked })}
            />
            <span>Scheduled summary report</span>
          </label>
        </fieldset>

        {formError ? <p style={errorStyle}>{formError}</p> : null}

        <div style={actionsStyle}>
          <button type="submit" disabled={saveMutation.isPending} style={primaryBtnStyle}>
            {saveMutation.isPending ? "Saving…" : "Save"}
          </button>
          <button
            type="button"
            style={secondaryBtnStyle}
            disabled={testMutation.isPending}
            onClick={() => testMutation.mutate()}
          >
            Send test message
          </button>
          <button
            type="button"
            style={secondaryBtnStyle}
            disabled={reportMutation.isPending}
            onClick={() => reportMutation.mutate()}
          >
            Send summary now
          </button>
        </div>
        {actionMsg ? <p style={mutedStyle}>{actionMsg}</p> : null}
      </form>

      {status ? (
        <section className="vm-card" style={cardStyle}>
          <h3 style={subheadingStyle}>Live status</h3>
          <p style={mutedStyle}>
            Monitoring {status.enabled ? "on" : "off"} · probe every {status.probeIntervalSec}s
            {status.lastTickAt ? ` · last tick ${status.lastTickAt}` : ""}
          </p>
          <div className="vm-table-scroll" style={tableWrapStyle}>
            <table style={tableStyle}>
              <thead>
                <tr>
                  <th style={thStyle}>Target</th>
                  <th style={thStyle}>Uptime</th>
                  <th style={thStyle}>Latency</th>
                  <th style={thStyle}>Drops</th>
                  <th style={thStyle}>State</th>
                </tr>
              </thead>
              <tbody>
                {status.targets.length === 0 ? (
                  <tr>
                    <td colSpan={5} style={tdStyle}>
                      No servers yet — add VPN profiles or relay pairs to monitor.
                    </td>
                  </tr>
                ) : (
                  status.targets.map((t) => (
                    <tr key={`${t.target.kind}-${t.target.id}`}>
                      <td style={tdStyle}>{t.label}</td>
                      <td style={tdStyle}>{t.uptimePercent}%</td>
                      <td style={tdStyle}>
                        {t.avgLatencyMs != null ? `${t.avgLatencyMs} ms` : "—"}
                        {t.p95LatencyMs != null ? ` (p95 ${t.p95LatencyMs})` : ""}
                      </td>
                      <td style={tdStyle}>{t.dropCount}</td>
                      <td style={tdStyle}>{t.alertState}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </div>
  );
}

const wrapStyle: CSSProperties = { display: "grid", gap: "20px", marginTop: "32px" };
const headerStyle: CSSProperties = { marginBottom: "4px" };
const sectionTitleStyle: CSSProperties = { margin: "0 0 8px", fontSize: "1.25rem", color: "#111827" };
const subheadingStyle: CSSProperties = { margin: "0 0 12px", fontSize: "1.1rem" };
const mutedStyle: CSSProperties = { margin: 0, color: "#6b7280", fontSize: "0.9rem", lineHeight: 1.5 };
const errorStyle: CSSProperties = { margin: 0, color: "#b91c1c", fontSize: "0.9rem" };
const cardStyle: CSSProperties = {
  display: "grid",
  gap: "16px",
  padding: "24px",
  borderRadius: "16px",
  background: "#ffffff",
  boxShadow: "0 16px 40px rgba(15, 23, 42, 0.08)",
};
const labelStyle: CSSProperties = {
  display: "grid",
  gap: "8px",
  fontWeight: 600,
  fontSize: "0.9rem",
  color: "#374151",
};
const checkboxRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "flex-start",
  gap: "10px",
  fontWeight: 500,
  fontSize: "0.9rem",
  color: "#374151",
  cursor: "pointer",
};
const inputStyle: CSSProperties = {
  padding: "10px 12px",
  borderRadius: "10px",
  border: "1px solid #d1d5db",
  fontSize: "1rem",
};
const grid2Style: CSSProperties = { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" };
const fieldsetStyle: CSSProperties = { border: "1px solid #e5e7eb", borderRadius: "12px", padding: "16px" };
const legendStyle: CSSProperties = { fontWeight: 600, padding: "0 6px" };
const actionsStyle: CSSProperties = { display: "flex", flexWrap: "wrap", gap: "12px" };
const primaryBtnStyle: CSSProperties = {
  padding: "10px 20px",
  borderRadius: "10px",
  border: "none",
  background: "#111827",
  color: "#fff",
  fontWeight: 600,
  cursor: "pointer",
};
const secondaryBtnStyle: CSSProperties = {
  ...primaryBtnStyle,
  background: "#f3f4f6",
  color: "#111827",
  border: "1px solid #d1d5db",
};
const tableWrapStyle: CSSProperties = { overflowX: "auto" };
const tableStyle: CSSProperties = { width: "100%", borderCollapse: "collapse", fontSize: "0.875rem" };
const thStyle: CSSProperties = {
  textAlign: "left",
  padding: "8px",
  borderBottom: "1px solid #e5e7eb",
  color: "#6b7280",
};
const tdStyle: CSSProperties = { padding: "8px", borderBottom: "1px solid #f3f4f6" };