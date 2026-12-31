import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type CSSProperties } from "react";
import { apiFetch } from "../api/client";

type HostNethealStatus = {
  timerActive: boolean;
  journalLines: string[];
  note?: string;
};

type HostNethealApplyResult = {
  ok: boolean;
  changedInterfacesFile: boolean;
  interfaces: string[];
  timerActive: boolean;
  log: string;
};

const rowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "8px",
  marginTop: "6px",
  fontSize: "0.8125rem",
  color: "#4b5563",
};

const labelStyle: CSSProperties = { fontWeight: 600, color: "#374151" };

const explainStyle: CSSProperties = {
  flex: "1 1 200px",
  minWidth: 0,
  fontSize: "0.75rem",
  color: "#6b7280",
};

function hostNethealStatusKey(profileId: number) {
  return ["host-netheal-status", profileId] as const;
}

export function HostNethealRow({ profileId }: { profileId: number }) {
  const queryClient = useQueryClient();
  const [actionError, setActionError] = useState<string | null>(null);

  const statusQuery = useQuery({
    queryKey: hostNethealStatusKey(profileId),
    queryFn: () =>
      apiFetch<HostNethealStatus>(`/api/servers/${profileId}/host-netheal/status`),
    staleTime: 30_000,
  });

  const applyMutation = useMutation({
    mutationFn: () =>
      apiFetch<HostNethealApplyResult>(`/api/servers/${profileId}/host-netheal/apply`, {
        method: "POST",
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: hostNethealStatusKey(profileId) });
    },
  });

  const timerActive = statusQuery.data?.timerActive === true;
  const statusLabel = statusQuery.isPending
    ? "Checking…"
    : statusQuery.isError
      ? "Status unknown"
      : timerActive
        ? "Timer active"
        : "Not installed";

  async function handleInstall() {
    setActionError(null);
    try {
      const result = await applyMutation.mutateAsync();
      if (!result.ok) {
        setActionError(result.log.slice(0, 500) || "Install failed");
      }
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Install failed");
    }
  }

  return (
    <div style={rowStyle}>
      <span style={labelStyle}>Network self-heal:</span>
      <span>{statusLabel}</span>
      <button
        type="button"
        disabled={applyMutation.isPending}
        onClick={() => void handleInstall()}
        style={{
          fontSize: "0.75rem",
          padding: "2px 8px",
          borderRadius: "6px",
          border: "1px solid #d1d5db",
          background: "#fff",
          cursor: applyMutation.isPending ? "wait" : "pointer",
        }}
      >
        {applyMutation.isPending ? "Installing…" : "Install / Reinstall"}
      </button>
      <span style={explainStyle}>
        Brings the network interface back up automatically if the provider replugs the virtual NIC.
      </span>
      {actionError ? (
        <span style={{ color: "#b91c1c", flex: "1 1 100%" }}>{actionError}</span>
      ) : null}
    </div>
  );
}