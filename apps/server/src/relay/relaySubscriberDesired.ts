import type { Database } from "bun:sqlite";
import { patchEntryFastJsonHy2Users, type EntryFastHy2Subscriber } from "./entryFastJsonPatch";
import { buildExitDeploySftpFiles } from "./relayExitSubsDeploy";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import { subsUsersJsonShape } from "./liveImportMerge";

export type RelaySubscriberMutation =
  | { kind: "add"; subId: number }
  | { kind: "remove"; subId: number }
  | { kind: "rotate"; subId: number; previousToken: string }
  | { kind: "update"; subId: number }
  | { kind: "disable"; subId: number; enabled: boolean };

function sidecarHostPath(config: RelayPairConfig, slot: "hy2" | "hy2b" | "tuic"): string | undefined {
  const adopted = config.adoption?.sidecarAdoptions?.find((a) => a.slot === slot);
  return adopted?.hostConfigPath;
}

function hy2UserNameForRow(
  row: { display_name: string; token: string },
  secrets: RelayPairSecrets,
): string {
  const map = secrets.hy2EntryUserPasswords ?? {};
  if (map[row.display_name]) return row.display_name;
  const byToken = Object.entries(map).find(([, pw]) => pw && row.token);
  if (byToken) return byToken[0];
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

/** Provisioning-style full exit bundle (greenfield / docker e2e). */
export async function buildProvisionSubscriberExitFiles(input: {
  db: Database;
  relayPairId: number;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  onHostFiles: Record<string, string>;
}): Promise<{ files: Record<string, string>; secrets: RelayPairSecrets }> {
  return buildExitDeploySftpFiles(input);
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

  const snap = secrets.entryFastJsonSnapshot;
  if (snap?.trim() && input.mutation) {
    const rows = loadSubscribers(input.db, input.relayPairId);
    const row = rows.find((r) => r.id === input.mutation!.subId);
    if (row) {
      const hy2UserName = hy2UserNameForRow(row, secrets);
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
        case "rotate":
          patch = patchEntryFastJsonHy2Users(
            snap,
            {
              kind: "rotate",
              hy2UserName,
              newPassword: secrets.hy2EntryUserPasswords?.[hy2UserName] ?? row.token,
            },
            secrets,
          );
          break;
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
      if (patch.changed) entry["/etc/vpn-relay/fast.json"] = patch.text;
    }
  }

  const subsSnap = input.config.adoption?.subsUsersJsonSnapshot?.trim();
  if (subsSnap && input.mutation) {
    const { shape } = subsUsersJsonShape(input.config, subsSnap);
    if (shape === "array") {
      try {
        const arr = JSON.parse(subsSnap) as Record<string, unknown>[];
        const rows = loadSubscribers(input.db, input.relayPairId);
        const mutated = rows.find((r) => r.id === input.mutation!.subId);
        if (mutated && input.mutation.kind === "remove") {
          const next = arr.filter((u) => String(u.token ?? "") !== mutated.token);
          exit["/root/vpn-subs/subs-users.json"] = `${JSON.stringify(next, null, 2)}\n`;
        } else if (mutated && (input.mutation.kind === "add" || input.mutation.kind === "update")) {
          const exists = arr.some((u) => String(u.token ?? "") === mutated.token);
          const emails =
            mutated.display_name.includes("@") ? [mutated.display_name] : [`${mutated.display_name}@relay.local`];
          const entryObj = {
            name: mutated.display_name,
            token: mutated.token,
            emails,
            links: [] as string[],
            upload: mutated.traffic_upload,
            download: mutated.traffic_download,
            total: mutated.traffic_total,
            expire: mutated.traffic_expire,
            xray: {},
            singbox: {},
            clash: null,
          };
          const next = exists
            ? arr.map((u) => (String(u.token ?? "") === mutated.token ? { ...u, ...entryObj } : u))
            : [...arr, entryObj];
          exit["/root/vpn-subs/subs-users.json"] = `${JSON.stringify(next, null, 2)}\n`;
        }
      } catch {
        /* keep snapshot-only noop */
      }
    }
  }

  const hy2Path = sidecarHostPath(input.config, "hy2");
  const hy2bPath = sidecarHostPath(input.config, "hy2b");
  const hosts = [hy2Path, hy2bPath].filter(Boolean) as string[];
  for (const path of hosts) {
    const raw = input.onHostFiles[path] ?? "";
    if (!raw.trim()) continue;
    const subs = enabledHy2Subscribers(input.db, input.relayPairId, secrets);
    const userLines = subs.map((s) => `    ${s.hy2UserName}: ${s.password}`).join("\n");
    const next = raw.replace(
      /(auth:\s*\n\s*type:\s*userpass\s*\n\s*userpass:\s*\n)([\s\S]*?)(\n[^\s]|$)/m,
      `$1${userLines}\n$3`,
    );
    if (next !== raw) exit[path] = next.endsWith("\n") ? next : `${next}\n`;
  }

  return { entry, exit, secrets };
}