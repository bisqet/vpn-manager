/**
 * Surgical edits to hysteria2 sidecar YAML: only touch auth.userpass lines.
 */

export function hy2UserpassLineBounds(raw: string): {
  blockStart: number;
  bodyStart: number;
  bodyEnd: number;
  userLineIndent: string;
} | null {
  const header = /(^|\n)([ \t]*)auth:\s*\n\2[ \t]*type:\s*userpass\s*\n\2[ \t]*userpass:\s*\n/m.exec(raw);
  if (!header) return null;
  const lineIndent = header[2] ?? "  ";
  const bodyStart = header.index! + header[0].length - (header[1] === "\n" ? 1 : 0);
  let bodyEnd = bodyStart;
  const bodyPrefix = raw.slice(bodyStart);
  const userIndentMatch = bodyPrefix.match(/^([ \t]+)\S/m);
  const userLineIndent = userIndentMatch?.[1] ?? `${lineIndent}  `;

  let i = bodyStart;
  while (i < raw.length) {
    const lineEnd = raw.indexOf("\n", i);
    const end = lineEnd === -1 ? raw.length : lineEnd;
    const line = raw.slice(i, end);
    if (line.trim() === "") {
      i = lineEnd === -1 ? raw.length : lineEnd + 1;
      continue;
    }
    if (!line.startsWith(userLineIndent)) break;
    i = lineEnd === -1 ? raw.length : lineEnd + 1;
  }
  bodyEnd = i;
  return { blockStart: header.index!, bodyStart, bodyEnd, userLineIndent };
}

function userpassLineForUser(body: string, hy2UserName: string, userLineIndent: string): string | null {
  for (const line of body.split("\n")) {
    if (!line.trim()) continue;
    if (!line.startsWith(userLineIndent)) continue;
    const trimmed = line.slice(userLineIndent.length).trim();
    if (trimmed.startsWith(`${hy2UserName}:`) || trimmed.startsWith(`"${hy2UserName}":`)) {
      return line;
    }
  }
  return null;
}

export function patchHy2YamlUserpass(
  raw: string,
  hy2UserName: string,
  password: string,
  mode: "add" | "remove" | "rotate",
): string | null {
  const bounds = hy2UserpassLineBounds(raw);
  if (!bounds) return null;
  const body = raw.slice(bounds.bodyStart, bounds.bodyEnd);
  const { userLineIndent } = bounds;
  const existingLine = userpassLineForUser(body, hy2UserName, userLineIndent);
  const newLine = `${userLineIndent}${hy2UserName}: ${JSON.stringify(password)}`;

  if (mode === "remove") {
    if (!existingLine) return null;
    const idx = body.indexOf(existingLine);
    let nextBody = body.slice(0, idx) + body.slice(idx + existingLine.length);
    nextBody = nextBody.replace(/\n\n+/g, "\n");
    return raw.slice(0, bounds.bodyStart) + nextBody + raw.slice(bounds.bodyEnd);
  }

  if (mode === "rotate" || mode === "add") {
    if (existingLine) {
      if (existingLine === newLine) return null;
      const idx = body.indexOf(existingLine);
      const nextBody = body.slice(0, idx) + newLine + body.slice(idx + existingLine.length);
      return raw.slice(0, bounds.bodyStart) + nextBody + raw.slice(bounds.bodyEnd);
    }
    if (mode === "rotate") return null;
    const sep = body.trim().length === 0 ? "" : body.endsWith("\n") ? "" : "\n";
    const nextBody = `${body}${sep}${newLine}\n`;
    return raw.slice(0, bounds.bodyStart) + nextBody + raw.slice(bounds.bodyEnd);
  }

  return null;
}