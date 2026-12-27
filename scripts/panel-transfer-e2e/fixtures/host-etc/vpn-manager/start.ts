/**
 * Production launcher synced during panel transfer — must live at /etc/vpn-manager/start.ts.
 */
const envText = await Bun.file("/etc/vpn-manager/env").text();
for (const line of envText.split("\n")) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) continue;
  const eq = trimmed.indexOf("=");
  if (eq <= 0) continue;
  const key = trimmed.slice(0, eq).trim();
  let val = trimmed.slice(eq + 1).trim();
  if (
    (val.startsWith('"') && val.endsWith('"')) ||
    (val.startsWith("'") && val.endsWith("'"))
  ) {
    val = val.slice(1, -1);
  }
  if (process.env[key] === undefined) {
    process.env[key] = val;
  }
}

const imported = await import("/opt/vpn-manager/apps/server/src/index.ts");
const server = imported.default;
const hostname = process.env.HOST?.trim() || "0.0.0.0";

Bun.serve({
  hostname,
  port: server.port,
  idleTimeout: 120,
  fetch(request, bunServer) {
    return server.fetch(request, bunServer);
  },
  websocket: server.websocket,
});