import type { RelayPairSecrets } from "./types";
import { backboneVlessUuidFromSyncKey } from "./xrayTieredBackbone/vlessUuid";

const UUID_RE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const LONG_HEX_RE = /\b[0-9a-f]{24,}\b/gi;
const LONG_TOKEN_RE = /\b[A-Za-z0-9+/=_-]{32,}\b/g;

function looksLikeFilesystemPath(match: string): boolean {
  if (!match.startsWith("/")) {
    return /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)+$/.test(match);
  }
  if (match.includes("+") || match.includes("=")) return false;
  return match.split("/").filter(Boolean).length >= 2;
}

function isLowercaseIdentifierToken(match: string): boolean {
  const parts = match.split(/[-_]/);
  if (parts.length < 3) return false;
  return parts.every((seg) => seg.length > 0 && seg.length <= 16 && /^[a-z0-9]+$/.test(seg));
}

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

/** Shell fragment: run systemctl action on a quoted unit; on failure log journal tail and exit 1. */
export function shellSystemctlWithJournal(action: "restart" | "enable --now", quotedUnit: string): string {
  return `if ! systemctl ${action} ${quotedUnit}; then
  echo "systemctl ${action} ${quotedUnit} failed" >&2
  journalctl -u ${quotedUnit} --no-pager -n 15 -o cat >&2 || true
  exit 1
fi`;
}

function dedupeExactErrorLines(text: string): string {
  const lines = text.split("\n");
  const seen = new Map<string, number>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    seen.set(line, i);
  }
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "") {
      out.push(line);
      continue;
    }
    if (seen.get(line) === i) out.push(line);
  }
  return out.join("\n");
}

function truncateErrorTail(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const ellipsis = "…\n";
  let tailBudget = maxLen - ellipsis.length;
  if (tailBudget < 1) return text.slice(-maxLen);
  let start = text.length - tailBudget;
  if (start > 0 && text[start - 1]! === "\n") {
    // cut already begins at a line boundary
  } else {
    const nextLine = text.indexOf("\n", start);
    if (nextLine !== -1 && nextLine > start) {
      const lineAligned = nextLine + 1;
      const dropped = lineAligned - start;
      if (dropped <= Math.floor(tailBudget / 2)) {
        start = lineAligned;
      }
    }
  }
  let tail = text.slice(start);
  if (ellipsis.length + tail.length > maxLen) {
    tail = tail.slice(tail.length - (maxLen - ellipsis.length));
  }
  return `${ellipsis}${tail}`;
}

export function trimApplyErrorOutput(stdout: string, stderr: string, maxLen = 1500): string {
  const combined = dedupeExactErrorLines(
    [stdout.trim(), stderr.trim()].filter(Boolean).join("\n").trim(),
  );
  if (!combined) return "";
  return truncateErrorTail(combined, maxLen);
}

const RELAY_APPLY_ERROR_MAX_LEN = 4000;

export function finalizeRelayApplyErrorMessage(
  message: string,
  redaction?: RelayApplyErrorRedactionContext,
): string {
  const redacted = redactRelayApplyErrorMessage(message, redaction);
  if (redacted.length <= RELAY_APPLY_ERROR_MAX_LEN) return redacted;
  const firstLine = (redacted.split("\n")[0] ?? "").slice(0, 500);
  const ellipsis = "\n…\n";
  const tailBudget = Math.max(0, RELAY_APPLY_ERROR_MAX_LEN - firstLine.length - ellipsis.length);
  const tail = redacted.slice(-tailBudget);
  return `${firstLine}${ellipsis}${tail}`;
}

export type RelayApplyErrorRedactionContext = {
  secrets?: RelayPairSecrets;
  subscriberTokens?: string[];
};

export function formatRelayApplyPhaseError(input: {
  side: "entry" | "exit";
  profileLabel: string;
  phaseTitle: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  redaction?: RelayApplyErrorRedactionContext;
}): string {
  const combined =
    dedupeExactErrorLines(
      [input.stdout.trim(), input.stderr.trim()].filter(Boolean).join("\n").trim(),
    ) || `exit code ${input.exitCode}`;
  const redactedDetail = redactRelayApplyErrorMessage(combined, input.redaction);
  const detail = truncateErrorTail(redactedDetail, 1500);
  const sideLabel = input.side === "entry" ? "Entry" : "Exit";
  return `${sideLabel} server ${input.profileLabel}: ${input.phaseTitle} failed. ${detail}`;
}

export function collectRelaySecretRedactionValues(
  secrets: RelayPairSecrets | undefined,
  subscriberTokens?: string[],
): string[] {
  const vals: string[] = [];
  const push = (v: string | undefined) => {
    const t = v?.trim();
    if (t && t.length >= 4) vals.push(t);
  };
  if (!secrets) {
    for (const t of subscriberTokens ?? []) push(t);
    vals.sort((a, b) => b.length - a.length);
    return vals;
  }
  push(secrets.ratholeToken);
  push(secrets.subscriptionSyncKey);
  if (secrets.subscriptionSyncKey) {
    push(backboneVlessUuidFromSyncKey(secrets.subscriptionSyncKey));
  }
  push(secrets.hy2ObfsPassword);
  push(secrets.hy2ObfsPasswordB);
  push(secrets.ssRuexitPassword);
  push(secrets.wgPresharedKeyB64);
  push(secrets.wgEntryPrivateKeyB64);
  push(secrets.wgExitPrivateKeyB64);
  push(secrets.awgServerPrivateKeyB64);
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
  for (const client of secrets.panelImportedClients ?? []) {
    push(client.uuid);
    push(client.password);
    push(client.subId);
    push(client.subscriberToken);
  }
  for (const t of subscriberTokens ?? []) push(t);
  vals.sort((a, b) => b.length - a.length);
  return vals;
}

export function redactRelayApplyErrorMessage(
  message: string,
  redaction?: RelayApplyErrorRedactionContext,
): string {
  let out = message;
  for (const secret of collectRelaySecretRedactionValues(
    redaction?.secrets,
    redaction?.subscriberTokens,
  )) {
    if (secret.length < 4) continue;
    out = out.split(secret).join("[redacted]");
  }
  out = out.replace(UUID_RE, "[redacted]");
  out = out.replace(LONG_HEX_RE, "[redacted]");
  out = out.replace(LONG_TOKEN_RE, (match) => {
    if (looksLikeFilesystemPath(match)) return match;
    if (isLowercaseIdentifierToken(match)) return match;
    return "[redacted]";
  });
  return out;
}