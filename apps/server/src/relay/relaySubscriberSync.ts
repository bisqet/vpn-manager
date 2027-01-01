import type { Database } from "bun:sqlite";
import {
  getRelaySubscriberRowById,
  RELAY_SUBSCRIBER_AMNEZIA_FIELD,
  RELAY_SUBSCRIBER_CLASH_FIELD,
  RELAY_SUBSCRIBER_LINKS_FIELD,
  RELAY_SUBSCRIBER_SINGBOX_FIELD,
  RELAY_SUBSCRIBER_XRAY_FIELD,
  updateRelaySubscriberArtifacts,
} from "../db/relaySubscriberSecrets";
import { loadChainRoutingForRelayPair } from "./chainRoutingCompile";
import { buildRelaySubscriberArtifacts } from "./relayExitSubscriptionBuild";
import { enrichRelaySubscriberArtifacts } from "./relaySubscriberRealityEnrich";
import { decryptRelaySecrets } from "./relaySecretsCrypto";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import {
  substituteCredentialsInJsonValue,
  substituteLinksB64Field,
} from "./relaySubscriberCredentialSubstitute";
import { collectRotateCredentialPairs } from "./relaySubscriberRotateCredentials";
import type { CredentialReplacePair } from "./relaySubscriberCredentialSubstitute";

export function refreshRelaySubscriberArtifactsInDb(opts: {
  db: Database;
  relayPairId: number;
  subId: number;
  config: RelayPairConfig;
  secrets: Awaited<ReturnType<typeof decryptRelaySecrets>>;
  previousToken?: string;
  rotateCredentialPairs?: CredentialReplacePair[];
  preRotatePanelClientIds?: string[];
  onHostFiles?: Record<string, string>;
}): void {
  const sub = getRelaySubscriberRowById(opts.db, opts.subId);
  if (!sub || sub.relay_pair_id !== opts.relayPairId) return;

  const prev = opts.previousToken;
  if (prev && prev !== sub.token) {
    const secrets = opts.secrets as RelayPairSecrets;
    const pairs =
      opts.rotateCredentialPairs ??
      collectRotateCredentialPairs({
        previousToken: prev,
        newToken: sub.token,
        displayName: sub.display_name,
        secrets,
        config: opts.config,
        onHostFiles: opts.onHostFiles,
        preRotatePanelClientIds: opts.preRotatePanelClientIds,
      });
    let xray: unknown = {};
    let singbox: unknown = {};
    let clash: unknown = null;
    try {
      xray = JSON.parse(sub[RELAY_SUBSCRIBER_XRAY_FIELD] || "{}");
    } catch {
      xray = {};
    }
    try {
      singbox = JSON.parse(sub[RELAY_SUBSCRIBER_SINGBOX_FIELD] || "{}");
    } catch {
      singbox = {};
    }
    if (sub[RELAY_SUBSCRIBER_CLASH_FIELD]) {
      try {
        clash = JSON.parse(sub[RELAY_SUBSCRIBER_CLASH_FIELD]!);
      } catch {
        clash = null;
      }
    }
    const linksB64Lines = substituteLinksB64Field(sub[RELAY_SUBSCRIBER_LINKS_FIELD], pairs);
    updateRelaySubscriberArtifacts(opts.db, opts.subId, {
      linksB64Lines,
      xrayJson: JSON.stringify(substituteCredentialsInJsonValue(xray, pairs)),
      singboxJson: JSON.stringify(substituteCredentialsInJsonValue(singbox, pairs)),
      clashJson: clash ? JSON.stringify(substituteCredentialsInJsonValue(clash, pairs)) : null,
      amneziawgConfig: sub[RELAY_SUBSCRIBER_AMNEZIA_FIELD] ?? undefined,
    });
    return;
  }

  const entryRouting = loadChainRoutingForRelayPair(opts.db, opts.relayPairId).entry;
  const built = enrichRelaySubscriberArtifacts(
    opts.config,
    opts.secrets,
    { displayName: sub.display_name, token: sub.token },
    buildRelaySubscriberArtifacts(opts.config, opts.secrets, {
      displayName: sub.display_name,
      token: sub.token,
      amneziawgConfig: sub[RELAY_SUBSCRIBER_AMNEZIA_FIELD] ?? undefined,
      entryRouting,
    }),
    { db: opts.db, pairId: opts.relayPairId },
  );
  updateRelaySubscriberArtifacts(opts.db, opts.subId, {
    linksB64Lines: built.linksB64Lines,
    xrayJson: JSON.stringify(built.xray),
    singboxJson: JSON.stringify(built.singbox),
    clashJson: built.clash ? JSON.stringify(built.clash) : null,
    amneziawgConfig: built.amneziawgConfig ?? undefined,
  });
}