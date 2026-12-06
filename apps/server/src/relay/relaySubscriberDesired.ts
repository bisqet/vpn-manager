import type { Database } from "bun:sqlite";
import { patchEntryFastJsonHy2Users, type EntryFastHy2Subscriber } from "./entryFastJsonPatch";
import { buildExitDeploySftpFiles } from "./relayExitSubsDeploy";
import { buildRelaySubscriberArtifacts } from "./relayExitSubscriptionBuild";
import { enrichRelaySubscriberArtifacts } from "./relaySubscriberRealityEnrich";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import { subsUsersJsonShape } from "./liveImportMerge";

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
): string {
  const map = secrets.hy2EntryUserPasswords ?? {};
  if (map[row.display_name]) return row.display_name;
  const byPassword = Object.entries(map).find(([, pw]) => pw === row.token);
  if (byPassword) return byPassword[0];
  const importedEmail = secrets.panelImportedClients?.find((c) => c.uuid?.toLowerCase() === row.token.toLowerCase());
  if (importedEmail?.email && map[importedEmail.email.split("@")[0] ?? ""]) {
    return importedEmail.email.split("@")[0]!;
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

function patchHy2YamlUserpass(
  raw: string,
  hy2UserName: string,
  password: string,
  mode: "add" | "remove" | "rotate",
): string | null {
  const blockRe = /(auth:\s*\n\s*type:\s*userpass\s*\n\s*userpass:\s*\n)([\s\S]*?)(\n[^\s])/m;
  const m = blockRe.exec(raw);
  if (!m) return null;
  const prefix = m[1]!;
  const body = m[2]!;
  const suffix = m[3]!;
  const lines = body.split("\n").filter((l) => l.trim().length > 0);
  const filtered = lines.filter((l) => !l.trim().startsWith(`${hy2UserName}:`));
  if (mode === "remove") {
    if (filtered.length === lines.length) return null;
    const nextBody = filtered.join("\n");
    return `${prefix}${nextBody}${nextBody ? "\n" : ""}${suffix}`;
  }
  const line = `    ${hy2UserName}: ${JSON.stringify(password)}`;
  const nextLines = [...filtered, line];
  const nextBody = nextLines.join("\n");
  return `${prefix}${nextBody}\n${suffix}`;
}

function patchSubsUsersJsonLive(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  liveRaw: string,
  row: SubDbRow,
  mutation: RelaySubscriberMutation,
): string | null {
  const { format } = subsUsersJsonShape(config, liveRaw);
  if (format !== "array") return null;
  let arr: Record<string, unknown>[];
  try {
    arr = JSON.parse(liveRaw) as Record<string, unknown>[];
  } catch {
    return null;
  }
  if (!Array.isArray(arr)) return null;

  if (mutation.kind === "remove") {
    const next = arr.filter((u) => String(u.token ?? "") !== row.token);
    if (next.length === arr.length) return null;
    return `${JSON.stringify(next, null, 2)}\n`;
  }

  if (mutation.kind === "rotate") {
    const prev = mutation.previousToken;
    const idx = arr.findIndex((u) => String(u.token ?? "") === prev);
    if (idx < 0) return null;
    const links = buildSubscriberLinks(config, secrets, row);
    const emails =
      row.display_name.includes("@") ? [row.display_name] : [`${row.display_name}@relay.local`];
    const updated = {
      ...arr[idx]!,
      name: row.display_name,
      token: row.token,
      emails,
      links,
    };
    const next = [...arr];
    next[idx] = updated;
    return `${JSON.stringify(next, null, 2)}\n`;
  }

  if (mutation.kind === "add" || mutation.kind === "update" || mutation.kind === "disable") {
    const links = buildSubscriberLinks(config, secrets, row);
    const emails =
      row.display_name.includes("@") ? [row.display_name] : [`${row.display_name}@relay.local`];
    const entryObj = {
      name: row.display_name,
      token: row.token,
      emails,
      links,
      upload: row.traffic_upload,
      download: row.traffic_download,
      total: row.traffic_total,
      expire: row.traffic_expire,
      xray: {},
      singbox: {},
      clash: null,
    };
    const idx = arr.findIndex((u) => String(u.token ?? "") === row.token);
    const next =
      idx >= 0
        ? arr.map((u, i) => (i === idx ? { ...u, ...entryObj } : u))
        : [...arr, entryObj];
    const normalized = `${JSON.stringify(next, null, 2)}\n`;
    const prevNormalized = `${JSON.stringify(arr, null, 2)}\n`;
    if (normalized === prevNormalized) return null;
    return normalized;
  }

  return null;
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

  const subsLive =
    input.onHostFiles["/root/vpn-subs/subs-users.json"] ??
    input.config.adoption?.subsUsersJsonSnapshot?.trim();
  if (subsLive && input.mutation) {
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
      const patched = patchSubsUsersJsonLive(input.config, secrets, subsLive, row, input.mutation);
      if (patched && patched !== subsLive) {
        exit["/root/vpn-subs/subs-users.json"] = patched;
      }
    }
  }

  const hy2Path = sidecarHostPath(input.config, "hy2");
  const hy2bPath = sidecarHostPath(input.config, "hy2b");
  const hosts = [hy2Path, hy2bPath].filter(Boolean) as string[];
  if (input.mutation) {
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
    const hy2UserName = hy2UserNameForRow(row, secrets);
    const password = secrets.hy2EntryUserPasswords?.[hy2UserName] ?? row.token;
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
  }

  return { entry, exit, secrets };
}