import type { Database } from "bun:sqlite";
import { buildRelaySubscriberArtifacts } from "./relayExitSubscriptionBuild";
import { enrichRelaySubscriberArtifacts } from "./relaySubscriberRealityEnrich";
import { decryptRelaySecrets } from "./relaySecretsCrypto";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import { hy2UserNameForRow } from "./relaySubscriberDesired";
import {
  credentialReplacePairs,
  substituteCredentialsInJsonValue,
  substituteCredentialsInText,
} from "./relaySubscriberCredentialSubstitute";

export function refreshRelaySubscriberArtifactsInDb(opts: {
  db: Database;
  relayPairId: number;
  subId: number;
  config: RelayPairConfig;
  secrets: Awaited<ReturnType<typeof decryptRelaySecrets>>;
  previousToken?: string;
}): void {
  const sub = opts.db
    .query<
      {
        display_name: string;
        token: string;
        amneziawg_config: string | null;
        links_b64_lines: string;
        xray_json: string;
        singbox_json: string;
        clash_json: string | null;
      },
      [number, number]
    >(
      `SELECT display_name, token, amneziawg_config, links_b64_lines, xray_json, singbox_json, clash_json
       FROM relay_subscribers WHERE id = ? AND relay_pair_id = ?`,
    )
    .get(opts.subId, opts.relayPairId);
  if (!sub) return;

  const prev = opts.previousToken;
  if (prev && prev !== sub.token) {
    const secrets = opts.secrets as RelayPairSecrets;
    const hy2Name = hy2UserNameForRow(
      { display_name: sub.display_name, token: sub.token },
      secrets,
      { previousToken: prev },
    );
    const oldHy2Pass = secrets.hy2EntryUserPasswords?.[hy2Name] ?? prev;
    const newHy2Pass = sub.token;
    const pairs = credentialReplacePairs(prev, sub.token, [{ from: oldHy2Pass, to: newHy2Pass }]);
    let xray: unknown = {};
    let singbox: unknown = {};
    let clash: unknown = null;
    try {
      xray = JSON.parse(sub.xray_json || "{}");
    } catch {
      xray = {};
    }
    try {
      singbox = JSON.parse(sub.singbox_json || "{}");
    } catch {
      singbox = {};
    }
    if (sub.clash_json) {
      try {
        clash = JSON.parse(sub.clash_json);
      } catch {
        clash = null;
      }
    }
    const linksB64Lines = substituteCredentialsInText(sub.links_b64_lines, pairs);
    opts.db
      .query(
        `UPDATE relay_subscribers SET links_b64_lines = ?, xray_json = ?, singbox_json = ?, clash_json = ?, amneziawg_config = COALESCE(amneziawg_config, ?), updated_at = datetime('now') WHERE id = ?`,
      )
      .run(
        linksB64Lines,
        JSON.stringify(substituteCredentialsInJsonValue(xray, pairs)),
        JSON.stringify(substituteCredentialsInJsonValue(singbox, pairs)),
        clash ? JSON.stringify(substituteCredentialsInJsonValue(clash, pairs)) : null,
        sub.amneziawg_config ?? null,
        opts.subId,
      );
    return;
  }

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