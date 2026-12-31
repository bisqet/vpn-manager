import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from "react";
import { ApiError, apiFetch } from "../api/client";
import {
  fetchPanelTransferStatus,
  panelTransferStatusQueryKey,
} from "../api/panelTransfer";
import { withAppBase } from "../basePath";
import { attachTerminalRightClickCopyPaste } from "../lib/attachTerminalRightClickCopyPaste";
import { ReverseTunnelModal, type MgmtTunnelSummary } from "../components/ReverseTunnelModal";
import { HostNethealRow } from "../components/HostNethealRow";

export type ServerReachabilityStatus = "unknown" | "checking" | "online" | "unreachable";

export type VpnProfile = {
  id: number;
  label: string;
  host: string;
  sshPort: number;
  sshUser: string;
  sshAuthMethod?: "password" | "key";
  serverStatus: ServerReachabilityStatus;
  serverLatencyMs: number | null;
  serverStatusError: string | null;
  serverStatusCheckedAt: string | null;
  mgmtTunnel?: MgmtTunnelSummary | null;
  createdAt: string;
  updatedAt: string;
  networkEnvironment?: "auto" | "free" | "censored";
  countryCode?: string | null;
  networkEnvironmentUserSet?: boolean;
};

type CheckProfileResponse = {
  reachable: boolean;
  latencyMs?: number;
  checkedAt: string;
  error?: string;
  transport?: "direct" | "vless-reality" | "cdn";
  suggestReverseTunnel?: boolean;
  profile: VpnProfile;
};

type CheckAllProfilesResponse = {
  results: Array<{
    profileId: number;
    reachable: boolean;
    latencyMs?: number;
    checkedAt: string;
    error?: string;
  }>;
  profiles: VpnProfile[];
};

type SshAuthMethodForm = "password" | "key";

type ProfileFormValues = {
  label: string;
  host: string;
  sshPort: string;
  sshUser: string;
  sshAuthMethod: SshAuthMethodForm;
  sshPassword: string;
  sshPrivateKey: string;
  sshKeyPassphrase: string;
  networkEnvironment: "auto" | "free" | "censored";
};

type ValidatedProfilePayload = {
  label: string;
  host: string;
  sshPort: number;
  sshUser: string;
  sshPassword?: string;
  sshPrivateKey?: string;
  sshKeyPassphrase?: string;
  networkEnvironment: "auto" | "free" | "censored";
};

type ModalState =
  | {
      mode: "create";
    }
  | {
      mode: "edit";
      profile: VpnProfile;
    };

const PROFILE_IN_USE_ERROR = "Profile is in use by one or more chain hops";

function fetchProfiles() {
  return apiFetch<VpnProfile[]>("/api/profiles");
}

function createProfile(payload: ValidatedProfilePayload & { sshPassword?: string; sshPrivateKey?: string }) {
  return apiFetch<VpnProfile>("/api/profiles", {
    method: "POST",
    body: payload,
  });
}

function updateProfile(
  id: number,
  payload: {
    label?: string;
    host?: string;
    sshPort?: number;
    sshUser?: string;
    sshPassword?: string;
    networkEnvironment?: "auto" | "free" | "censored";
  },
) {
  return apiFetch<VpnProfile>(`/api/profiles/${id}`, {
    method: "PATCH",
    body: payload,
  });
}

function deleteProfile(id: number, options?: { force?: boolean }) {
  const qs = options?.force ? "?force=true" : "";
  return apiFetch<{ ok: true }>(`/api/profiles/${id}${qs}`, {
    method: "DELETE",
  });
}

type ClearServerResult = {
  ok: boolean;
  dryRun: boolean;
  result?: {
    profileId: number;
    label: string;
    host: string;
    ok: boolean;
    stoppedUnits: string[];
    removedPaths: string[];
    closedFirewall: string[];
    warnings: string[];
    error?: string;
  };
};

function clearServerProfile(id: number) {
  return apiFetch<ClearServerResult>(`/api/profiles/${id}/clear`, {
    method: "POST",
    body: { dryRun: false },
  });
}

function checkProfileStatus(id: number) {
  return apiFetch<CheckProfileResponse>(`/api/profiles/${id}/check`, {
    method: "POST",
  });
}

function checkAllProfileStatuses() {
  return apiFetch<CheckAllProfilesResponse>("/api/profiles/check-all", {
    method: "POST",
  });
}

function getInitialValues(modalState: ModalState): ProfileFormValues {
  if (modalState.mode === "edit") {
    return {
      label: modalState.profile.label,
      host: modalState.profile.host,
      sshPort: String(modalState.profile.sshPort),
      sshUser: modalState.profile.sshUser,
      sshAuthMethod: modalState.profile.sshAuthMethod ?? "password",
      sshPassword: "",
      sshPrivateKey: "",
      sshKeyPassphrase: "",
      networkEnvironment: modalState.profile.networkEnvironment ?? "auto",
    };
  }

  return {
    label: "",
    host: "",
    sshPort: "22",
    sshUser: "root",
    sshAuthMethod: "password",
    sshPassword: "",
    sshPrivateKey: "",
    sshKeyPassphrase: "",
    networkEnvironment: "auto",
  };
}

function getErrorMessage(error: unknown) {
  if (error instanceof ApiError) {
    return error.message;
  }

  if (error instanceof Error && error.message) {
    return error.message;
  }

  return "Request failed. Please try again.";
}

