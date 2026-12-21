import type { Database } from "bun:sqlite";
import { patchEntryFastJsonHy2Users, type EntryFastHy2Subscriber } from "./entryFastJsonPatch";
import { buildExitDeploySftpFiles } from "./relayExitSubsDeploy";
import { buildRelaySubscriberArtifacts } from "./relayExitSubscriptionBuild";
import { enrichRelaySubscriberArtifacts } from "./relaySubscriberRealityEnrich";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import { patchHy2YamlUserpass } from "./relayHy2SidecarPatch";
import { patchSubsUsersForMutation } from "./relaySubsUsersLivePatch";
import { collectRotateCredentialPairs } from "./relaySubscriberRotateCredentials";
import { patchTuicConfigUserInPlace, tuicIdentityForSubscriber } from "./relayTuicSidecarPatch";
import { activeCdnFallback } from "./cdnFallback/schema";
import { appendCdnFallbackExitFiles, xrayCdnConfigPath } from "./cdnFallback/render";

export type RelaySubscriberMutation =
  | { kind: "add"; subId: number }
  | { kind: "remove"; subId: number; token: string; displayName: string }
  | { kind: "rotate"; subId: number; previousToken: string }
  | { kind: "update"; subId: number }
  | { kind: "disable"; subId: number; enabled: boolean };

function sidecarHostPath(config: RelayPairConfig, slot: "hy2" | "hy2b" | "tuic"): string | undefined {
  const adopted = config.adoption?.sidecarAdoptions?.find((a) => a.slot === slot);
  return adopted?.hostConfigPath;
}

export function hy2UserNameForRow(
  row: { display_name: string; token: string },
  secrets: RelayPairSecrets,
  opts?: { previousToken?: string },
): string {
  const map = secrets.hy2EntryUserPasswords ?? {};
  if (map[row.display_name]) return row.display_name;
  const hy2Inbound = secrets.entryHy2FastInbound as
    | { users?: { name?: string; password?: string; uuid?: string }[] }
    | undefined;
  const tokenHints = [row.token, opts?.previousToken].filter(Boolean) as string[];
  for (const hint of tokenHints) {
    const byPassword = Object.entries(map).find(([, pw]) => pw === hint);
    if (byPassword) return byPassword[0];
    for (const u of hy2Inbound?.users ?? []) {
      if (u.password === hint || u.uuid === hint) {
        if (u.name) return u.name;
      }
    }
  }
  for (const [name, pw] of Object.entries(map)) {
    if (pw === row.token) return name;
  }
  const importedEmail = secrets.panelImportedClients?.find(
    (c) => c.uuid?.toLowerCase() === row.token.toLowerCase(),
  );
  if (importedEmail?.email) {
    const local = importedEmail.email.split("@")[0] ?? "";
    if (local && map[local]) return local;
  }
  return row.display_name;
}

type SubDbRow = {
  id: number;
  display_name: string;
  token: string;
  disabled: number;
  traffic_upload: number;
  traffic_download: number;
  traffic_total: number;
  traffic_expire: number;
};

function loadSubscribers(db: Database, relayPairId: number): SubDbRow[] {
  return db
    .query<SubDbRow, [number]>(
      `SELECT id, display_name, token, disabled, traffic_upload, traffic_download, traffic_total, traffic_expire
       FROM relay_subscribers WHERE relay_pair_id = ? ORDER BY id`,
    )
    .all(relayPairId);
}

function enabledHy2Subscribers(
  db: Database,
  relayPairId: number,
  secrets: RelayPairSecrets,
): EntryFastHy2Subscriber[] {
  const rows = loadSubscribers(db, relayPairId);
  const out: EntryFastHy2Subscriber[] = [];
  for (const row of rows) {
    if (row.disabled) continue;
    const hy2UserName = hy2UserNameForRow(row, secrets);
    const password = secrets.hy2EntryUserPasswords?.[hy2UserName] ?? row.token;
    out.push({ hy2UserName, password });
  }
  return out;
}

function buildSubscriberLinks(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  row: SubDbRow,
): string[] {
  const built = enrichRelaySubscriberArtifacts(
    config,
    secrets,
    { displayName: row.display_name, token: row.token },
    buildRelaySubscriberArtifacts(config, secrets, { displayName: row.display_name, token: row.token }),
  );
  const plain = Buffer.from(built.linksB64Lines, "base64").toString("utf8").trim();
  return plain ? plain.split("\n").filter(Boolean) : [];
}

