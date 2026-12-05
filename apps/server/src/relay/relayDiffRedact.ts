const UUID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi;

/** Redact subscriber token segments from remote paths in API diff responses. */
export function redactRelayDiffPath(path: string): string {
  return path.replace(UUID_RE, "<token>").replace(/\/users\/[^/]+\//g, "/users/<token>/");
}