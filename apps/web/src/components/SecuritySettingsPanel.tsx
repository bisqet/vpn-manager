import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CSSProperties, FormEvent } from "react";
import { useEffect, useState } from "react";
import {
  ApiError,
  authQueryKey,
  disableTotp,
  enableTotp,
  fetchLoginAudit,
  patchSettings,
  regenerateWebBasePath,
  settingsQueryKey,
  setupTotp,
  updateCredentials,
  type AppSettingsDto,
  type LoginAuditEntry,
} from "../api/client";
import {
  buildCredentialsRequestBody,
  validateCredentialsForm,
} from "./credentialsForm";
import { getAppBaseHref } from "../basePath";

function getErrorMessage(error: unknown) {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Something went wrong.";
}

type Props = {
  settings: AppSettingsDto;
  currentUsername: string;
};

export default function SecuritySettingsPanel({ settings, currentUsername }: Props) {
  const queryClient = useQueryClient();
  const [webBasePath, setWebBasePath] = useState(settings.webBasePath);
  const [credentialCurrentPassword, setCredentialCurrentPassword] = useState("");
  const [credentialNewUsername, setCredentialNewUsername] = useState(currentUsername);
  const [credentialNewPassword, setCredentialNewPassword] = useState("");
  const [credentialConfirmPassword, setCredentialConfirmPassword] = useState("");
  const [credentialsError, setCredentialsError] = useState<string | null>(null);
  const [credentialsMessage, setCredentialsMessage] = useState<string | null>(null);
  const [ipAllowlist, setIpAllowlist] = useState(settings.ipAllowlist);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [totpSecret, setTotpSecret] = useState<string | null>(null);
  const [totpUri, setTotpUri] = useState<string | null>(null);
  const [totpCode, setTotpCode] = useState("");
  const [securityMessage, setSecurityMessage] = useState<string | null>(null);

  useEffect(() => {
    setWebBasePath(settings.webBasePath);
    setIpAllowlist(settings.ipAllowlist);
  }, [settings.webBasePath, settings.ipAllowlist]);

  useEffect(() => {
    setCredentialNewUsername(currentUsername);
  }, [currentUsername]);

  const auditQuery = useQuery({
    queryKey: ["settings", "login-audit"],
    queryFn: () => fetchLoginAudit(30),
  });

  const saveMutation = useMutation({
    mutationFn: () =>
      patchSettings({
        webBasePath: webBasePath.trim() === "" ? "" : webBasePath.trim(),
        ipAllowlist,
      }),
    onSuccess: () => {
      setSaveError(null);
      setSecurityMessage("Security settings saved.");
      void queryClient.invalidateQueries({ queryKey: settingsQueryKey });
    },
    onError: (e) => setSaveError(getErrorMessage(e)),
  });

  const regenerateMutation = useMutation({
    mutationFn: regenerateWebBasePath,
    onSuccess: (dto) => {
      setWebBasePath(dto.webBasePath);
      setSecurityMessage("New random path generated. Reload this page at the new URL after saving or deploying.");
      void queryClient.invalidateQueries({ queryKey: settingsQueryKey });
    },
    onError: (e) => setSaveError(getErrorMessage(e)),
  });

  const setupTotpMutation = useMutation({
    mutationFn: setupTotp,
    onSuccess: (r) => {
      setTotpSecret(r.secret);
      setTotpUri(r.otpauthUri);
      setSecurityMessage("Scan the secret in your authenticator app, then enter a code to enable 2FA.");
    },
    onError: (e) => setSaveError(getErrorMessage(e)),
  });

  const enableTotpMutation = useMutation({
    mutationFn: (code: string) => enableTotp(code),
    onSuccess: () => {
      setTotpSecret(null);
      setTotpUri(null);
      setTotpCode("");
      setSecurityMessage("Two-factor authentication is now enabled.");
      void queryClient.invalidateQueries({ queryKey: settingsQueryKey });
    },
    onError: (e) => setSaveError(getErrorMessage(e)),
  });

  const disableTotpMutation = useMutation({
    mutationFn: (code: string) => disableTotp(code),
    onSuccess: () => {
      setTotpCode("");
      setSecurityMessage("Two-factor authentication disabled.");
      void queryClient.invalidateQueries({ queryKey: settingsQueryKey });
    },
    onError: (e) => setSaveError(getErrorMessage(e)),
  });

  const credentialsMutation = useMutation({
    mutationFn: (fields: {
      currentPassword: string;
      newUsername: string;
      newPassword: string;
      confirmNewPassword: string;
    }) => updateCredentials(buildCredentialsRequestBody(fields, currentUsername)),
    onSuccess: (result) => {
      setCredentialsError(null);
      setCredentialCurrentPassword("");
      setCredentialNewPassword("");
      setCredentialConfirmPassword("");
      setCredentialNewUsername(result.user.username);
      setCredentialsMessage("Username and password updated. Other sessions were signed out.");
      void queryClient.setQueryData(authQueryKey, { user: result.user });
    },
    onError: (e) => setCredentialsError(getErrorMessage(e)),
  });

  const publicPath =
    webBasePath.trim() === "" ? "(site root — not recommended on the public internet)" : `/${webBasePath.trim()}/`;
  const effectiveUrl =
    webBasePath.trim() === ""
      ? `${window.location.origin}/`
      : `${window.location.origin}${getAppBaseHref()}`;

  function handleSecuritySubmit(e: FormEvent) {
    e.preventDefault();
    setSaveError(null);
    saveMutation.mutate();
  }

  function handleCredentialsSubmit(e: FormEvent) {
    e.preventDefault();
    setCredentialsError(null);
    setCredentialsMessage(null);
    const fields = {
      currentPassword: credentialCurrentPassword,
      newUsername: credentialNewUsername,
      newPassword: credentialNewPassword,
      confirmNewPassword: credentialConfirmPassword,
    };
    const validationError = validateCredentialsForm(fields, currentUsername);
    if (validationError) {
      setCredentialsError(validationError);
      return;
    }
    credentialsMutation.mutate(fields);
  }

  return (
    <section className="vm-card" style={cardStyle}>
      <h2 style={sectionTitleStyle}>Security</h2>
      <p style={mutedStyle}>
        Harden public deployments with a secret URL prefix (like 3x-ui), optional IP allowlist, TOTP 2FA, and login
        audit history.
      </p>

      <form onSubmit={handleCredentialsSubmit} style={formGridStyle}>
        <h3 style={subheadingStyle}>Change username &amp; password</h3>
        <p style={mutedStyle}>
          Confirm your current password to update login credentials. Other active sessions are signed out after a
          successful change.
        </p>
        <label style={labelStyle}>
          Current password
          <input
            type="password"
            name="currentPassword"
            autoComplete="current-password"
            value={credentialCurrentPassword}
            onChange={(ev) => setCredentialCurrentPassword(ev.target.value)}
            style={inputStyle}
          />
        </label>
        <label style={labelStyle}>
          New username
          <input
            type="text"
            name="newUsername"
            autoComplete="username"
            placeholder={currentUsername || "admin"}
            value={credentialNewUsername}
            onChange={(ev) => setCredentialNewUsername(ev.target.value)}
            style={inputStyle}
          />
        </label>
        <label style={labelStyle}>
          New password (optional if only changing username)
          <input
            type="password"
            name="newPassword"
            autoComplete="new-password"
            value={credentialNewPassword}
            onChange={(ev) => setCredentialNewPassword(ev.target.value)}
            style={inputStyle}
          />
        </label>
        <label style={labelStyle}>
          Confirm new password
          <input
            type="password"
            name="confirmNewPassword"
            autoComplete="new-password"
            value={credentialConfirmPassword}
            onChange={(ev) => setCredentialConfirmPassword(ev.target.value)}
            style={inputStyle}
          />
        </label>
        <button type="submit" style={primaryButtonStyle} disabled={credentialsMutation.isPending}>
          {credentialsMutation.isPending ? "Updating…" : "Update Credentials"}
        </button>
        {credentialsError ? <p style={errorStyle}>{credentialsError}</p> : null}
        {credentialsMessage ? <p style={okStyle}>{credentialsMessage}</p> : null}
      </form>

      <hr style={dividerStyle} />

      <form onSubmit={handleSecuritySubmit} style={formGridStyle}>
        <label style={labelStyle}>
          Secret web base path
          <input
            type="text"
            value={webBasePath}
            onChange={(ev) => setWebBasePath(ev.target.value)}
            placeholder="Leave empty for / (dev). Use random segment in production."
            style={inputStyle}
            autoComplete="off"
          />
        </label>
        <p style={mutedStyle}>
          Public path: <code>{publicPath}</code> — current URL base: <code>{effectiveUrl}</code>
        </p>
        <div style={rowStyle}>
          <button
            type="button"
            style={secondaryButtonStyle}
            disabled={regenerateMutation.isPending}
            onClick={() => {
              setSaveError(null);
              regenerateMutation.mutate();
            }}
          >
            Generate random path
          </button>
          <button type="submit" style={primaryButtonStyle} disabled={saveMutation.isPending}>
            {saveMutation.isPending ? "Saving…" : "Save security settings"}
          </button>
        </div>

        <label style={labelStyle}>
          IP allowlist (comma-separated IPs or IPv4 CIDR)
          <textarea
            value={ipAllowlist}
            onChange={(ev) => setIpAllowlist(ev.target.value)}
            rows={3}
            placeholder="203.0.113.10, 198.51.100.0/24"
            style={textareaStyle}
          />
        </label>
        <p style={mutedStyle}>Empty allowlist allows all clients. Non-matching IPs receive a silent 404.</p>
      </form>

      <hr style={dividerStyle} />

      <div style={formGridStyle}>
        <h3 style={subheadingStyle}>TOTP two-factor authentication</h3>
        <p style={mutedStyle}>
          Status: <strong>{settings.totpEnabled ? "Enabled" : "Disabled"}</strong>
        </p>
        {!settings.totpEnabled ? (
          <>
            <button
              type="button"
              style={secondaryButtonStyle}
              disabled={setupTotpMutation.isPending}
              onClick={() => setupTotpMutation.mutate()}
            >
              Start 2FA setup
            </button>
            {totpSecret ? (
              <div style={totpBoxStyle}>
                <p style={mutedStyle}>Manual secret: <code>{totpSecret}</code></p>
                {totpUri ? <p style={mutedStyle}>otpauth URI: <code style={{ wordBreak: "break-all" }}>{totpUri}</code></p> : null}
                <label style={labelStyle}>
                  Verification code
                  <input
                    value={totpCode}
                    onChange={(ev) => setTotpCode(ev.target.value)}
                    style={inputStyle}
                    inputMode="numeric"
                    autoComplete="one-time-code"
                  />
                </label>
                <button
                  type="button"
                  style={primaryButtonStyle}
                  disabled={enableTotpMutation.isPending || totpCode.trim() === ""}
                  onClick={() => enableTotpMutation.mutate(totpCode.trim())}
                >
                  Enable 2FA
                </button>
              </div>
            ) : null}
          </>
        ) : (
          <div style={formGridStyle}>
            <label style={labelStyle}>
              Code to disable 2FA
              <input
                value={totpCode}
                onChange={(ev) => setTotpCode(ev.target.value)}
                style={inputStyle}
                inputMode="numeric"
                autoComplete="one-time-code"
              />
            </label>
            <button
              type="button"
              style={dangerButtonStyle}
              disabled={disableTotpMutation.isPending || totpCode.trim() === ""}
              onClick={() => disableTotpMutation.mutate(totpCode.trim())}
            >
              Disable 2FA
            </button>
          </div>
        )}
      </div>

      <hr style={dividerStyle} />

      <div>
        <h3 style={subheadingStyle}>Recent login audit</h3>
        {auditQuery.isPending ? <p style={mutedStyle}>Loading audit log…</p> : null}
        {auditQuery.isError ? <p style={errorStyle}>{getErrorMessage(auditQuery.error)}</p> : null}
        {auditQuery.data ? <LoginAuditTable entries={auditQuery.data.entries} /> : null}
      </div>

      {saveError ? <p style={errorStyle}>{saveError}</p> : null}
      {securityMessage ? <p style={okStyle}>{securityMessage}</p> : null}
    </section>
  );
}

