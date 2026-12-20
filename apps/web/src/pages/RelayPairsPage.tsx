import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type CSSProperties } from "react";
import { apiFetch } from "../api/client";
import RelayCdnFallbackPanel, { type CdnFallbackConfig } from "../components/RelayCdnFallbackPanel";

type VpnProfileOption = {
  id: number;
  label: string;
  host: string;
  panelHostname?: string;
  operationalStatus: "pending" | "working";
};

type RelayHealth = {
  backboneActive: string | null;
  backboneV4Healthy: boolean | null;
  backboneV6Healthy: boolean | null;
  lastCheckedAt: string | null;
  detail: string | null;
};

type RelayPair = {
  id: number;
  name: string;
  entryProfileId: number;
  exitProfileId: number;
  config?: {
    cdnFallback?: CdnFallbackConfig;
  };
  applyStatus: string;
  backboneActive: string | null;
  health: RelayHealth;
  lastApplyError: string | null;
};

type Subscriber = {
  id: number;
  displayName: string;
  token: string;
  disabled: boolean;
  hasAmneziawg: boolean;
};

type DiffResponse = {
  entry: { path: string; status: string }[];
  exit: { path: string; status: string }[];
  wouldChange: boolean;
};

export default function RelayPairsPage() {
  const qc = useQueryClient();
  const [pairName, setPairName] = useState("");
  const [entryProfileId, setEntryProfileId] = useState("");
  const [exitProfileId, setExitProfileId] = useState("");
  const [entryIpv4, setEntryIpv4] = useState("");
  const [exitIpv4, setExitIpv4] = useState("");
  const [entryIpv6, setEntryIpv6] = useState("");
  const [exitIpv6, setExitIpv6] = useState("");
  const [exitTlsName, setExitTlsName] = useState("");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [rollbackStamp, setRollbackStamp] = useState("");
  const [newSubName, setNewSubName] = useState("");
  const [diffResult, setDiffResult] = useState<DiffResponse | null>(null);
  const [opsMessage, setOpsMessage] = useState<string | null>(null);

  const profilesQuery = useQuery({
    queryKey: ["profiles"],
    queryFn: () => apiFetch<VpnProfileOption[]>("/api/profiles"),
  });

  const listQuery = useQuery({
    queryKey: ["relay-pairs"],
    queryFn: async () => {
      const res = await apiFetch<{ relayPairs: RelayPair[] }>("/api/relay-pairs");
      return res.relayPairs;
    },
  });

  const selectedPair = listQuery.data?.find((p) => p.id === selectedId) ?? null;

  const subsQuery = useQuery({
    queryKey: ["relay-pairs", selectedId, "subscribers"],
    enabled: selectedId != null,
    queryFn: async () => {
      const res = await apiFetch<{ subscribers: Subscriber[] }>(`/api/relay-pairs/${selectedId}/subscribers`);
      return res.subscribers;
    },
  });

  const backupsQuery = useQuery({
    queryKey: ["relay-pairs", selectedId, "backups"],
    enabled: selectedId != null,
    queryFn: async () => {
      const res = await apiFetch<{ backups: { stamp: string; side: string; created_at: string }[] }>(
        `/api/relay-pairs/${selectedId}/backups`,
      );
      return res.backups;
    },
  });

  const invalidatePair = () => {
    qc.invalidateQueries({ queryKey: ["relay-pairs"] });
    if (selectedId != null) {
      qc.invalidateQueries({ queryKey: ["relay-pairs", selectedId, "subscribers"] });
      qc.invalidateQueries({ queryKey: ["relay-pairs", selectedId, "backups"] });
    }
  };

  function handleSelectEntryProfile(idStr: string) {
    setEntryProfileId(idStr);
    const found = profilesQuery.data?.find((p) => String(p.id) === idStr);
    if (found?.host) setEntryIpv4(found.host);
  }

  function handleSelectExitProfile(idStr: string) {
    setExitProfileId(idStr);
    const found = profilesQuery.data?.find((p) => String(p.id) === idStr);
    if (found?.host) setExitIpv4(found.host);
    if (found?.panelHostname) setExitTlsName(found.panelHostname);
  }

  const createMutation = useMutation({
    mutationFn: async () => {
      const entryAddresses: Record<string, string> = { ipv4: entryIpv4.trim() };
      if (entryIpv6.trim()) entryAddresses.ipv6 = entryIpv6.trim();
      const exitAddresses: Record<string, string> = { ipv4: exitIpv4.trim() };
      if (exitIpv6.trim()) exitAddresses.ipv6 = exitIpv6.trim();
      if (exitTlsName.trim()) exitAddresses.tlsName = exitTlsName.trim();
      return apiFetch<{ relayPair: RelayPair }>("/api/relay-pairs", {
        method: "POST",
        body: JSON.stringify({
          name: pairName.trim() || "Relay pair",
          entryProfileId: Number(entryProfileId),
          exitProfileId: Number(exitProfileId),
          config: {
            entryAddresses,
            exitAddresses,
          },
        }),
      });
    },
    onSuccess: (data) => {
      setOpsMessage(`Created relay pair #${data.relayPair.id}. Click Apply to provision both servers.`);
      invalidatePair();
      setSelectedId(data.relayPair.id);
    },
    onError: (e: Error) => setOpsMessage(`Create failed: ${e.message}`),
  });

  const applyMutation = useMutation({
    mutationFn: (id: number) => apiFetch(`/api/relay-pairs/${id}/apply`, { method: "POST" }),
    onSuccess: (_data, id) => {
      setOpsMessage(`Apply completed for pair #${id}.`);
      invalidatePair();
    },
    onError: (e: Error) => {
      setOpsMessage(`Apply failed: ${e.message}`);
      invalidatePair();
    },
  });

  const importMutation = useMutation({
    mutationFn: (id: number) =>
      apiFetch(`/api/relay-pairs/${id}/import`, {
        method: "POST",
        body: JSON.stringify({ importSubscribers: true }),
      }),
    onSuccess: () => {
      setOpsMessage("Imported live state from entry/exit hosts.");
      invalidatePair();
    },
    onError: (e: Error) => setOpsMessage(e.message),
  });

  const diffMutation = useMutation({
    mutationFn: (id: number) => apiFetch<DiffResponse>(`/api/relay-pairs/${id}/diff`),
    onSuccess: (data) => {
      setDiffResult(data);
      setOpsMessage(data.wouldChange ? "Diff: changes pending vs live." : "Diff: matches live (rendered).");
    },
    onError: (e: Error) => setOpsMessage(e.message),
  });

  const healthMutation = useMutation({
    mutationFn: (id: number) => apiFetch<{ health: RelayHealth }>(`/api/relay-pairs/${id}/health`),
    onSuccess: () => {
      setOpsMessage("Health probe completed.");
      invalidatePair();
    },
    onError: (e: Error) => setOpsMessage(e.message),
  });

  const rollbackMutation = useMutation({
    mutationFn: ({ id, stamp }: { id: number; stamp: string }) =>
      apiFetch(`/api/relay-pairs/${id}/rollback`, {
        method: "POST",
        body: JSON.stringify({ stamp, side: "both" }),
      }),
    onSuccess: () => {
      setOpsMessage("Rollback applied.");
      invalidatePair();
    },
    onError: (e: Error) => setOpsMessage(e.message),
  });

  const createSubMutation = useMutation({
    mutationFn: () =>
      apiFetch(`/api/relay-pairs/${selectedId}/subscribers`, {
        method: "POST",
        body: JSON.stringify({ displayName: newSubName }),
      }),
    onSuccess: () => {
      setNewSubName("");
      setOpsMessage("Subscriber added.");
      invalidatePair();
    },
    onError: (e: Error) => setOpsMessage(`Add subscriber failed: ${e.message}`),
  });

  const patchSubMutation = useMutation({
    mutationFn: ({ subId, disabled }: { subId: number; disabled: boolean }) =>
      apiFetch(`/api/relay-pairs/${selectedId}/subscribers/${subId}`, {
        method: "PATCH",
        body: JSON.stringify({ disabled }),
      }),
    onSuccess: invalidatePair,
    onError: (e: Error) => setOpsMessage(e.message),
  });

  const deleteSubMutation = useMutation({
    mutationFn: (subId: number) =>
      apiFetch(`/api/relay-pairs/${selectedId}/subscribers/${subId}`, { method: "DELETE" }),
    onSuccess: invalidatePair,
    onError: (e: Error) => setOpsMessage(e.message),
  });

  const rotateSubMutation = useMutation({
    mutationFn: async (subId: number) => {
      const res = await apiFetch<{ token: string }>(
        `/api/relay-pairs/${selectedId}/subscribers/${subId}/rotate-token`,
        { method: "POST" },
      );
      return res.token;
    },
    onSuccess: (token) => {
      setOpsMessage(`Rotated token: ${token}`);
      invalidatePair();
    },
    onError: (e: Error) => setOpsMessage(e.message),
  });

  const copySubUrlMutation = useMutation({
    mutationFn: async (subId: number) => {
      const res = await apiFetch<{ subscriptionUrl: string }>(
        `/api/relay-pairs/${selectedId}/subscribers/${subId}/subscription-url`,
      );
      await navigator.clipboard.writeText(res.subscriptionUrl);
      return res.subscriptionUrl;
    },
    onSuccess: (url) => setOpsMessage(`Copied subscription URL: ${url}`),
    onError: (e: Error) => setOpsMessage(e.message),
  });

  const profiles = profilesQuery.data ?? [];
  const canCreate =
    Number(entryProfileId) > 0 &&
    Number(exitProfileId) > 0 &&
    entryIpv4.trim().length > 0 &&
    exitIpv4.trim().length > 0 &&
    !createMutation.isPending;

  return (
    <div>
      <h1 style={{ marginTop: 0 }}>Entry → exit relays</h1>
      <p style={{ color: "#4b5563", maxWidth: 720 }}>
        RU entry → remote exit relay pairs (rathole, WireGuard backbone, subscriptions, and optional CDN fallback /
        обход БС). Missing binaries (<code>rathole</code>, <code>sing-box</code>, <code>hysteria</code>,{" "}
        <code>caddy</code>, <code>xray</code>) are installed automatically on Apply.
      </p>

      {opsMessage ? (
        <p style={{ padding: "8px 12px", background: "#f3f4f6", borderRadius: 8, color: "#111827" }}>{opsMessage}</p>
      ) : null}

      <section className="vm-card" style={cardStyle}>
        <h2 style={h2}>New pair</h2>
        <div style={gridStyle}>
          <label>
            Pair name (optional)
            <input
              value={pairName}
              onChange={(e) => setPairName(e.target.value)}
              placeholder="e.g. RU → DE relay"
              style={inputStyle}
            />
          </label>
          <label>
            Entry server (VPN profile)
            {profiles.length > 0 ? (
              <select
                value={entryProfileId}
                onChange={(e) => handleSelectEntryProfile(e.target.value)}
                style={inputStyle}
              >
                <option value="">Select entry profile…</option>
                {profiles.map((p) => (
                  <option key={p.id} value={String(p.id)}>
                    #{p.id} — {p.label} ({p.host})
                  </option>
                ))}
              </select>
            ) : (
              <input
                value={entryProfileId}
                onChange={(e) => setEntryProfileId(e.target.value)}
                placeholder="Profile ID"
                style={inputStyle}
              />
            )}
          </label>
          <label>
            Exit server (VPN profile)
            {profiles.length > 0 ? (
              <select
                value={exitProfileId}
                onChange={(e) => handleSelectExitProfile(e.target.value)}
                style={inputStyle}
              >
                <option value="">Select exit profile…</option>
                {profiles.map((p) => (
                  <option key={p.id} value={String(p.id)}>
                    #{p.id} — {p.label} ({p.host})
                  </option>
                ))}
              </select>
            ) : (
              <input
                value={exitProfileId}
                onChange={(e) => setExitProfileId(e.target.value)}
                placeholder="Profile ID"
                style={inputStyle}
              />
            )}
          </label>
          <label>
            Entry IPv4
            <input value={entryIpv4} onChange={(e) => setEntryIpv4(e.target.value)} style={inputStyle} />
          </label>
          <label>
            Exit IPv4
            <input value={exitIpv4} onChange={(e) => setExitIpv4(e.target.value)} style={inputStyle} />
          </label>
          <label>
            Entry IPv6 (optional — leave blank for IPv4-only)
            <input value={entryIpv6} onChange={(e) => setEntryIpv6(e.target.value)} style={inputStyle} />
          </label>
          <label>
            Exit IPv6 (optional — leave blank for IPv4-only)
            <input value={exitIpv6} onChange={(e) => setExitIpv6(e.target.value)} style={inputStyle} />
          </label>
          <label>
            Exit TLS hostname (optional)
            <input
              value={exitTlsName}
              onChange={(e) => setExitTlsName(e.target.value)}
              placeholder="exit.example.com"
              style={inputStyle}
            />
          </label>
        </div>
        <button type="button" style={buttonStyle} disabled={!canCreate} onClick={() => createMutation.mutate()}>
          {createMutation.isPending ? "Creating…" : "Create relay pair"}
        </button>
      </section>

      <section style={{ ...cardStyle, marginTop: 16 }}>
        <h2 style={h2}>Pairs</h2>
        {listQuery.isLoading ? <p>Loading…</p> : null}
        {listQuery.data?.length === 0 ? <p>No relay pairs yet.</p> : null}
        <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
          {listQuery.data?.map((p) => (
            <li key={p.id} style={rowStyle}>
              <div>
                <button type="button" style={linkBtn} onClick={() => setSelectedId(p.id)}>
                  <strong>{p.name}</strong>
                </button>{" "}
                — {p.applyStatus}
                {p.backboneActive ? ` (backbone ${p.backboneActive})` : ""}
                {p.config?.cdnFallback?.enabled ? " · CDN fallback on" : ""}
                {p.lastApplyError ? (
                  <span style={{ color: "#b91c1c" }}> — {p.lastApplyError}</span>
                ) : null}
              </div>
              <button
                type="button"
                style={buttonStyle}
                disabled={applyMutation.isPending}
                onClick={() => applyMutation.mutate(p.id)}
              >
                {applyMutation.isPending && applyMutation.variables === p.id ? "Applying…" : "Apply"}
              </button>
            </li>
          ))}
        </ul>
      </section>

      {selectedPair ? (
        <section style={{ ...cardStyle, marginTop: 16 }}>
          <h2 style={h2}>Pair #{selectedPair.id} operations</h2>
          <div style={btnRow}>
            <button
              type="button"
              style={buttonStyle}
              disabled={applyMutation.isPending}
              onClick={() => applyMutation.mutate(selectedPair.id)}
            >
              {applyMutation.isPending && applyMutation.variables === selectedPair.id ? "Applying…" : "Apply"}
            </button>
            <button
              type="button"
              style={buttonStyle}
              disabled={importMutation.isPending}
              onClick={() => importMutation.mutate(selectedPair.id)}
            >
              Import live
            </button>
            <button
              type="button"
              style={buttonStyle}
              disabled={diffMutation.isPending}
              onClick={() => diffMutation.mutate(selectedPair.id)}
            >
              Dry-run diff
            </button>
            <button
              type="button"
              style={buttonStyle}
              disabled={healthMutation.isPending}
              onClick={() => healthMutation.mutate(selectedPair.id)}
            >
              Health probe
            </button>
          </div>
          {selectedPair.health.detail ? (
            <p style={{ fontSize: "0.9rem", color: "#4b5563" }}>Health: {selectedPair.health.detail}</p>
          ) : null}
          {diffResult ? (
            <details style={{ marginTop: 12 }}>
              <summary>Diff ({diffResult.wouldChange ? "drift" : "in sync"})</summary>
              <pre style={preStyle}>{JSON.stringify(diffResult, null, 2)}</pre>
            </details>
          ) : null}
          <div style={{ marginTop: 16 }}>
            <label>
              Rollback stamp
              <input value={rollbackStamp} onChange={(e) => setRollbackStamp(e.target.value)} style={inputStyle} />
            </label>
            <button
              type="button"
              style={buttonStyle}
              disabled={!rollbackStamp || rollbackMutation.isPending}
              onClick={() => rollbackMutation.mutate({ id: selectedPair.id, stamp: rollbackStamp })}
            >
              Rollback both sides
            </button>
            {backupsQuery.data?.length ? (
              <ul style={{ fontSize: "0.85rem", color: "#6b7280" }}>
                {backupsQuery.data.slice(0, 5).map((b) => (
                  <li key={`${b.stamp}-${b.side}`}>
                    <button type="button" style={linkBtn} onClick={() => setRollbackStamp(b.stamp)}>
                      {b.stamp}
                    </button>{" "}
                    ({b.side})
                  </li>
                ))}
              </ul>
            ) : null}
          </div>

          <h3 style={{ marginTop: 24 }}>Subscribers</h3>
          <div style={btnRow}>
            <input
              placeholder="Display name"
              value={newSubName}
              onChange={(e) => setNewSubName(e.target.value)}
              style={{ ...inputStyle, width: 220, marginTop: 0 }}
            />
            <button
              type="button"
              style={{ ...buttonStyle, marginTop: 0 }}
              disabled={!newSubName.trim() || createSubMutation.isPending}
              onClick={() => createSubMutation.mutate()}
            >
              Add subscriber
            </button>
          </div>
          <ul style={{ listStyle: "none", padding: 0, marginTop: 12 }}>
            {subsQuery.data?.map((s) => (
              <li key={s.id} style={rowStyle}>
                <div>
                  <strong>{s.displayName}</strong> ({s.disabled ? "disabled" : "active"})
                  <div style={{ fontSize: "0.8rem", color: "#6b7280" }}>
                    <code>{s.token}</code>
                  </div>
                </div>
                <div style={btnRow}>
                  <button type="button" style={smallBtn} onClick={() => copySubUrlMutation.mutate(s.id)}>
                    Copy sub URL
                  </button>
                  <button
                    type="button"
                    style={smallBtn}
                    onClick={() => patchSubMutation.mutate({ subId: s.id, disabled: !s.disabled })}
                  >
                    {s.disabled ? "Enable" : "Disable"}
                  </button>
                  <button type="button" style={smallBtn} onClick={() => rotateSubMutation.mutate(s.id)}>
                    Rotate token
                  </button>
                  <button type="button" style={dangerBtn} onClick={() => deleteSubMutation.mutate(s.id)}>
                    Delete
                  </button>
                </div>
              </li>
            ))}
          </ul>

          <RelayCdnFallbackPanel
            key={selectedPair.id}
            pairId={selectedPair.id}
            cdnFallback={selectedPair.config?.cdnFallback}
            onApplied={invalidatePair}
          />
        </section>
      ) : null}
    </div>
  );
}

