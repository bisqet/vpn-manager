/**
 * Build bounded journalctl reads for SSH collectors.
 */

export function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildJournalReadSection(opts: {
  sectionKey: string;
  units: readonly string[];
  cursor: string | null;
  maxBytes?: number;
}): string {
  const maxBytes = opts.maxBytes ?? 400_000;
  const unitArgs = opts.units.map((u) => `-u ${shSingleQuote(u)}`).join(" ");
  const cursorArg =
    opts.cursor && opts.cursor.trim()
      ? `--after-cursor=${shSingleQuote(opts.cursor.trim())}`
      : `--since=${shSingleQuote("3 hours ago")}`;
  const cursorOutKey = `${opts.sectionKey}_cursor`;
  return [
    `echo "===SECTION:${opts.sectionKey}==="`,
    `( journalctl ${unitArgs} -o cat --no-pager ${cursorArg} 2>/dev/null | head -c ${maxBytes} ) || true`,
    "echo",
    `echo "===SECTION:${cursorOutKey}==="`,
    `( c=$(journalctl ${unitArgs} -n 1 -o json 2>/dev/null | grep -o '"__CURSOR__":"[^"]*"' | head -1 | cut -d'"' -f4); if [ -n "$c" ]; then echo "cursor=$c"; fi ) || true`,
    "echo",
  ].join("\n");
}

export function parseDelimitedSections(stdout: string): Record<string, string> {
  const sections: Record<string, string> = {};
  const re = /^===SECTION:([a-zA-Z0-9_-]+)===$/gm;
  const matches = [...stdout.matchAll(re)];
  for (let i = 0; i < matches.length; i++) {
    const key = matches[i]![1]!;
    const start = (matches[i]!.index ?? 0) + matches[i]![0].length;
    const end = i + 1 < matches.length ? (matches[i + 1]!.index ?? stdout.length) : stdout.length;
    sections[key] = stdout.slice(start, end).trim();
  }
  return sections;
}