function LoginAuditTable({ entries }: { entries: LoginAuditEntry[] }) {
  if (entries.length === 0) {
    return <p style={mutedStyle}>No login attempts recorded yet.</p>;
  }
  return (
    <div className="vm-table-scroll" style={tableWrapStyle}>
      <table style={tableStyle}>
        <thead>
          <tr>
            <th style={thStyle}>Time (UTC)</th>
            <th style={thStyle}>IP</th>
            <th style={thStyle}>User</th>
            <th style={thStyle}>Outcome</th>
            <th style={thStyle}>Reason</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => (
            <tr key={e.id}>
              <td style={tdStyle}>{new Date(e.createdAtMs).toISOString()}</td>
              <td style={tdStyle}>{e.ip}</td>
              <td style={tdStyle}>{e.username}</td>
              <td style={tdStyle}>{e.outcome}</td>
              <td style={tdStyle}>{e.reason}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const cardStyle: CSSProperties = {
  display: "grid",
  gap: "16px",
  padding: "24px",
  borderRadius: "16px",
  background: "#ffffff",
  boxShadow: "0 16px 40px rgba(15, 23, 42, 0.08)",
  marginTop: "24px",
};

const sectionTitleStyle: CSSProperties = { margin: 0, fontSize: "1.25rem", color: "#111827" };
const subheadingStyle: CSSProperties = { margin: "0 0 4px", fontSize: "1rem", color: "#111827" };
const mutedStyle: CSSProperties = { margin: 0, color: "#6b7280", fontSize: "0.9rem", lineHeight: 1.5 };
const labelStyle: CSSProperties = {
  display: "grid",
  gap: "8px",
  fontWeight: 600,
  fontSize: "0.9rem",
  color: "#374151",
};
const inputStyle: CSSProperties = {
  padding: "10px 12px",
  borderRadius: "10px",
  border: "1px solid #d1d5db",
  fontSize: "1rem",
};
const textareaStyle: CSSProperties = { ...inputStyle, fontFamily: "inherit", resize: "vertical" };
const formGridStyle: CSSProperties = { display: "grid", gap: "12px" };
const rowStyle: CSSProperties = { display: "flex", flexWrap: "wrap", gap: "12px" };
const primaryButtonStyle: CSSProperties = {
  padding: "10px 16px",
  borderRadius: "10px",
  border: "none",
  background: "#111827",
  color: "#fff",
  fontWeight: 600,
  cursor: "pointer",
  width: "fit-content",
};
const secondaryButtonStyle: CSSProperties = { ...primaryButtonStyle, background: "#374151" };
const dangerButtonStyle: CSSProperties = { ...primaryButtonStyle, background: "#b91c1c" };
const errorStyle: CSSProperties = { margin: 0, color: "#b91c1c", fontSize: "0.9rem" };
const okStyle: CSSProperties = { margin: 0, color: "#047857", fontSize: "0.9rem" };
const dividerStyle: CSSProperties = { border: "none", borderTop: "1px solid #e5e7eb", margin: "8px 0" };
const tableWrapStyle: CSSProperties = { overflowX: "auto" };
const tableStyle: CSSProperties = { width: "100%", borderCollapse: "collapse", fontSize: "0.85rem" };
const thStyle: CSSProperties = {
  textAlign: "left",
  padding: "8px",
  borderBottom: "1px solid #e5e7eb",
  color: "#6b7280",
};
const tdStyle: CSSProperties = { padding: "8px", borderBottom: "1px solid #f3f4f6", color: "#111827" };
const totpBoxStyle: CSSProperties = {
  display: "grid",
  gap: "12px",
  padding: "12px",
  borderRadius: "12px",
  background: "#f9fafb",
};