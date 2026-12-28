import type { RelayPairSecrets } from "./types";

const UUID_RE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi;
const LONG_TOKEN_RE = /\b[A-Za-z0-9+/=_-]{32,}\b/g;

export function wrapPhaseScriptWithErrTrap(script: string): string {
  const body = script.trimStart();
  if (body.includes("trap ") && body.includes(" ERR")) {
    return body;
  }
  return `set -E
err_trap_exit() {
  local ec=$?
  echo "command failed (exit $ec): $BASH_COMMAND" >&2
  exit $ec
}
trap err_trap_exit ERR
${body}`;
}

function shellJournalSnippet(unit: string): string {
  const q = unit.replace(/'/g, `'\\''`);
  return `if ! systemctl restart '${q}'; then
  journalctl -u '${q}' --no-pager -n 15 -o cat >&2 || true
  exit 1
fi`;
}

function shellEnableNowSnippet(unit: string): string {
  const q = unit.replace(/'/g, `'\\''`);
  return `if ! systemctl enable --now '${q}'; then
  journalctl -u '${q}' --no-pager -n 15 -o cat >&2 || true
  exit 1
fi`;
}

export function wrapSystemctlRestartWithJournal(script: string): string {
  return script.replace(
    /systemctl restart '([^']+)'/g,
    (_, unit: string) => shellJournalSnippet(unit),
  );
}

export function wrapSystemctlEnableNowWithJournal(script: string): string {
  return script.replace(
    /systemctl enable --now ([^\n]+)/g,
    (line) => {
      const m = line.match(/systemctl enable --now (.+)/);
      if (!m) return line;
      const raw = m[1]!.trim();
      const unit = raw.replace(/^'|';?$/g, "").replace(/ 2>\/dev\/null \|\| true$/, "");
      return shellEnableNowSnippet(unit);
    },
  );
}

export function trimApplyErrorOutput(stdout: string, stderr: string, maxLen = 1500): string {
  const combined = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n").trim();
  if (!combined) return "";
  if (combined.length <= maxLen) return combined;
  return combined.slice(-maxLen);
}

export function formatRelayApplyPhaseError(input: {
  side: "entry" | "exit";
  profileLabel: string;
  phaseTitle: string;
  stdout: string;
  stderr: string;
  exitCode: number;
}): string {
  const detail =
    trimApplyErrorOutput(input.stdout, input.stderr) || `exit code ${input.exitCode}`;
  const sideLabel = input.side === "entry" ? "Entry" : "Exit";
  return `${sideLabel} server ${input.profileLabel}: ${input.phaseTitle} failed. ${detail}`;
}

export function collectRelaySecretRedactionValues(secrets: RelayPairSecrets | undefined): string[] {
  if (!secrets) return [];
  const vals: string[] = [];
  const push = (v: string | undefined) => {
    const t = v?.trim();
    if (t && t.length >= 4) vals.push(t);
  };
  push(secrets.ratholeToken);
  push(secrets.subscriptionSyncKey);
  push(secrets.hy2ObfsPassword);
  push(secrets.hy2ObfsPasswordB);
  push(secrets.ssRuexitPassword);
  push(secrets.wgPresharedKeyB64);
  push(secrets.noisePrivateKeyB64);
  push(secrets.exitXrayVlessencDecryption);
  push(secrets.exitXrayVlessencEncryption);
  push(secrets.cdnEdgeTokenHex);
  push(secrets.cdnVlessencServerDecryption);
  push(secrets.cdnVlessencClientEncryption);
  for (const row of Object.values(secrets.hy2EntryUserPasswords ?? {})) push(row);
  for (const row of Object.values(secrets.panelRealityByTag ?? {})) {
    push(row.privateKeyB64);
    push(row.publicKeyB64);
    for (const sid of row.shortIds ?? []) push(sid);
  }
  vals.sort((a, b) => b.length - a.length);
  return vals;
}

export function redactRelayApplyErrorMessage(message: string, secrets?: RelayPairSecrets): string {
  let out = message;
  for (const secret of collectRelaySecretRedactionValues(secrets)) {
    if (secret.length < 4) continue;
    out = out.split(secret).join("[redacted]");
  }
  out = out.replace(UUID_RE, "[redacted]");
  out = out.replace(LONG_TOKEN_RE, (match) => (match.length >= 40 ? "[redacted]" : match));
  return out;
}