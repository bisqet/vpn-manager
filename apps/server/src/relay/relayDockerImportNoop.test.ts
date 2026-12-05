import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ENTRY_IMPORT_PATHS, EXIT_IMPORT_PATHS } from "./liveImportPaths";
import {
  applyRatholeServiceOrder,
  detectSidecarAdoptionsFromImportFiles,
  mergeConfigAdoption,
} from "./liveImportMerge";
import {
  buildAdoptionFromLiveFiles,
  mergeImportedSecrets,
  parseSecretsFromEntryFiles,
  parseSecretsFromExitFiles,
} from "./liveImportParse";
import { filterChangedFiles } from "./relayApplyPaths";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { withDefaultRelayConfig } from "./defaults";

const FIXTURE_ROOT = join(import.meta.dir, "../../../../scripts/relay-e2e/fixtures");

function fixtureDiskPath(role: "entry" | "exit", basename: string): string {
  return `/${basename.replace(/_/g, "/")}`;
}

function loadFixtureTree(role: "entry" | "exit"): Record<string, string> {
  const dir = join(FIXTURE_ROOT, role);
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir)) {
    out[fixtureDiskPath(role, name)] = readFileSync(join(dir, name), "utf8");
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

describe("relay docker fixtures import noop", () => {
  test("post-import render matches on-disk relay-e2e fixtures", () => {
    const entryTree = loadFixtureTree("entry");
    const exitTree = loadFixtureTree("exit");
    const entryImport = pick(ENTRY_IMPORT_PATHS, entryTree);
    const exitImport = pick(EXIT_IMPORT_PATHS, exitTree);

    let config = withDefaultRelayConfig({
      name: "e2e",
      relayE2eDockerMode: true,
      entryAddresses: { ipv4: "172.30.0.10", ipv6: "fd90::10", wanInterface: "eth0" },
      exitAddresses: { ipv4: "172.30.0.20", ipv6: "fd90::20", wanInterface: "eth0", tlsName: "relay.test" },
    });

    const fileAdoption = buildAdoptionFromLiveFiles(entryImport, exitImport);
    const sidecarAdoptions = detectSidecarAdoptionsFromImportFiles(exitImport);
    config = mergeConfigAdoption(config, { ...fileAdoption, sidecarAdoptions });
    config = applyRatholeServiceOrder(
      config,
      entryImport["/etc/vpn-relay/rathole-server.toml"] ?? "",
    );

    const secrets = mergeImportedSecrets(
      {},
      parseSecretsFromEntryFiles(entryImport),
      parseSecretsFromExitFiles(exitImport),
    );

    const entryDesired = renderEntryRelayFiles(config, secrets).files;
    let exitDesired = { ...renderExitRelayFiles(config, secrets).files };
    if (config.adoption?.skipExitSubsPipeline) {
      for (const p of Object.keys(exitDesired)) {
        if (p.startsWith("/root/vpn-subs/")) delete exitDesired[p];
      }
    }

    const entryChanged = Object.keys(filterChangedFiles(entryDesired, entryTree));
    const exitChanged = Object.keys(filterChangedFiles(exitDesired, exitTree));
    expect(entryChanged).toEqual([]);
    expect(exitChanged).toEqual([]);
  });
});