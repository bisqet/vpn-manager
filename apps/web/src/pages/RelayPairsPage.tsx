import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type CSSProperties } from "react";
import { apiFetch } from "../api/client";
import RelayCdnFallbackPanel from "../components/RelayCdnFallbackPanel";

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
    cdnFallback?: {
      enabled?: boolean;
      deliveryDomain?: string;
      originLockdown?: string;
      provider?: string;
    };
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
  const [entryProfileId, setEntryProfileId] = useState("1");
  const [exitProfileId, setExitProfileId] = useState("2");
  const [entryIpv4, setEntryIpv4] = useState("");
  const [exitIpv4, setExitIpv4] = useState("");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [rollbackStamp, setRollbackStamp] = useState("");
  const [newSubName, setNewSubName] = useState("");
  const [diffResult, setDiffResult] = useState<DiffResponse | null>(null);
  const [opsMessage, setOpsMessage] = useState<string | null>(null);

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

  const createMutation = useMutation({
    mutationFn: async () => {
      return apiFetch<{ relayPair: RelayPair }>("/api/relay-pairs", {
        method: "POST",
        body: JSON.stringify({
          name: "Relay pair",
          entryProfileId: Number(entryProfileId),
          exitProfileId: Number(exitProfileId),
          config: {
            entryAddresses: { ipv4: entryIpv4 },
            exitAddresses: { ipv4: exitIpv4 },
          },
        }),
      });
    },
    onSuccess: (data) => {
      invalidatePair();
      setSelectedId(data.relayPair.id);
    },
  });

  const applyMutation = useMutation({
    mutationFn: (id: number) => apiFetch(`/api/relay-pairs/${id}/apply`, { method: "POST" }),
    onSuccess: invalidatePair,
  });

  const importMutation = useMutation({
    mutationFn: (id: number) =>
      apiFetch(`/api/relay-pairs/${id}/import`, {
        method: "POST",
        body: JSON.stringify({ importSubscribers: true }),
      }),
    onSuccess: () => {
      setOpsMessage("Imported secrets and subscribers from live servers.");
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
      invalidatePair();
    },
  });

  const patchSubMutation = useMutation({
    mutationFn: ({ subId, disabled }: { subId: number; disabled: boolean }) =>
      apiFetch(`/api/relay-pairs/${selectedId}/subscribers/${subId}`, {
        method: "PATCH",
        body: JSON.stringify({ disabled }),
      }),
    onSuccess: invalidatePair,
  });

  const deleteSubMutation = useMutation({
    mutationFn: (subId: number) =>
      apiFetch(`/api/relay-pairs/${selectedId}/subscribers/${subId}`, { method: "DELETE" }),
    onSuccess: invalidatePair,
  });

  const rotateSubMutation = useMutation({
    mutationFn: async (subId: number) => {
      const res = await apiFetch<{ token: string }>(`/api/relay-pairs/${selectedId}/subscribers/${subId}/rotate-token`, {
        method: "POST",
      });
      return res.token;
    },
    onSuccess: (token) => {
      setOpsMessage(`Rotated token: ${token}`);
      invalidatePair();
    },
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

  return (
    <div>
      <h1 style={{ marginTop: 0 }}>Entry → exit relays</h1>
      <p style={{ color: "#4b5563", maxWidth: 720 }}>
        RU entry → remote exit relay pairs (rathole, WireGuard backbone, subscriptions). Operator guide:{" "}
        <code>docs/OPERATOR-RELAY.md</code>.
      </p>

      <section style={cardStyle}>
        <h2 style={h2}>New pair</h2>
        <div style={gridStyle}>
          <label>
            Entry profile id
            <input value={entryProfileId} onChange={(e) => setEntryProfileId(e.target.value)} style={inputStyle} />
          </label>
          <label>
            Exit profile id
            <input value={exitProfileId} onChange={(e) => setExitProfileId(e.target.value)} style={inputStyle} />
          </label>
          <label>
            Entry IPv4
            <input value={entryIpv4} onChange={(e) => setEntryIpv4(e.target.value)} style={inputStyle} />
          </label>
          <label>
            Exit IPv4
            <input value={exitIpv4} onChange={(e) => setExitIpv4(e.target.value)} style={inputStyle} />
          </label>
        </div>
        <button
          type="button"
          style={buttonStyle}
          disabled={!entryIpv4 || !exitIpv4 || createMutation.isPending}
          onClick={() => createMutation.mutate()}
        >
          Create relay pair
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
                {p.lastApplyError ? (
                  <span style={{ color: "#b91c1c" }}> — {p.lastApplyError}</span>
                ) : null}
              </div>
              <button type="button" style={buttonStyle} onClick={() => applyMutation.mutate(p.id)}>
                Apply
              </button>
            </li>
          ))}
        </ul>
      </section>

      {selectedPair ? (
        <section style={{ ...cardStyle, marginTop: 16 }}>
          <h2 style={h2}>Pair #{selectedPair.id} operations</h2>
          {opsMessage ? <p style={{ color: "#374151" }}>{opsMessage}</p> : null}
          <div style={btnRow}>
            <button type="button" style={buttonStyle} onClick={() => importMutation.mutate(selectedPair.id)}>
              Import live
            </button>
            <button type="button" style={buttonStyle} onClick={() => diffMutation.mutate(selectedPair.id)}>
              Dry-run diff
            </button>
            <button type="button" style={buttonStyle} onClick={() => healthMutation.mutate(selectedPair.id)}>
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
              style={{ ...inputStyle, flex: 1 }}
            />
            <button
              type="button"
              style={buttonStyle}
              disabled={!newSubName || createSubMutation.isPending}
              onClick={() => createSubMutation.mutate()}
            >
              Add user
            </button>
          </div>
          <ul style={{ listStyle: "none", padding: 0 }}>
            {subsQuery.data?.map((s) => (
              <li key={s.id} style={{ ...rowStyle, flexWrap: "wrap", gap: 8 }}>
                <span>
                  {s.displayName}
                  {s.disabled ? " (disabled)" : ""}
                </span>
                <div style={btnRow}>
                  <button
                    type="button"
                    style={smallBtn}
                    onClick={() => patchSubMutation.mutate({ subId: s.id, disabled: !s.disabled })}
                  >
                    {s.disabled ? "Enable" : "Disable"}
                  </button>
                  <button type="button" style={smallBtn} onClick={() => copySubUrlMutation.mutate(s.id)}>
                    Copy sub URL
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
            pairId={selectedPair.id}
            cdnEnabled={selectedPair.config?.cdnFallback?.enabled}
            deliveryDomain={selectedPair.config?.cdnFallback?.deliveryDomain}
            originLockdown={selectedPair.config?.cdnFallback?.originLockdown}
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
const inputStyle: CSSProperties = { display: "block", width: "100%", marginTop: 4, padding: 8 };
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