function validateFormValues(
  values: ProfileFormValues,
  mode: ModalState["mode"],
  storedAuthMethod?: SshAuthMethodForm,
): { error: string } | { payload: ValidatedProfilePayload } {
  const label = values.label.trim();
  const host = values.host.trim();
  const sshUser = values.sshUser.trim();
  const sshPortText = values.sshPort.trim();
  const sshPort = Number(sshPortText);

  if (!label) {
    return { error: "Label is required." };
  }

  if (!host) {
    return { error: "IP or Host is required." };
  }

  if (!/^[0-9]+$/.test(sshPortText) || !Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
    return { error: "SSH port must be a whole number between 1 and 65535." };
  }

  if (!sshUser) {
    return { error: "SSH user is required." };
  }

  if (mode === "create") {
    if (values.sshAuthMethod === "password" && !values.sshPassword) {
      return { error: "SSH password is required." };
    }
    if (values.sshAuthMethod === "key" && !values.sshPrivateKey.trim()) {
      return { error: "SSH private key is required." };
    }
  } else if (storedAuthMethod != null && values.sshAuthMethod !== storedAuthMethod) {
    if (values.sshAuthMethod === "password" && !values.sshPassword) {
      return { error: "Enter a new SSH password when switching from private key." };
    }
    if (values.sshAuthMethod === "key" && !values.sshPrivateKey.trim()) {
      return { error: "Enter a new private key when switching from password." };
    }
  } else if (values.sshAuthMethod === "password" && values.sshPassword) {
    /* optional update */
  } else if (values.sshAuthMethod === "key" && values.sshPrivateKey.trim()) {
    /* optional update */
  }

  const payload: ValidatedProfilePayload = {
    label,
    host,
    sshPort,
    sshUser,
    networkEnvironment: values.networkEnvironment,
  };

  if (values.sshAuthMethod === "password") {
    if (values.sshPassword) {
      payload.sshPassword = values.sshPassword;
    }
  } else {
    const key = values.sshPrivateKey.trim();
    if (key) {
      payload.sshPrivateKey = key;
      if (values.sshKeyPassphrase) {
        payload.sshKeyPassphrase = values.sshKeyPassphrase;
      }
    }
  }

  return { payload };
}

function hasValidationError(
  result: { error: string } | { payload: ValidatedProfilePayload },
): result is { error: string } {
  return "error" in result;
}

function formatCheckedAt(iso: string | null): string | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return null;
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return iso;
  }
}

function ServerStatusBadge({
  profile,
  isChecking,
}: {
  profile: VpnProfile;
  isChecking: boolean;
}) {
  const effectiveStatus: ServerReachabilityStatus = isChecking ? "checking" : profile.serverStatus;
  const checkedLabel = formatCheckedAt(profile.serverStatusCheckedAt);

  if (effectiveStatus === "checking") {
    return (
      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "4px" }}>
        <span style={statusCheckingStyle}>Checking…</span>
      </div>
    );
  }

  if (effectiveStatus === "online") {
    const tunnelTag =
      profile.mgmtTunnel?.enabled && profile.mgmtTunnel.mode === "vless-reality"
        ? " (Reality)"
        : profile.mgmtTunnel?.enabled && profile.mgmtTunnel.mode === "cdn-ws"
          ? " (CDN)"
          : "";
    const label =
      profile.serverLatencyMs != null
        ? `Online · ${profile.serverLatencyMs} ms${tunnelTag}`
        : `Online${tunnelTag}`;
    return (
      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "3px" }}>
        <span
          style={statusOnlineStyle}
          title={checkedLabel ? `SSH reachable · checked at ${checkedLabel}` : "SSH reachable"}
        >
          {label}
        </span>
        {checkedLabel ? <span style={statusMetaStyle}>Checked {checkedLabel}</span> : null}
      </div>
    );
  }

  if (effectiveStatus === "unreachable") {
    return (
      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "3px" }}>
        <span
          style={statusUnreachableStyle}
          title={profile.serverStatusError ?? "SSH connection failed"}
        >
          Unreachable
        </span>
        {profile.serverStatusError ? (
          <span
            style={statusErrorDetailStyle}
            title={profile.serverStatusError}
          >
            {profile.serverStatusError}
          </span>
        ) : null}
        {checkedLabel ? <span style={statusMetaStyle}>Checked {checkedLabel}</span> : null}
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "3px" }}>
      <span style={statusUnknownStyle}>Unknown</span>
    </div>
  );
}

type SshTerminalSheetProps = {
  profile: VpnProfile;
  onClose: () => void;
};

