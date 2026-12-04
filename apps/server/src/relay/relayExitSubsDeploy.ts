import type { Database } from "bun:sqlite";
import { buildRelaySubscriberArtifacts } from "./relayExitSubscriptionBuild";
import { renderExitSubsUsersJson } from "./relaySubsExitSync";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

type SubRow = {
  display_name: string;
  token: string;
  disabled: number;
  links_b64_lines: string | null;
  xray_json: string | null;
  singbox_json: string | null;
  clash_json: string | null;
  amneziawg_config: string | null;
};

function decodeLinksB64(lines: string | null): string {
  if (!lines) return "";
  return Buffer.from(lines, "base64").toString("utf8");
}

/** SFTP paths under /root/vpn-subs for exit apply. */
export function buildExitSubsSftpFiles(input: {
  db: Database;
  relayPairId: number;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
}): Record<string, string> {
  const rows = input.db
    .query<SubRow, [number]>(
      `SELECT display_name, token, disabled, links_b64_lines, xray_json, singbox_json, clash_json, amneziawg_config
       FROM relay_subscribers WHERE relay_pair_id = ? ORDER BY id`,
    )
    .all(input.relayPairId);

  const files: Record<string, string> = {};
  const users: { displayName: string; token: string }[] = [];

  for (const row of rows) {
    if (row.disabled) continue;
    users.push({ displayName: row.display_name, token: row.token });
    const base = `/root/vpn-subs/users/${row.token}`;
    let links = row.links_b64_lines ? decodeLinksB64(row.links_b64_lines) : "";
    let xrayText = row.xray_json ?? "";
    let singText = row.singbox_json ?? "";
    let clashText = row.clash_json ?? "";
    let awg = row.amneziawg_config;

    if (!links || !xrayText || !singText) {
      const built = buildRelaySubscriberArtifacts(input.config, input.secrets, {
        displayName: row.display_name,
        token: row.token,
        amneziawgConfig: awg ?? undefined,
      });
      if (!links) links = decodeLinksB64(built.linksB64Lines);
      if (!xrayText) xrayText = JSON.stringify(built.xray, null, 2);
      if (!singText) singText = JSON.stringify(built.singbox, null, 2);
      if (!clashText && built.clash) clashText = JSON.stringify(built.clash, null, 2);
      if (!awg && built.amneziawgConfig) awg = built.amneziawgConfig;
    }

    files[`${base}/links.txt`] = links.endsWith("\n") ? links : links + (links ? "\n" : "");
    files[`${base}/xray.json`] = xrayText + (xrayText.endsWith("\n") ? "" : "\n");
    files[`${base}/sing-box.json`] = singText + (singText.endsWith("\n") ? "" : "\n");
    if (clashText) files[`${base}/clash.yaml`] = clashText + (clashText.endsWith("\n") ? "" : "\n");
    if (awg) files[`${base}/amneziawg.conf`] = awg + (awg.endsWith("\n") ? "" : "\n");
  }

  files["/root/vpn-subs/subs-users.json"] = renderExitSubsUsersJson(users);
  return files;
}