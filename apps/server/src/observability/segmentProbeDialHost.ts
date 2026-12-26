/** TCP segment reachability probes should dial the server IP, not panel_hostname (e.g. sslip.io). */
export function segmentProbeDialHost(row: { host: string; panel_hostname: string }): string {
  return row.host.trim();
}