function SshTerminalSheet({ profile, onClose }: SshTerminalSheetProps) {
  const titleId = "ssh-sheet-title";
  const terminalContainerRef = useRef<HTMLDivElement>(null);
  const [sessionKey, setSessionKey] = useState(0);
  const [disconnected, setDisconnected] = useState(false);
  const [disconnectHint, setDisconnectHint] = useState<string | null>(null);

  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  useEffect(() => {
    function onKeyDown(e: globalThis.KeyboardEvent) {
      if (e.key === "Escape") {
        if (terminalContainerRef.current?.contains(e.target as Node)) {
          return;
        }
        onClose();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  useEffect(() => {
    const container = terminalContainerRef.current;
    if (!container) return;

    setDisconnected(false);
    setDisconnectHint(null);

    let cancelled = false;
    let ws: WebSocket | undefined;
    let terminal: Terminal | undefined;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    let resizeObserver: ResizeObserver | undefined;
    let detachRmb: (() => void) | undefined;

    void (async () => {
      const preRes = await fetch(withAppBase("/api/profiles/ssh-terminal/preflight"), {
        credentials: "include",
      });
      const preBody = (await preRes.json().catch(() => null)) as {
        sshTerminalEnabled?: boolean;
        error?: string;
      } | null;

      if (cancelled) return;

      if (!preRes.ok || !preBody) {
        const hint =
          preRes.status === 401
            ? "Sign in to use the browser SSH terminal."
            : typeof preBody?.error === "string"
              ? preBody.error
              : `Could not reach the API (HTTP ${preRes.status}). For dev, run the API on port 3000.`;
        setDisconnectHint(hint);
        setDisconnected(true);
        return;
      }

      if (!preBody.sshTerminalEnabled) {
        setDisconnectHint(
          "SSH is disabled on this server. Enable live SSH in Settings and try again.",
        );
        setDisconnected(true);
        return;
      }

      const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = `${wsProtocol}//${window.location.host}${withAppBase(`/api/profiles/${profile.id}/ssh`)}`;
      const socket = new WebSocket(wsUrl);
      ws = socket;
      socket.binaryType = "arraybuffer";

      const term = new Terminal({ cursorBlink: true });
      terminal = term;
      const fitAddon = new FitAddon();
      term.loadAddon(fitAddon);
      term.open(container);
      fitAddon.fit();
      detachRmb = attachTerminalRightClickCopyPaste(term, container);

      const encoder = new TextEncoder();
      term.onData((data) => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(encoder.encode(data));
        }
      });

      socket.onmessage = (event) => {
        if (typeof event.data === "string") {
          try {
            JSON.parse(event.data);
          } catch {
            // not a JSON control message — ignore
          }
        } else {
          term.write(new Uint8Array(event.data as ArrayBuffer));
        }
      };

      socket.onclose = (ev) => {
        if (ev.code !== 1000) {
          const reason = (ev.reason ?? "").trim();
          if (reason) {
            setDisconnectHint(
              ev.code === 1011
                ? `The API could not complete SSH to this server's host: ${reason}`
                : reason,
            );
          } else {
            setDisconnectHint(
              "Connection closed before the terminal started. Check Settings → Enable live SSH and verify the server is reachable.",
            );
          }
        }
        setDisconnected(true);
      };
      socket.onerror = () => {
        setDisconnectHint(
          "WebSocket error (often the API is down, live SSH is disabled, or the proxy is not upgrading WebSockets).",
        );
        setDisconnected(true);
      };

      term.onResize(({ cols, rows }) => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "resize", cols, rows }));
          }
        }, 100);
      });

      resizeObserver = new ResizeObserver(() => {
        fitAddon.fit();
      });
      resizeObserver.observe(container);
    })();

    return () => {
      cancelled = true;
      clearTimeout(resizeTimer);
      resizeObserver?.disconnect();
      detachRmb?.();
      ws?.close();
      terminal?.dispose();
    };
  }, [profile.id, sessionKey]);

  return (
    <div className="vm-modal-backdrop" style={sshBackdropStyle} role="presentation" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="vm-modal-dialog"
        style={sshSheetStyle}
        onClick={(event) => event.stopPropagation()}
      >
        <div style={sshSheetHeaderStyle}>
          <h3 id={titleId} style={sshSheetTitleStyle}>
            SSH — {profile.label}
          </h3>
          <button onClick={onClose} style={modalCloseButtonStyle} type="button">
            Close
          </button>
        </div>
        <div style={sshTerminalWrapperStyle}>
          <div ref={terminalContainerRef} style={sshXtermContainerStyle} />
          {disconnected ? (
            <div style={sshDisconnectedOverlayStyle}>
              <span>Disconnected</span>
              {disconnectHint ? (
                <p style={{ margin: "8px 0 0", maxWidth: "420px", fontSize: "13px", lineHeight: 1.45, opacity: 0.9 }}>
                  {disconnectHint}
                </p>
              ) : null}
              <button
                onClick={() => setSessionKey((k) => k + 1)}
                style={primaryButtonStyle}
                type="button"
              >
                Reconnect
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export default function VpnsPage() {
  const queryClient = useQueryClient();
  const [modalState, setModalState] = useState<ModalState | null>(null);
  const [formValues, setFormValues] = useState<ProfileFormValues>({
    label: "",
    host: "",
    sshPort: "22",
    sshUser: "root",
    sshAuthMethod: "password",
    sshPassword: "",
    sshPrivateKey: "",
    sshKeyPassphrase: "",
    networkEnvironment: "auto",
  });
  const [formError, setFormError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [checkingIds, setCheckingIds] = useState<Record<number, boolean>>({});
  const [sshProfile, setSshProfile] = useState<VpnProfile | null>(null);
  const [clearTarget, setClearTarget] = useState<VpnProfile | null>(null);
  const [clearBanner, setClearBanner] = useState<{
    label: string;
    stoppedUnits: string[];
    removedPaths: string[];
    closedFirewall: string[];
    warnings: string[];
  } | null>(null);
  const [tunnelModal, setTunnelModal] = useState<{
    profile: VpnProfile;
    triggeredByFailure: boolean;
  } | null>(null);
  const autoCheckedRef = useRef(false);

  const profilesQuery = useQuery({
    queryKey: ["profiles"],
    queryFn: fetchProfiles,
  });

  const panelTransferStatusQuery = useQuery({
    queryKey: panelTransferStatusQueryKey,
    queryFn: fetchPanelTransferStatus,
  });

  const standbyPanelUrlByProfileId = useMemo(() => {
    const map = new Map<number, string>();
    for (const mirror of panelTransferStatusQuery.data?.standbyMirrors ?? []) {
      const url = mirror.panelUrl?.trim();
      if (url) {
        map.set(mirror.targetProfileId, url);
      }
    }
    return map;
  }, [panelTransferStatusQuery.data?.standbyMirrors]);

  const createMutation = useMutation({
    mutationFn: createProfile,
    onSuccess: async (created) => {
      await queryClient.invalidateQueries({ queryKey: ["profiles"] });
      setModalState(null);
      setFormError(null);
      setActionError(null);
      void handleCheckOne(created);
    },
    onError: (error) => {
      setFormError(getErrorMessage(error));
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: Parameters<typeof updateProfile>[1] }) =>
      updateProfile(id, payload),
    onSuccess: async (updated) => {
      await queryClient.invalidateQueries({ queryKey: ["profiles"] });
      setModalState(null);
      setFormError(null);
      setActionError(null);
      if (updated.serverStatus === "unknown") {
        void handleCheckOne(updated);
      }
    },
    onError: (error) => {
      setFormError(getErrorMessage(error));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: ({ id, force }: { id: number; force?: boolean }) => deleteProfile(id, { force }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["profiles"] });
      await queryClient.invalidateQueries({ queryKey: ["chains"] });
      setActionError(null);
    },
    onError: (error) => {
      setActionError(getErrorMessage(error));
    },
    onSettled: () => {
      setDeletingId(null);
    },
  });

  const clearServerMutation = useMutation({
    mutationFn: (profile: VpnProfile) => clearServerProfile(profile.id),
    onSuccess: async (data, profile) => {
      setClearTarget(null);
      setActionError(null);
      setClearBanner({
        label: profile.label,
        stoppedUnits: data.result?.stoppedUnits ?? [],
        removedPaths: data.result?.removedPaths ?? [],
        closedFirewall: data.result?.closedFirewall ?? [],
        warnings: data.result?.warnings ?? [],
      });
      await queryClient.invalidateQueries({ queryKey: ["profiles"] });
    },
    onError: (error) => {
      setClearTarget(null);
      setActionError(getErrorMessage(error));
    },
  });

    const checkAllMutation = useMutation({
    mutationFn: checkAllProfileStatuses,
    onSuccess: (data) => {
      queryClient.setQueryData(["profiles"], data.profiles);
      setActionError(null);
    },
    onError: (error) => {
      setActionError(getErrorMessage(error));
    },
  });

  useEffect(() => {
    if (!modalState) {
      return;
    }

    setFormValues(getInitialValues(modalState));
    setFormError(null);
  }, [modalState]);

  useEffect(() => {
    const profiles = profilesQuery.data;
    if (autoCheckedRef.current || !profiles || profiles.length === 0) {
      return;
    }
    const hasUnknown = profiles.some((p) => p.serverStatus === "unknown");
    if (hasUnknown) {
      autoCheckedRef.current = true;
      checkAllMutation.mutate();
    } else {
      autoCheckedRef.current = true;
    }
  }, [profilesQuery.data, checkAllMutation]);

  const isSaving = createMutation.isPending || updateMutation.isPending;

  async function handleCheckOne(profile: VpnProfile) {
    setActionError(null);
    setCheckingIds((prev) => ({ ...prev, [profile.id]: true }));
    try {
      const res = await checkProfileStatus(profile.id);
      queryClient.setQueryData<VpnProfile[]>(["profiles"], (prev) =>
        prev ? prev.map((item) => (item.id === res.profile.id ? res.profile : item)) : [res.profile],
      );
      if (!res.reachable && res.suggestReverseTunnel) {
        setTunnelModal({ profile: res.profile, triggeredByFailure: true });
      }
    } catch (error) {
      setActionError(getErrorMessage(error));
    } finally {
      setCheckingIds((prev) => {
        const next = { ...prev };
        delete next[profile.id];
        return next;
      });
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!modalState) {
      return;
    }

    const storedAuthMethod =
      modalState.mode === "edit" ? modalState.profile.sshAuthMethod ?? "password" : undefined;
    const validated = validateFormValues(formValues, modalState.mode, storedAuthMethod);
    if (hasValidationError(validated)) {
      setFormError(validated.error);
      return;
    }

    setFormError(null);

    if (modalState.mode === "create") {
      await createMutation.mutateAsync(validated.payload);
      return;
    }

    await updateMutation.mutateAsync({
      id: modalState.profile.id,
      payload: validated.payload,
    });
  }

  async function handleDelete(profile: VpnProfile) {
    const confirmed = window.confirm(`Delete server "${profile.label}"?`);
    if (!confirmed) {
      return;
    }

    setActionError(null);
    setDeletingId(profile.id);
    try {
      await deleteMutation.mutateAsync({ id: profile.id });
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.message === PROFILE_IN_USE_ERROR) {
        const forceConfirmed = window.confirm(
          `"${profile.label}" is used in one or more chains. Remove it from those chains (deleting any chain that becomes empty) and delete the server?`,
        );
        if (!forceConfirmed) {
          return;
        }
        setActionError(null);
        setDeletingId(profile.id);
        await deleteMutation.mutateAsync({ id: profile.id, force: true });
      }
    }
  }

  const profiles = profilesQuery.data ?? [];
  const modalTitle = modalState?.mode === "edit" ? "Edit server" : "Add server";
  const saveLabel = isSaving
    ? "Saving..."
    : modalState?.mode === "edit"
      ? "Save changes"
      : "Create server";

  return (
    <>
      <section className="vm-card" style={cardStyle}>
        <div className="vm-page-header" style={headerRowStyle}>
          <div>
            <div style={eyebrowStyle}>Servers</div>
            <h2 style={pageTitleStyle}>VPS servers</h2>
            <p style={helperTextStyle}>
              Add your SSH servers here, check connectivity, then assemble 1-hop or 2-hop chains in Chains.
            </p>
          </div>
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            <button
              disabled={profiles.length === 0 || checkAllMutation.isPending}
              onClick={() => checkAllMutation.mutate()}
              style={secondaryButtonStyle}
              type="button"
            >
              {checkAllMutation.isPending ? "Checking…" : "Check all"}
            </button>
            <button
              onClick={() => {
                setActionError(null);
                setModalState({ mode: "create" });
              }}
              style={primaryButtonStyle}
              type="button"
            >
              Add server
            </button>
          </div>
        </div>

        {actionError ? <div style={errorBannerStyle}>{actionError}</div> : null}
        {clearBanner ? (
          <div style={clearSuccessBannerStyle} role="status">
            <div style={{ display: "flex", justifyContent: "space-between", gap: "12px", alignItems: "flex-start" }}>
              <div>
                <strong>Cleared server “{clearBanner.label}”</strong>
                <div style={{ marginTop: "4px", fontSize: "0.875rem" }}>
                  Stopped {clearBanner.stoppedUnits.length} unit(s), removed {clearBanner.removedPaths.length} path(s), closed {clearBanner.closedFirewall.length} firewall rule(s).
                </div>
                {clearBanner.warnings.length > 0 ? (
                  <div style={{ marginTop: "4px", fontSize: "0.8125rem", color: "#92400e" }}>
                    Warnings: {clearBanner.warnings.join(" · ")}
                  </div>
                ) : null}
              </div>
              <button
                onClick={() => setClearBanner(null)}
                style={secondaryButtonStyle}
                type="button"
              >
                Dismiss
              </button>
            </div>
          </div>
        ) : null}

        {profilesQuery.isPending ? (
          <p style={stateTextStyle}>Loading servers...</p>
        ) : profilesQuery.isError ? (
          <div style={errorBannerStyle}>{getErrorMessage(profilesQuery.error)}</div>
        ) : profiles.length === 0 ? (
          <div style={emptyStateStyle}>
            <p style={emptyTitleStyle}>No servers yet</p>
            <p style={emptyBodyStyle}>
              Add your first VPS with SSH credentials to verify connectivity and use it in Chains.
            </p>
          </div>
        ) : (
          <>
            <div className="vm-desktop-only" style={tableWrapperStyle}>
              <table style={tableStyle}>
                <thead>
                  <tr>
                    <th style={tableHeadCellStyle}>Label</th>
                    <th style={tableHeadCellStyle}>Host</th>
                    <th style={tableHeadCellStyle}>SSH</th>
                    <th style={tableHeadCellStyle}>Status</th>
                    <th style={tableHeadCellStyle}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {profiles.map((profile) => {
                    const isChecking = Boolean(checkingIds[profile.id]) || checkAllMutation.isPending;
                    const deleteDisabled = deleteMutation.isPending && deletingId === profile.id;
                    const editDisabled = deleteDisabled || isSaving;
                    const standbyPanelUrl = standbyPanelUrlByProfileId.get(profile.id);

                    return (
                      <tr key={profile.id}>
                        <td style={tableBodyCellStyle}>
                          <span style={{ fontWeight: 600 }}>{profile.label}</span>
                          <HostNethealRow profileId={profile.id} />
                        </td>
                        <td style={tableBodyCellStyle}>
                          <code style={monoCodeStyle}>{profile.host}</code>
                        </td>
                        <td style={tableBodyCellStyle}>
                          <span style={sshInfoStyle}>
                            {profile.sshUser} · port {profile.sshPort}
                          </span>
                        </td>
                        <td style={tableBodyCellStyle}>
                          <ServerStatusBadge profile={profile} isChecking={isChecking} />
                        </td>
                        <td style={tableBodyCellStyle}>
                          <div style={actionRowStyle}>
                            <button
                              disabled={isChecking || editDisabled}
                              onClick={() => void handleCheckOne(profile)}
                              style={secondaryButtonStyle}
                              type="button"
                            >
                              {isChecking ? "Checking…" : "Check"}
                            </button>
                            {standbyPanelUrl ? (
                              <a
                                href={standbyPanelUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                style={secondaryLinkButtonStyle}
                              >
                                Go to standby panel
                              </a>
                            ) : null}
                            <button
                              disabled={editDisabled}
                              onClick={() =>
                                setTunnelModal({ profile, triggeredByFailure: false })
                              }
                              style={secondaryButtonStyle}
                              type="button"
                            >
                              {profile.mgmtTunnel?.enabled ? "Tunnel ✓" : "Reverse tunnel SSH"}
                            </button>
                            <button
                              disabled={editDisabled}
                              onClick={() => setSshProfile(profile)}
                              style={secondaryButtonStyle}
                              type="button"
                            >
                              SSH
                            </button>
                            <button
                              disabled={editDisabled}
                              onClick={() => {
                                setActionError(null);
                                setModalState({ mode: "edit", profile });
                              }}
                              style={secondaryButtonStyle}
                              type="button"
                            >
                              Edit
                            </button>
                            <button
                              disabled={editDisabled || clearServerMutation.isPending}
                              onClick={() => {
                                setActionError(null);
                                setClearTarget(profile);
                              }}
                              style={warningButtonStyle}
                              type="button"
                            >
                              Clear server
                            </button>
                            <button
                              disabled={deleteDisabled}
                              onClick={() => void handleDelete(profile)}
                              style={dangerButtonStyle}
                              type="button"
                            >
                              {deleteDisabled ? "Deleting..." : "Delete"}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="vm-vpn-mobile-cards" style={{ marginTop: "20px" }}>
              {profiles.map((profile) => {
                const isChecking = Boolean(checkingIds[profile.id]) || checkAllMutation.isPending;
                const deleteDisabled = deleteMutation.isPending && deletingId === profile.id;
                const editDisabled = deleteDisabled || isSaving;
                const standbyPanelUrl = standbyPanelUrlByProfileId.get(profile.id);

                return (
                  <article key={profile.id} className="vm-vpn-mobile-card">
                    <div className="vm-vpn-mobile-card-header">
                      <div style={{ minWidth: 0 }}>
                        <div className="vm-vpn-mobile-card-title">{profile.label}</div>
                        <div className="vm-vpn-mobile-card-host">{profile.host}</div>
                      </div>
                      <ServerStatusBadge profile={profile} isChecking={isChecking} />
                    </div>

                    <dl className="vm-vpn-mobile-card-details">
                      <dt>SSH port</dt>
                      <dd>{profile.sshPort}</dd>
                      <dt>SSH user</dt>
                      <dd>{profile.sshUser}</dd>
                    </dl>

                    <HostNethealRow profileId={profile.id} />

                    <div className="vm-vpn-mobile-card-actions">
                      <button
                        disabled={isChecking || editDisabled}
                        onClick={() => void handleCheckOne(profile)}
                        style={secondaryButtonStyle}
                        type="button"
                      >
                        {isChecking ? "Checking…" : "Check"}
                      </button>
                      {standbyPanelUrl ? (
                        <a
                          href={standbyPanelUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          style={secondaryLinkButtonStyle}
                        >
                          Go to standby panel
                        </a>
                      ) : null}
                      <button
                        disabled={editDisabled}
                        onClick={() => setTunnelModal({ profile, triggeredByFailure: false })}
                        style={secondaryButtonStyle}
                        type="button"
                      >
                        {profile.mgmtTunnel?.enabled ? "Tunnel ✓" : "Reverse tunnel SSH"}
                      </button>
                      <button
                        disabled={editDisabled}
                        onClick={() => setSshProfile(profile)}
                        style={secondaryButtonStyle}
                        type="button"
                      >
                        SSH
                      </button>
                      <button
                        disabled={editDisabled}
                        onClick={() => {
                          setActionError(null);
                          setModalState({ mode: "edit", profile });
                        }}
                        style={secondaryButtonStyle}
                        type="button"
                      >
                        Edit
                      </button>
                      <button
                        disabled={editDisabled || clearServerMutation.isPending}
                        onClick={() => {
                          setActionError(null);
                          setClearTarget(profile);
                        }}
                        style={warningButtonStyle}
                        type="button"
                      >
                        Clear server
                      </button>
                      <button
                        disabled={deleteDisabled}
                        onClick={() => void handleDelete(profile)}
                        style={dangerButtonStyle}
                        type="button"
                      >
                        {deleteDisabled ? "Deleting..." : "Delete"}
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          </>
        )}
      </section>

      {modalState ? (
        <div className="vm-modal-backdrop" role="dialog" aria-modal="true" style={modalBackdropStyle}>
          <section className="vm-modal-dialog" style={modalCardStyle}>
            <div style={modalHeaderStyle}>
              <div>
                <div style={eyebrowStyle}>{modalState.mode === "edit" ? "Update server" : "New server"}</div>
                <h3 style={modalTitleStyle}>{modalTitle}</h3>
              </div>
              <button
                aria-label="Close server modal"
                disabled={isSaving}
                onClick={() => setModalState(null)}
                style={modalCloseButtonStyle}
                type="button"
              >
                Close
              </button>
            </div>

            <form onSubmit={(event) => void handleSubmit(event)} style={formStyle}>
              <label style={labelStyle}>
                Label
                <input
                  autoFocus
                  onChange={(event) =>
                    setFormValues((current) => ({ ...current, label: event.target.value }))
                  }
                  style={inputStyle}
                  value={formValues.label}
                />
              </label>

              <label style={labelStyle}>
                IP or Host
                <input
                  onChange={(event) =>
                    setFormValues((current) => ({ ...current, host: event.target.value }))
                  }
                  style={inputStyle}
                  value={formValues.host}
                />
              </label>

              <div className="vm-grid-2" style={formRowStyle}>
                <label style={labelStyle}>
                  SSH port
                  <input
                    inputMode="numeric"
                    onChange={(event) =>
                      setFormValues((current) => ({ ...current, sshPort: event.target.value }))
                    }
                    style={inputStyle}
                    value={formValues.sshPort}
                  />
                </label>

                <label style={labelStyle}>
                  SSH user
                  <input
                    onChange={(event) =>
                      setFormValues((current) => ({ ...current, sshUser: event.target.value }))
                    }
                    style={inputStyle}
                    value={formValues.sshUser}
                  />
                </label>
              </div>

              <label style={labelStyle}>
                SSH authentication
                <select
                  style={inputStyle}
                  value={formValues.sshAuthMethod}
                  onChange={(event) =>
                    setFormValues((current) => ({
                      ...current,
                      sshAuthMethod: event.target.value as SshAuthMethodForm,
                      sshPassword: "",
                      sshPrivateKey: "",
                      sshKeyPassphrase: "",
                    }))
                  }
                >
                  <option value="password">Password</option>
                  <option value="key">Private key</option>
                </select>
              </label>

              {formValues.sshAuthMethod === "password" ? (
                <label style={labelStyle}>
                  SSH password {modalState.mode === "edit" ? "(leave blank to keep)" : ""}
                  <input
                    onChange={(event) =>
                      setFormValues((current) => ({ ...current, sshPassword: event.target.value }))
                    }
                    style={inputStyle}
                    type="password"
                    autoComplete="off"
                    value={formValues.sshPassword}
                  />
                </label>
              ) : (
                <>
                  <label style={labelStyle}>
                    Private key {modalState.mode === "edit" ? "(leave blank to keep)" : ""}
                    <textarea
                      onChange={(event) =>
                        setFormValues((current) => ({ ...current, sshPrivateKey: event.target.value }))
                      }
                      style={{ ...inputStyle, minHeight: "7rem", fontFamily: "monospace", resize: "vertical" }}
                      spellCheck={false}
                      value={formValues.sshPrivateKey}
                    />
                  </label>
                  <label style={labelStyle}>
                    Key passphrase (optional)
                    <input
                      onChange={(event) =>
                        setFormValues((current) => ({ ...current, sshKeyPassphrase: event.target.value }))
                      }
                      style={inputStyle}
                      type="password"
                      autoComplete="off"
                      value={formValues.sshKeyPassphrase}
                    />
                  </label>
                </>
              )}

              <label style={labelStyle}>
                Backbone network
                <select
                  style={inputStyle}
                  value={formValues.networkEnvironment}
                  onChange={(event) =>
                    setFormValues((current) => ({
                      ...current,
                      networkEnvironment: event.target.value as ProfileFormValues["networkEnvironment"],
                    }))
                  }
                >
                  <option value="auto">Auto (censored countries → Censored)</option>
                  <option value="free">Free internet</option>
                  <option value="censored">Censored</option>
                </select>
                <span style={{ fontSize: "0.85rem", color: "var(--muted, #6b7280)" }}>
                  Auto assigns Censored for RU/CN/IR and other censored regions when GeoIP detects them.
                </span>
              </label>

              {formError ? <div style={errorStyle}>{formError}</div> : null}

              <div style={modalActionsStyle}>
                <button disabled={isSaving} onClick={() => setModalState(null)} style={ghostButtonStyle} type="button">
                  Cancel
                </button>
                <button disabled={isSaving} style={primaryButtonStyle} type="submit">
                  {saveLabel}
                </button>
              </div>
            </form>
          </section>
        </div>
      ) : null}

      {clearTarget ? (
        <div className="vm-modal-backdrop" role="presentation" style={modalBackdropStyle}>
          <section
            aria-labelledby="clear-server-modal-title"
            aria-modal="true"
            className="vm-modal-dialog"
            role="dialog"
            style={modalCardStyle}
          >
            <div style={modalHeaderStyle}>
              <div>
                <div style={{ ...eyebrowStyle, color: "#b91c1c" }}>Destructive server cleanup</div>
                <h3 id="clear-server-modal-title" style={modalTitleStyle}>
                  Clear server “{clearTarget.label}”?
                </h3>
              </div>
              <button
                aria-label="Close clear server warning"
                disabled={clearServerMutation.isPending}
                onClick={() => setClearTarget(null)}
                style={modalCloseButtonStyle}
                type="button"
              >
                ×
              </button>
            </div>

            <div style={clearWarningCalloutStyle}>
              <strong>Warning:</strong> Active VPN connections on{" "}
              <code style={monoCodeStyle}>{clearTarget.host}</code> will drop immediately.
            </div>

            <p style={{ margin: "12px 0 8px", fontSize: "0.9rem", color: "#374151" }}>
              This will stop and remove all <strong>vpn-manager</strong> artifacts installed on this host:
            </p>
            <ul style={clearArtifactListStyle}>
              <li>
                <strong>Systemd services &amp; timers:</strong> <code>vpn-relay</code>,{" "}
                <code>vpn-relay-fw</code>, <code>vpn-ruexit-fw</code>, <code>vpn-backbone-watch</code>,{" "}
                <code>vpn-subs-*</code>, <code>test-hy2*</code>, <code>test-tuic</code>,{" "}
                <code>test-vless-vision</code>, <code>test-xray-exit</code>, <code>test-selfsteal</code>, and{" "}
                <code>vpn-manager</code>-managed <code>xray-cdn-*</code> units
              </li>
              <li>
                <strong>Configs, scripts &amp; subscriptions:</strong> <code>/etc/vpn-relay</code>,{" "}
                <code>/opt/vpn-manager/test-*</code>, <code>/var/lib/vpn-subs</code>, <code>/etc/vpn-subs</code>,{" "}
                <code>/usr/local/sbin/vpn-*</code>, and managed nginx snippets (<code>vpn-manager-*.conf</code>)
              </li>
              <li>
                <strong>Firewall rules:</strong> managed <code>nftables</code> tables (<code>ruexit_awg</code> /{" "}
                <code>vpn_ruexit</code>), relay <code>iptables</code> rules, and <code>vpn-manager</code>-tagged UFW
                rules (SSH port is never touched)
              </li>
            </ul>

            <p style={clearSafeNoteStyle}>
              Unrelated services — including system <code>nginx</code>, <code>vpn-manager.service</code> itself,
              manual <code>xray-cdn.service</code>, <code>cdn-quota-guard.timer</code>, and SSH — will NOT be touched.
            </p>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px", marginTop: "20px" }}>
              <button
                disabled={clearServerMutation.isPending}
                onClick={() => setClearTarget(null)}
                style={secondaryButtonStyle}
                type="button"
              >
                Cancel
              </button>
              <button
                disabled={clearServerMutation.isPending}
                onClick={() => clearServerMutation.mutate(clearTarget)}
                style={solidDangerButtonStyle}
                type="button"
              >
                {clearServerMutation.isPending ? "Clearing..." : "Clear server"}
              </button>
            </div>
          </section>
        </div>
      ) : null}

      {tunnelModal ? (
        <ReverseTunnelModal
          profile={tunnelModal.profile}
          triggeredByFailure={tunnelModal.triggeredByFailure}
          onClose={() => setTunnelModal(null)}
          onTunnelChanged={async () => {
            await queryClient.invalidateQueries({ queryKey: ["profiles"] });
          }}
          onTestConnection={async () => {
            const res = await checkProfileStatus(tunnelModal.profile.id);
            queryClient.setQueryData<VpnProfile[]>(["profiles"], (prev) =>
              prev
                ? prev.map((item) => (item.id === res.profile.id ? res.profile : item))
                : [res.profile],
            );
            setTunnelModal((cur) => (cur ? { ...cur, profile: res.profile } : null));
            return {
              reachable: res.reachable,
              latencyMs: res.latencyMs,
              error: res.error,
              transport: res.transport,
            };
          }}
        />
      ) : null}

      {sshProfile ? <SshTerminalSheet profile={sshProfile} onClose={() => setSshProfile(null)} /> : null}
    </>
  );
}

const cardStyle: CSSProperties = {
  padding: "24px",
  borderRadius: "16px",
  background: "#ffffff",
  boxShadow: "0 16px 40px rgba(15, 23, 42, 0.08)",
};

const headerRowStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "flex-start",
  gap: "16px",
};

const pageTitleStyle: CSSProperties = {
  margin: "8px 0 12px",
  fontSize: "1.75rem",
  color: "#111827",
};

const eyebrowStyle: CSSProperties = {
  fontSize: "0.75rem",
  fontWeight: 700,
  textTransform: "uppercase",
  letterSpacing: "0.08em",
  color: "#6b7280",
};

const helperTextStyle: CSSProperties = {
  margin: 0,
  color: "#4b5563",
  lineHeight: 1.5,
};

const tableWrapperStyle: CSSProperties = {
  marginTop: "24px",
  overflowX: "auto",
  border: "1px solid #e5e7eb",
  borderRadius: "14px",
};

const tableStyle: CSSProperties = {
  width: "100%",
  borderCollapse: "collapse",
};

const tableHeadCellStyle: CSSProperties = {
  padding: "14px 16px",
  textAlign: "left",
  fontSize: "0.875rem",
  color: "#374151",
  background: "#f9fafb",
  borderBottom: "1px solid #e5e7eb",
};

const tableBodyCellStyle: CSSProperties = {
  padding: "14px 16px",
  color: "#111827",
  borderBottom: "1px solid #e5e7eb",
  verticalAlign: "middle",
};

const monoCodeStyle: CSSProperties = {
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
  fontSize: "0.875rem",
  color: "#111827",
};

const sshInfoStyle: CSSProperties = {
  fontSize: "0.875rem",
  color: "#4b5563",
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
};

const actionRowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "8px",
};

const statusOnlineStyle: CSSProperties = {
  display: "inline-block",
  padding: "4px 10px",
  borderRadius: "999px",
  fontSize: "0.8125rem",
  fontWeight: 600,
  background: "#d1fae5",
  color: "#065f46",
  whiteSpace: "nowrap",
};

const statusUnreachableStyle: CSSProperties = {
  display: "inline-block",
  padding: "4px 10px",
  borderRadius: "999px",
  fontSize: "0.8125rem",
  fontWeight: 600,
  background: "#fee2e2",
  color: "#991b1b",
  whiteSpace: "nowrap",
};

const statusCheckingStyle: CSSProperties = {
  display: "inline-block",
  padding: "4px 10px",
  borderRadius: "999px",
  fontSize: "0.8125rem",
  fontWeight: 600,
  background: "#fef3c7",
  color: "#92400e",
  whiteSpace: "nowrap",
};

const statusUnknownStyle: CSSProperties = {
  display: "inline-block",
  padding: "4px 10px",
  borderRadius: "999px",
  fontSize: "0.8125rem",
  fontWeight: 600,
  background: "#f3f4f6",
  color: "#4b5563",
  whiteSpace: "nowrap",
};

const statusMetaStyle: CSSProperties = {
  fontSize: "0.75rem",
  color: "#6b7280",
};

const statusErrorDetailStyle: CSSProperties = {
  fontSize: "0.75rem",
  color: "#b91c1c",
  maxWidth: "240px",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const primaryButtonStyle: CSSProperties = {
  padding: "10px 16px",
  border: "none",
  borderRadius: "10px",
  background: "#111827",
  color: "#ffffff",
  fontWeight: 600,
  cursor: "pointer",
};

const secondaryButtonStyle: CSSProperties = {
  padding: "8px 12px",
  border: "1px solid #d1d5db",
  borderRadius: "10px",
  background: "#ffffff",
  color: "#111827",
  fontWeight: 600,
  cursor: "pointer",
};

const secondaryLinkButtonStyle: CSSProperties = {
  ...secondaryButtonStyle,
  display: "inline-block",
  textDecoration: "none",
  lineHeight: 1.25,
};

const dangerButtonStyle: CSSProperties = {
  padding: "8px 12px",
  border: "1px solid #fecaca",
  borderRadius: "10px",
  background: "#fef2f2",
  color: "#b91c1c",
  fontWeight: 600,
  cursor: "pointer",
};

const ghostButtonStyle: CSSProperties = {
  padding: "10px 14px",
  border: "1px solid #d1d5db",
  borderRadius: "10px",
  background: "#ffffff",
  color: "#374151",
  fontWeight: 600,
  cursor: "pointer",
};

const stateTextStyle: CSSProperties = {
  marginTop: "24px",
  color: "#4b5563",
};

const emptyStateStyle: CSSProperties = {
  marginTop: "24px",
  padding: "28px",
  borderRadius: "14px",
  border: "1px dashed #d1d5db",
  background: "#f9fafb",
};

const emptyTitleStyle: CSSProperties = {
  margin: "0 0 6px",
  fontWeight: 600,
  color: "#111827",
};

const emptyBodyStyle: CSSProperties = {
  margin: 0,
  color: "#4b5563",
};

const errorBannerStyle: CSSProperties = {
  marginTop: "20px",
  padding: "12px 14px",
  borderRadius: "10px",
  background: "#fef2f2",
  border: "1px solid #fecaca",
  color: "#b91c1c",
  fontSize: "0.9375rem",
};

const modalBackdropStyle: CSSProperties = {
  position: "fixed",
  inset: 0,
  display: "grid",
  placeItems: "center",
  padding: "24px",
  background: "rgba(15, 23, 42, 0.45)",
  zIndex: 40,
};

const modalCardStyle: CSSProperties = {
  width: "100%",
  maxWidth: "520px",
  padding: "24px",
  borderRadius: "16px",
  background: "#ffffff",
  boxShadow: "0 24px 64px rgba(15, 23, 42, 0.2)",
};

const modalHeaderStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "flex-start",
  gap: "12px",
  marginBottom: "20px",
};

const modalTitleStyle: CSSProperties = {
  margin: "6px 0 0",
  fontSize: "1.375rem",
  color: "#111827",
};

const modalCloseButtonStyle: CSSProperties = {
  padding: "8px 12px",
  border: "1px solid #d1d5db",
  borderRadius: "10px",
  background: "#ffffff",
  color: "#374151",
  cursor: "pointer",
};

const formStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "14px",
};

const formRowStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "1fr 1fr",
  gap: "12px",
};

const labelStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "6px",
  fontSize: "0.875rem",
  fontWeight: 600,
  color: "#374151",
};

const inputStyle: CSSProperties = {
  padding: "10px 12px",
  borderRadius: "10px",
  border: "1px solid #d1d5db",
  fontSize: "0.95rem",
  color: "#111827",
};

const errorStyle: CSSProperties = {
  padding: "10px 12px",
  borderRadius: "10px",
  background: "#fef2f2",
  color: "#b91c1c",
  fontSize: "0.875rem",
};

const modalActionsStyle: CSSProperties = {
  display: "flex",
  justifyContent: "flex-end",
  gap: "10px",
  marginTop: "8px",
};

const sshBackdropStyle: CSSProperties = {
  position: "fixed",
  inset: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: "24px",
  background: "rgba(15, 23, 42, 0.55)",
  zIndex: 50,
};

const sshSheetStyle: CSSProperties = {
  width: "min(960px, 100%)",
  height: "min(640px, 85vh)",
  display: "flex",
  flexDirection: "column",
  borderRadius: "16px",
  background: "#0f172a",
  color: "#f8fafc",
  overflow: "hidden",
  boxShadow: "0 24px 64px rgba(15, 23, 42, 0.45)",
};

const sshSheetHeaderStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  padding: "14px 18px",
  borderBottom: "1px solid rgba(148, 163, 184, 0.2)",
  background: "#1e293b",
};

const sshSheetTitleStyle: CSSProperties = {
  margin: 0,
  fontSize: "1rem",
  fontWeight: 600,
  color: "#f8fafc",
};

const sshTerminalWrapperStyle: CSSProperties = {
  position: "relative",
  flex: 1,
  minHeight: 0,
  padding: "8px",
};

const sshXtermContainerStyle: CSSProperties = {
  width: "100%",
  height: "100%",
};

const sshDisconnectedOverlayStyle: CSSProperties = {
  position: "absolute",
  inset: 0,
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: "12px",
  background: "rgba(15, 23, 42, 0.85)",
  color: "#f8fafc",
  textAlign: "center",
  padding: "24px",
};

const warningButtonStyle: CSSProperties = {
  padding: "8px 12px",
  borderRadius: "10px",
  border: "1px solid #fdba74",
  background: "#fff7ed",
  color: "#c2410c",
  fontSize: "0.875rem",
  fontWeight: 600,
  cursor: "pointer",
};

const solidDangerButtonStyle: CSSProperties = {
  padding: "10px 16px",
  borderRadius: "10px",
  border: "1px solid #b91c1c",
  background: "#dc2626",
  color: "#ffffff",
  fontSize: "0.9rem",
  fontWeight: 600,
  cursor: "pointer",
};

const clearSuccessBannerStyle: CSSProperties = {
  marginTop: "16px",
  padding: "12px 14px",
  borderRadius: "12px",
  border: "1px solid #bbf7d0",
  background: "#f0fdf4",
  color: "#166534",
};

const clearWarningCalloutStyle: CSSProperties = {
  marginTop: "12px",
  padding: "10px 12px",
  borderRadius: "10px",
  border: "1px solid #fecaca",
  background: "#fef2f2",
  color: "#991b1b",
  fontSize: "0.875rem",
};

const clearArtifactListStyle: CSSProperties = {
  margin: "0 0 12px",
  paddingLeft: "20px",
  color: "#374151",
  fontSize: "0.85rem",
  lineHeight: 1.55,
  display: "grid",
  gap: "6px",
};

const clearSafeNoteStyle: CSSProperties = {
  margin: 0,
  padding: "10px 12px",
  borderRadius: "10px",
  background: "#f8fafc",
  border: "1px solid #e2e8f0",
  color: "#475569",
  fontSize: "0.825rem",
  lineHeight: 1.45,
};
