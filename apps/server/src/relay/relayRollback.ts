import { RELAY_ETC_DIR } from "./defaults";

export function buildRelayRollbackScript(stamp: string, side: "entry" | "exit"): string {
  const dir = `/var/backups/vpn-manager-relay/${stamp}`;
  const sbinFiles =
    side === "entry"
      ? ["vpn-relay-fw.sh", "vpn-fast-check.sh"]
      : ["vpn-backbone-watch.sh", "vpn-fast-nat.sh"];
  const restart =
    side === "entry"
      ? "systemctl restart vpn-relay.service vpn-fast.service vpn-relay-fw.service 2>/dev/null || systemctl restart vpn-relay.service vpn-fast.service"
      : "systemctl restart vpn-relay.service vpn-fast.service vpn-backbone-watch.service";
  const sbinRestore = sbinFiles
    .map(
      (f) =>
        `if [ -f "${dir}/${f}" ]; then cp -a "${dir}/${f}" "/usr/local/sbin/${f}"; chmod +x "/usr/local/sbin/${f}"; fi`,
    )
    .join("\n");
  const etcName = RELAY_ETC_DIR.replace(/^\//, "").split("/").pop() ?? "vpn-relay";
  return `set -euo pipefail
dir="${dir}"
test -d "$dir"
if [ -d "$dir/${etcName}" ]; then
  mkdir -p ${RELAY_ETC_DIR}
  cp -a "$dir/${etcName}/." ${RELAY_ETC_DIR}/
fi
${sbinRestore}
${restart}
`;
}