const cardStyle: CSSProperties = {
  background: "#fff",
  borderRadius: 12,
  padding: 20,
  boxShadow: "0 1px 3px rgba(0,0,0,0.08)",
};

const h2: CSSProperties = { margin: "0 0 12px", fontSize: "1.1rem" };
const gridStyle: CSSProperties = { display: "grid", gap: 12, maxWidth: 480 };
const inputStyle: CSSProperties = { display: "block", width: "100%", marginTop: 4, padding: 8, boxSizing: "border-box" };
const buttonStyle: CSSProperties = {
  marginTop: 12,
  padding: "8px 14px",
  borderRadius: 8,
  border: "none",
  background: "#111827",
  color: "#fff",
  fontWeight: 600,
  cursor: "pointer",
};
const smallBtn: CSSProperties = {
  padding: "6px 10px",
  borderRadius: 6,
  border: "1px solid #d1d5db",
  background: "#f9fafb",
  cursor: "pointer",
  fontSize: "0.85rem",
};
const dangerBtn: CSSProperties = { ...smallBtn, color: "#b91c1c", borderColor: "#fecaca" };
const linkBtn: CSSProperties = {
  border: "none",
  background: "none",
  padding: 0,
  color: "#2563eb",
  cursor: "pointer",
  font: "inherit",
};
const rowStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  padding: "12px 0",
  borderBottom: "1px solid #e5e7eb",
};
const btnRow: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "flex-end" };
const preStyle: CSSProperties = {
  fontSize: "0.75rem",
  overflow: "auto",
  maxHeight: 240,
  background: "#f3f4f6",
  padding: 12,
  borderRadius: 8,
};
