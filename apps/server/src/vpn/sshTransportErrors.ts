const AUTH_ERROR_PATTERNS = [
  /all configured authentication methods failed/i,
  /authentication failed/i,
  /permission denied/i,
  /failed to decrypt ssh credentials/i,
  /host key verification failed/i,
  /host key mismatch/i,
  /publickey/i,
];

const TRANSPORT_ERROR_PATTERNS = [
  /timed out|timeout/i,
  /ETIMEDOUT/i,
  /ECONNRESET/i,
  /ECONNREFUSED/i,
  /EHOSTUNREACH/i,
  /ENETUNREACH/i,
  /EPIPE/i,
  /banner/i,
  /handshake/i,
  /socket hang up/i,
  /connection lost/i,
  /connection reset/i,
  /closed before/i,
  /channel open failure/i,
];

export function formatSshErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err ?? "SSH failed");
}

/** True when failure is credentials / host-key policy, not transport. */
export function isSshAuthError(error: string | null | undefined): boolean {
  if (!error) return false;
  for (const pat of AUTH_ERROR_PATTERNS) {
    if (pat.test(error)) return true;
  }
  return false;
}

/**
 * Transport-layer SSH failure (handshake, reset, timeout) where direct SSH or retry may help.
 * Never true for auth / host-key errors.
 */
export function isSshTransportError(error: string | null | undefined): boolean {
  if (!error) return true;
  if (isSshAuthError(error)) return false;
  for (const pat of TRANSPORT_ERROR_PATTERNS) {
    if (pat.test(error)) return true;
  }
  return true;
}

/** Flaky direct SSH worth retrying (port 22 DPI), never for auth failures. */
export function isTransientSshTransportError(error: string | undefined): boolean {
  if (!error) return false;
  if (isSshAuthError(error)) return false;
  return TRANSPORT_ERROR_PATTERNS.some((pat) => pat.test(error));
}