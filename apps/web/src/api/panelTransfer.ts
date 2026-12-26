import { apiFetch } from "./client";

export const panelTransferStatusQueryKey = ["panel-transfer", "status"] as const;

export type PanelTransferStatus = {
  instanceId: string;
  role: "primary" | "standby";
  epoch: number;
  standbySourceUrl: string | null;
  lastFencedAt: string | null;
  lastFencedReason: string | null;
  lastTransfer: {
    at: string;
    targetProfileId: number;
    targetHost: string;
    newPanelUrl: string;
    previousEpoch: number;
    newEpoch: number;
    targetInstanceId: string;
  } | null;
};

export type PreflightCheck = {
  id: string;
  label: string;
  status: "ok" | "warn" | "fail";
  detail: string;
};

export type PanelTransferPreflight = {
  ok: boolean;
  checks: PreflightCheck[];
  existingPanel: {
    detected: boolean;
    serviceActive: boolean | null;
    sqlitePresent: boolean;
    optDirPresent: boolean;
    remoteInstanceId: string | null;
    remoteRole: string | null;
    remoteEpoch: number | null;
  };
  recommendedPanelUrl: string;
  targetHost: string;
  targetPanelPort: number;
  warnings: string[];
  dnsReminders: string[];
};

export type TransferStep = {
  step: string;
  status: "ok" | "skipped" | "fail";
  detail: string;
  durationMs: number;
};

export function fetchPanelTransferStatus() {
  return apiFetch<PanelTransferStatus>("/api/panel-transfer/status");
}

export function postPanelTransferPreflight(body: {
  targetProfileId: number;
  targetPanelHost?: string;
  targetPanelPort?: number;
}) {
  return apiFetch<PanelTransferPreflight>("/api/panel-transfer/preflight", {
    method: "POST",
    body,
  });
}

export function postPanelTransferExecute(body: {
  targetProfileId: number;
  conflictStrategy?: "abort" | "backup_and_replace";
  targetPanelHost?: string;
  targetPanelPort?: number;
  retireSource?: boolean;
  updateMgmtTunnels?: boolean;
}) {
  return apiFetch<{
    ok: true;
    newPanelUrl: string;
    dnsReminders: string[];
    steps: TransferStep[];
    preflight: PanelTransferPreflight;
  }>("/api/panel-transfer/execute", {
    method: "POST",
    body,
  });
}

export function postPanelTransferPromote(body?: { instanceId?: string }) {
  return apiFetch<PanelTransferStatus & { stampResults: unknown[]; previousEpoch: number }>(
    "/api/panel-transfer/promote",
    {
      method: "POST",
      body: body ?? {},
    },
  );
}