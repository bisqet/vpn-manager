/**
 * Production-style launcher synced to targets during panel transfer.
 * Reads key=value lines from /etc/vpn-manager/env, then starts the API from /opt/vpn-manager.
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

const server = await import("/opt/vpn-manager/apps/server/src/index.ts");
export default server.default;