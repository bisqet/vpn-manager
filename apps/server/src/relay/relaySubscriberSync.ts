import type { Database } from "bun:sqlite";
import { buildRelaySubscriberArtifacts } from "./relayExitSubscriptionBuild";
import { enrichRelaySubscriberArtifacts } from "./relaySubscriberRealityEnrich";
import { decryptRelaySecrets } from "./relaySecretsCrypto";
import type { RelayPairConfig } from "./types";

export function refreshRelaySubscriberArtifactsInDb(opts: {
  db: Database;
  relayPairId: number;
  subId: number;
  config: RelayPairConfig;
  secrets: Awaited<ReturnType<typeof decryptRelaySecrets>>;
}): void {
  const sub = opts.db
    .query<
      { display_name: string; token: string; amneziawg_config: string | null },
      [number, number]
    >(`SELECT display_name, token, amneziawg_config FROM relay_subscribers WHERE id = ? AND relay_pair_id = ?`)
    .get(opts.subId, opts.relayPairId);
  if (!sub) return;
  const built = enrichRelaySubscriberArtifacts(
    opts.config,
    opts.secrets,
    { displayName: sub.display_name, token: sub.token },
    buildRelaySubscriberArtifacts(opts.config, opts.secrets, {
      displayName: sub.display_name,
      token: sub.token,
      amneziawgConfig: sub.amneziawg_config ?? undefined,
    }),
  );
  opts.db
    .query(
      `UPDATE relay_subscribers SET links_b64_lines = ?, xray_json = ?, singbox_json = ?, clash_json = ?, amneziawg_config = COALESCE(amneziawg_config, ?), updated_at = datetime('now') WHERE id = ?`,
    )
    .run(
      built.linksB64Lines,
      JSON.stringify(built.xray),
      JSON.stringify(built.singbox),
      built.clash ? JSON.stringify(built.clash) : null,
      built.amneziawgConfig ?? null,
      opts.subId,
    );
}