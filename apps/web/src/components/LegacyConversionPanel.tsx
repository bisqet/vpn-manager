import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type CSSProperties } from "react";
import { ApiError, apiFetch } from "../api/client";

type ConversionStatus = {
  active: boolean;
  state: "committed" | "staged" | "switched" | "done" | null;
  reuseLegacyTier2Vhost: boolean;
  blocksStandardApply: boolean;
};

type Props = {
  relayPairId: number;
  /** Legacy tiered pair: applied at least once and no isolated allocation yet. */
  legacyEligible: boolean;
  /** Poll conversion status only when eligible or conversion may be in progress. */
  conversionStatusEnabled: boolean;
  onUpdated: () => void | Promise<void>;
};

function errMsg(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) return e.message;
  return "Request failed";
}

const boxStyle: CSSProperties = {
  marginTop: "12px",
  padding: "12px",
  borderRadius: "8px",
  border: "1px solid #e5e7eb",
  background: "#f9fafb",
};

export function LegacyConversionPanel({
  relayPairId,
  legacyEligible,
  conversionStatusEnabled,
  onUpdated,
}: Props) {
  const queryClient = useQueryClient();
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dryRunPreview, setDryRunPreview] = useState<string | null>(null);

  const statusQuery = useQuery({
    queryKey: ["legacy-conversion", relayPairId],
    queryFn: () =>
      apiFetch<{ conversion: ConversionStatus }>(`/api/relay-pairs/${relayPairId}/convert-to-isolated/status`),
    enabled: relayPairId != null && conversionStatusEnabled,
  });

  const conversion = statusQuery.data?.conversion;
  const show = legacyEligible || Boolean(conversion?.active);

  const invalidate = async () => {
    await queryClient.invalidateQueries({ queryKey: ["legacy-conversion", relayPairId] });
    await onUpdated();
  };

  const dryRun = useMutation({
    mutationFn: () =>
      apiFetch<{ preview: unknown }>(`/api/relay-pairs/${relayPairId}/convert-to-isolated?dryRun=1`, {
        method: "POST",
      }),
    onSuccess: (res) => {
      setError(null);
      setMessage("Dry-run complete (nothing written).");
      setDryRunPreview(JSON.stringify(res.preview, null, 2));
    },
    onError: (e) => setError(errMsg(e)),
  });

  const commit = useMutation({
    mutationFn: () => apiFetch(`/api/relay-pairs/${relayPairId}/convert-to-isolated`, { method: "POST" }),
    onSuccess: async () => {
      setMessage("Conversion committed (database only).");
      setDryRunPreview(null);
      await invalidate();
    },
    onError: (e) => setError(errMsg(e)),
  });

  const stage = useMutation({
    mutationFn: () => apiFetch(`/api/relay-pairs/${relayPairId}/convert-to-isolated/stage`, { method: "POST" }),
    onSuccess: async () => {
      setMessage("Stage apply finished (parallel isolated stack).");
      await invalidate();
    },
    onError: (e) => setError(errMsg(e)),
  });

  const switchSub = useMutation({
    mutationFn: () =>
      apiFetch(`/api/relay-pairs/${relayPairId}/convert-to-isolated/switch-subscription`, { method: "POST" }),
    onSuccess: async () => {
      setMessage("Subscription switched to isolated ports.");
      await invalidate();
    },
    onError: (e) => setError(errMsg(e)),
  });

  const cleanup = useMutation({
    mutationFn: (force: boolean) =>
      apiFetch(`/api/relay-pairs/${relayPairId}/convert-to-isolated/cleanup${force ? "?force=1" : ""}`, {
        method: "POST",
      }),
    onSuccess: async () => {
      setMessage("Legacy units stopped (scoped cleanup).");
      await invalidate();
    },
    onError: (e) => setError(errMsg(e)),
  });

  const rollback = useMutation({
    mutationFn: () => apiFetch(`/api/relay-pairs/${relayPairId}/convert-to-isolated/rollback`, { method: "POST" }),
    onSuccess: async () => {
      setMessage("Conversion rolled back.");
      setDryRunPreview(null);
      await invalidate();
    },
    onError: (e) => setError(errMsg(e)),
  });

  const busy =
    dryRun.isPending ||
    commit.isPending ||
    stage.isPending ||
    switchSub.isPending ||
    cleanup.isPending ||
    rollback.isPending;

  const state = conversion?.state ?? null;

  if (!show) return null;

  return (
    <div style={boxStyle} data-testid="legacy-conversion-panel">
      <div style={{ fontWeight: 600, fontSize: "13px", marginBottom: "6px" }}>Legacy → isolated conversion</div>
      <p style={{ margin: "0 0 8px", fontSize: "12px", color: "#4b5563", lineHeight: 1.45 }}>
        Operator-driven migration only — no step runs automatically. Tier2 reuses the existing :2083 vhost; exit
        nginx is not modified.
        {state ? ` State: ${state}.` : ""}
      </p>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
        <button type="button" disabled={busy || Boolean(state)} onClick={() => dryRun.mutate()}>
          Dry-run
        </button>
        <button type="button" disabled={busy || Boolean(state)} onClick={() => commit.mutate()}>
          Commit (DB)
        </button>
        <button type="button" disabled={busy || state !== "committed"} onClick={() => stage.mutate()}>
          Stage apply
        </button>
        <button type="button" disabled={busy || state !== "staged"} onClick={() => switchSub.mutate()}>
          Switch subscription
        </button>
        <button type="button" disabled={busy || state !== "switched"} onClick={() => cleanup.mutate(false)}>
          Legacy cleanup (24h soak)
        </button>
        <button type="button" disabled={busy || state !== "switched"} onClick={() => cleanup.mutate(true)}>
          Cleanup (force)
        </button>
        <button type="button" disabled={busy || !state} onClick={() => rollback.mutate()}>
          Rollback
        </button>
      </div>
      {message ? (
        <p style={{ fontSize: "12px", color: "#065f46", margin: "8px 0 0" }}>{message}</p>
      ) : null}
      {error ? <p style={{ fontSize: "12px", color: "#b91c1c", margin: "8px 0 0" }}>{error}</p> : null}
      {dryRunPreview ? (
        <pre
          style={{
            marginTop: "8px",
            fontSize: "10px",
            maxHeight: "200px",
            overflow: "auto",
            background: "#fff",
            padding: "8px",
            border: "1px solid #e5e7eb",
          }}
        >
          {dryRunPreview}
        </pre>
      ) : null}
    </div>
  );
}