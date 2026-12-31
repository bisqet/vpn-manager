/**
 * Minimal panel HTTP server for blue/green standby health checks during panel-release.sh activate.
 */
const envText = await Bun.file(process.env.VPN_MANAGER_ENV_FILE ?? "/etc/vpn-manager/env").text().catch(
  () => "",
);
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

const imported = await import(new URL("../../apps/server/src/index.ts", import.meta.url).href);
const server = imported.default;
const hostname = process.env.HOST?.trim() || "127.0.0.1";
const port = Number(process.env.PORT ?? "3001");

Bun.serve({
  hostname,
  port,
  idleTimeout: 120,
  fetch(request, bunServer) {
    return server.fetch(request, bunServer);
  },
  websocket: server.websocket,
});