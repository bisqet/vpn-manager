/**
 * After render-fixtures: committed-style hand-built tree must match app render (zero drift).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { diffFileMaps, diffHasChanges } from "../../apps/server/src/relay/fileDiff";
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
  console.error("import-noop-check FAILED");
  if (diffHasChanges(entryDiff)) console.error("entry", entryDiff);
  if (diffHasChanges(exitDiff)) console.error("exit", exitDiff);
  process.exit(1);
}
console.log("import-noop-check OK");