/** Provisioning-style full exit bundle (greenfield / docker e2e). */
export async function buildProvisionSubscriberExitFiles(input: {
  db: Database;
  relayPairId: number;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  onHostFiles: Record<string, string>;
  skipVisionSidecar?: boolean;
}): Promise<{ files: Record<string, string>; secrets: RelayPairSecrets }> {
  const result = await buildExitDeploySftpFiles(input);
  const activeCdn = activeCdnFallback(input.config);
  if (activeCdn) {
    const rows = loadSubscribers(input.db, input.relayPairId);
    const cdnSubs = rows.map((r) => ({
      token: r.token,
      disabled: r.disabled === 1,
      displayName: r.display_name,
    }));
    const cdnFiles: Record<string, string> = {};
    appendCdnFallbackExitFiles(cdnFiles, input.config, result.secrets, cdnSubs);
    const cdnConfigPath = xrayCdnConfigPath(activeCdn.serviceName);
    if (cdnFiles[cdnConfigPath]) {
      result.files[cdnConfigPath] = cdnFiles[cdnConfigPath];
    }
  }
  return result;
}

/** Adopted pair: only touch snapshots and live sidecar paths; never emit /root/vpn-subs/users/. */
export function buildAdoptedSubscriberApplyPatches(input: {
  db: Database;
  relayPairId: number;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  onHostFiles: Record<string, string>;
  mutation?: RelaySubscriberMutation;
}): { entry: Record<string, string>; exit: Record<string, string>; secrets: RelayPairSecrets } {
  let secrets = input.secrets;
  const entry: Record<string, string> = {};
  const exit: Record<string, string> = {};

  const liveEntryFast = input.onHostFiles["/etc/vpn-relay/fast.json"]?.trim();
  let snap = secrets.entryFastJsonSnapshot?.trim() ? secrets.entryFastJsonSnapshot! : liveEntryFast ?? "";
  if (snap && input.mutation && input.mutation.kind !== "update") {
    const rows = loadSubscribers(input.db, input.relayPairId);
    const mutation = input.mutation;
    const row =
      rows.find((r) => r.id === mutation.subId) ??
      (mutation.kind === "remove"
        ? ({
            id: mutation.subId,
            display_name: mutation.displayName,
            token: mutation.token,
            disabled: 0,
            traffic_upload: 0,
            traffic_download: 0,
            traffic_total: 0,
            traffic_expire: 0,
          } satisfies SubDbRow)
        : undefined);
    if (row) {
      const rotatePrev =
        input.mutation.kind === "rotate" ? input.mutation.previousToken : undefined;
      const hy2UserName = hy2UserNameForRow(row, secrets, { previousToken: rotatePrev });
      const password = secrets.hy2EntryUserPasswords?.[hy2UserName] ?? row.token;
      let patch;
      switch (input.mutation.kind) {
        case "add":
          patch = patchEntryFastJsonHy2Users(
            snap,
            { kind: "add", subscriber: { hy2UserName, password } },
            secrets,
          );
          break;
        case "remove":
          patch = patchEntryFastJsonHy2Users(snap, { kind: "remove", hy2UserName }, secrets);
          break;
        case "rotate": {
          const newPassword = row.token;
          secrets = {
            ...secrets,
            hy2EntryUserPasswords: {
              ...(secrets.hy2EntryUserPasswords ?? {}),
              [hy2UserName]: newPassword,
            },
          };
          patch = patchEntryFastJsonHy2Users(
            snap,
            { kind: "rotate", hy2UserName, newPassword },
            secrets,
          );
          break;
        }
        case "disable":
          if (input.mutation.enabled) {
            patch = patchEntryFastJsonHy2Users(
              snap,
              { kind: "add", subscriber: { hy2UserName, password } },
              secrets,
            );
          } else {
            patch = patchEntryFastJsonHy2Users(snap, { kind: "remove", hy2UserName }, secrets);
          }
          break;
        default:
          patch = patchEntryFastJsonHy2Users(
            snap,
            { kind: "sync", subscribers: enabledHy2Subscribers(input.db, input.relayPairId, secrets) },
            secrets,
          );
      }
      secrets = patch.secrets;
      if (patch.changed) {
        entry["/etc/vpn-relay/fast.json"] = patch.text;
        secrets = { ...secrets, entryFastJsonSnapshot: patch.text };
      }
    }
  }

  const subsLive =
    input.onHostFiles["/root/vpn-subs/subs-users.json"] ??
    input.config.adoption?.subsUsersJsonSnapshot?.trim();
  if (subsLive && input.mutation && input.mutation.kind !== "update") {
    const rows = loadSubscribers(input.db, input.relayPairId);
    const mutated = rows.find((r) => r.id === input.mutation!.subId);
    if (mutated || input.mutation.kind === "remove") {
      const row =
        mutated ??
        ({
          id: input.mutation.subId,
          display_name: input.mutation.displayName,
          token: input.mutation.token,
          disabled: 0,
          traffic_upload: 0,
          traffic_download: 0,
          traffic_total: 0,
          traffic_expire: 0,
        } satisfies SubDbRow);
      const links =
        input.mutation.kind === "add"
          ? buildSubscriberLinks(input.config, secrets, row)
          : [];
      const rotatePairs =
        input.mutation.kind === "rotate"
          ? collectRotateCredentialPairs({
              previousToken: input.mutation.previousToken,
              newToken: row.token,
              displayName: row.display_name,
              secrets,
              config: input.config,
              onHostFiles: {
                ...input.onHostFiles,
                ...(liveEntryFast ? { "/etc/vpn-relay/fast.json": liveEntryFast } : {}),
              },
            })
          : [];
      const patched = patchSubsUsersForMutation(
        subsLive,
        row,
        input.mutation,
        links,
        input.mutation.kind === "add"
          ? secrets.subscriberPanelEmailsByToken?.[row.token.toLowerCase()] ??
            secrets.subscriberPanelEmailsByToken?.[row.token]
          : undefined,
        input.mutation.kind === "rotate" ? rotatePairs : undefined,
      );
      if (patched && patched !== subsLive) {
        exit["/root/vpn-subs/subs-users.json"] = patched;
      }
    }
  }

  const hy2Path = sidecarHostPath(input.config, "hy2");
  const hy2bPath = sidecarHostPath(input.config, "hy2b");
  const tuicPath = sidecarHostPath(input.config, "tuic");
  const hosts = [hy2Path, hy2bPath].filter(Boolean) as string[];
  if (input.mutation && input.mutation.kind !== "update") {
    const rows = loadSubscribers(input.db, input.relayPairId);
    const row = rows.find((r) => r.id === input.mutation!.subId) ?? {
      display_name: input.mutation.kind === "remove" ? input.mutation.displayName : "",
      token: input.mutation.kind === "remove" ? input.mutation.token : "",
      id: input.mutation.subId,
      disabled: 0,
      traffic_upload: 0,
      traffic_download: 0,
      traffic_total: 0,
      traffic_expire: 0,
    };
    const rotatePrev =
      input.mutation.kind === "rotate" ? input.mutation.previousToken : undefined;
    const hy2UserName = hy2UserNameForRow(row, secrets, { previousToken: rotatePrev });
    const password =
      input.mutation.kind === "rotate"
        ? row.token
        : secrets.hy2EntryUserPasswords?.[hy2UserName] ?? row.token;
    for (const path of hosts) {
      const raw = input.onHostFiles[path] ?? "";
      if (!raw.trim()) continue;
      let mode: "add" | "remove" | "rotate" = "add";
      if (input.mutation.kind === "remove") mode = "remove";
      else if (input.mutation.kind === "rotate") mode = "rotate";
      else if (input.mutation.kind === "disable" && !input.mutation.enabled) mode = "remove";
      else if (input.mutation.kind === "disable" && input.mutation.enabled) mode = "add";
      const next = patchHy2YamlUserpass(raw, hy2UserName, password, mode);
      if (next && next !== raw) exit[path] = next.endsWith("\n") ? next : `${next}\n`;
    }
    const tuicRaw = tuicPath ? (input.onHostFiles[tuicPath] ?? "") : "";
    if (tuicRaw.trim() && tuicPath) {
      const rotatePrev = input.mutation.kind === "rotate" ? input.mutation.previousToken : undefined;
      const tuicIdentity = tuicIdentityForSubscriber(row, tuicRaw, rotatePrev);
      let tuicMode: "add" | "remove" | "rotate" = "add";
      if (input.mutation.kind === "remove") tuicMode = "remove";
      else if (input.mutation.kind === "rotate") tuicMode = "rotate";
      else if (input.mutation.kind === "disable" && !input.mutation.enabled) tuicMode = "remove";
      else if (input.mutation.kind === "disable" && input.mutation.enabled) tuicMode = "add";
      const tuicNext = patchTuicConfigUserInPlace(
        tuicRaw,
        tuicIdentity,
        row.token,
        tuicMode,
        rotatePrev,
      );
      if (tuicNext && tuicNext !== tuicRaw) exit[tuicPath] = tuicNext;
    }
  }

  const activeCdn = activeCdnFallback(input.config);
  if (activeCdn && input.mutation) {
    const rows = loadSubscribers(input.db, input.relayPairId);
    const cdnSubs = rows.map((r) => ({
      token: r.token,
      disabled: r.disabled === 1,
      displayName: r.display_name,
    }));
    const cdnFiles: Record<string, string> = {};
    appendCdnFallbackExitFiles(cdnFiles, input.config, secrets, cdnSubs);
    const cdnConfigPath = xrayCdnConfigPath(activeCdn.serviceName);
    if (cdnFiles[cdnConfigPath]) {
      exit[cdnConfigPath] = cdnFiles[cdnConfigPath];
    }
  }

  return { entry, exit, secrets };
}