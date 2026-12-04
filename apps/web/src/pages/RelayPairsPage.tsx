import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type CSSProperties } from "react";
import { apiFetch } from "../api/client";

type RelayPair = {
  id: number;
  name: string;
  entryProfileId: number;
  exitProfileId: number;
  applyStatus: string;
  backboneActive: string | null;
  health: { detail: string | null };
};

export default function RelayPairsPage() {
  const qc = useQueryClient();
  const [entryProfileId, setEntryProfileId] = useState("1");
  const [exitProfileId, setExitProfileId] = useState("2");
  const [entryIpv4, setEntryIpv4] = useState("");
  const [exitIpv4, setExitIpv4] = useState("");

  const listQuery = useQuery({
    queryKey: ["relay-pairs"],
    queryFn: async () => {
      const res = await apiFetch<{ relayPairs: RelayPair[] }>("/relay-pairs");
      return res.relayPairs;
    },
  });

  const createMutation = useMutation({
    mutationFn: async () => {
      return apiFetch<{ relayPair: RelayPair }>("/relay-pairs", {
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
    onSuccess: () => qc.invalidateQueries({ queryKey: ["relay-pairs"] }),
  });

  const applyMutation = useMutation({
    mutationFn: (id: number) =>
      apiFetch(`/relay-pairs/${id}/apply`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["relay-pairs"] }),
  });

  return (
    <div>
      <h1 style={{ marginTop: 0 }}>Entry → exit relays</h1>
      <p style={{ color: "#4b5563", maxWidth: 640 }}>
        Provision rathole + WireGuard backbone pairs (RU entry, remote exit). See{" "}
        <code>docs/relay-topology.md</code> for adoption steps.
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
                <strong>{p.name}</strong> — {p.applyStatus}
                {p.backboneActive ? ` (backbone ${p.backboneActive})` : ""}
              </div>
              <button type="button" style={buttonStyle} onClick={() => applyMutation.mutate(p.id)}>
                Apply
              </button>
            </li>
          ))}
        </ul>
      </section>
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
const rowStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  padding: "12px 0",
  borderBottom: "1px solid #e5e7eb",
};