/**
 * After render-fixtures: on-disk tree matches render; live-import adoption re-render is a no-op.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { diffFileMaps, diffHasChanges } from "../../apps/server/src/relay/fileDiff";
import { ENTRY_IMPORT_PATHS, EXIT_IMPORT_PATHS } from "../../apps/server/src/relay/liveImportPaths";
import {
  applyRatholeServiceOrder,
  detectSidecarAdoptionsFromImportFiles,
  mergeConfigAdoption,
} from "../../apps/server/src/relay/liveImportMerge";
import {
  buildAdoptionFromLiveFiles,
  mergeImportedSecrets,
  parseSecretsFromEntryFiles,
  parseSecretsFromExitFiles,
} from "../../apps/server/src/relay/liveImportParse";
import { filterChangedFiles } from "../../apps/server/src/relay/relayApplyPaths";
import { renderEntryRelayFiles, renderExitRelayFiles } from "../../apps/server/src/relay/renderRelayBundle";
import type { RelayPairSecrets } from "../../apps/server/src/relay/types";
import { buildE2eFixtureFileMaps, e2eRelayConfig, mapFixturePath } from "./render-fixtures";

const fixturesRoot = join(import.meta.dir, "fixtures");
const secrets = JSON.parse(readFileSync(join(fixturesRoot, "secrets.json"), "utf8")) as RelayPairSecrets;
const config = e2eRelayConfig();
const rendered = buildE2eFixtureFileMaps(config, secrets);

function loadRole(role: "entry" | "exit", paths: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const remote of Object.keys(paths)) {
    out[remote] = readFileSync(join(fixturesRoot, role, mapFixturePath(remote)), "utf8");
  }
  return out;
}

const entryOnDisk = loadRole("entry", rendered.entry);
const exitOnDisk = loadRole("exit", rendered.exit);
const entryDiff = diffFileMaps(rendered.entry, entryOnDisk);
const exitDiff = diffFileMaps(rendered.exit, exitOnDisk);

if (diffHasChanges(entryDiff) || diffHasChanges(exitDiff)) {
  console.error("import-noop-check FAILED: fixture vs fresh render");
  if (diffHasChanges(entryDiff)) console.error("entry", entryDiff);
  if (diffHasChanges(exitDiff)) console.error("exit", exitDiff);
  process.exit(1);
}

function fixtureDiskPath(basename: string): string {
  return `/${basename.replace(/_/g, "/")}`;
}

function loadFixtureTree(role: "entry" | "exit"): Record<string, string> {
  const dir = join(fixturesRoot, role);
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir)) {
    out[fixtureDiskPath(name)] = readFileSync(join(dir, name), "utf8");
  }
  return out;
}

function pick(paths: readonly string[], tree: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of paths) {
    if (tree[p] !== undefined) out[p] = tree[p];
  }
  return out;
}

const entryTree = loadFixtureTree("entry");
const exitTree = loadFixtureTree("exit");
const entryImport = pick(ENTRY_IMPORT_PATHS, entryTree);
const exitImport = pick(EXIT_IMPORT_PATHS, exitTree);

let adoptedConfig = e2eRelayConfig();
const fileAdoption = buildAdoptionFromLiveFiles(entryImport, exitImport);
const sidecarAdoptions = detectSidecarAdoptionsFromImportFiles(exitImport);
adoptedConfig = mergeConfigAdoption(adoptedConfig, { ...fileAdoption, sidecarAdoptions });
adoptedConfig = applyRatholeServiceOrder(
  adoptedConfig,
  entryImport["/etc/vpn-relay/rathole-server.toml"] ?? "",
);
const adoptedSecrets = mergeImportedSecrets(
  {},
  parseSecretsFromEntryFiles(entryImport),
  parseSecretsFromExitFiles(exitImport),
);

const entryDesired = renderEntryRelayFiles(adoptedConfig, adoptedSecrets).files;
let exitDesired = { ...renderExitRelayFiles(adoptedConfig, adoptedSecrets).files };
if (adoptedConfig.adoption?.skipExitSubsPipeline) {
  for (const p of Object.keys(exitDesired)) {
    if (p.startsWith("/root/vpn-subs/")) delete exitDesired[p];
  }
}
const entryChanged = Object.keys(filterChangedFiles(entryDesired, entryTree));
const exitChanged = Object.keys(filterChangedFiles(exitDesired, exitTree));
if (entryChanged.length > 0 || exitChanged.length > 0) {
  console.error("import-noop-check FAILED: post-import apply would change files", {
    entryChanged,
    exitChanged,
  });
  process.exit(1);
}

console.log("import-noop-check OK");