import { describe, expect, test } from "bun:test";
import { buildAdoptExistingPairFixture } from "./adoptExistingPairFixture";
import { diffFileMaps, diffHasChanges } from "./fileDiff";
import { applyRatholeServiceOrder } from "./liveImportMerge";
import {
  buildAdoptionFromLiveFiles,
  mergeImportedSecrets,
  parseSecretsFromEntryFiles,
  parseSecretsFromExitFiles,
  parseSubsUsersJson,
} from "./liveImportParse";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { mergeConfigAdoption } from "./liveImportMerge";

describe("adopt existing pair", () => {
  test("import round-trip yields no-op diff and preserves secrets", async () => {
    const { config, secrets } = buildAdoptExistingPairFixture();
    const liveEntry = renderEntryRelayFiles(config, secrets).files;
    const liveExit = renderExitRelayFiles(config, secrets).files;
    const importedSecrets = mergeImportedSecrets(
      parseSecretsFromEntryFiles(liveEntry),
      parseSecretsFromExitFiles(liveExit),
    );
    expect(importedSecrets.wgPresharedKeyB64).toBe(secrets.wgPresharedKeyB64);
    expect(importedSecrets.hy2ObfsPassword).toBe(secrets.hy2ObfsPassword);
    expect(importedSecrets.subscriptionSyncKey).toBe(secrets.subscriptionSyncKey);
    expect(importedSecrets.hy2EntryUserPasswords).toEqual(secrets.hy2EntryUserPasswords);

    let importedConfig = mergeConfigAdoption(config, buildAdoptionFromLiveFiles(liveEntry, liveExit));
    importedConfig = applyRatholeServiceOrder(
      importedConfig,
      liveEntry["/etc/vpn-relay/rathole-server.toml"] ?? "",
    );

    const reEntry = renderEntryRelayFiles(importedConfig, importedSecrets).files;
    const reExit = renderExitRelayFiles(importedConfig, importedSecrets).files;
    expect(diffHasChanges(diffFileMaps(liveEntry, reEntry))).toBe(false);
    expect(diffHasChanges(diffFileMaps(liveExit, reExit))).toBe(false);
  });

  test("parseSubsUsersJson accepts array shape with emails and links", () => {
    const raw = JSON.stringify([
      {
        name: "u1",
        token: "c".repeat(24),
        emails: ["a@example.com"],
        links: ["bGluaw=="],
        xray: { a: 1 },
        singbox: { b: 2 },
        clash: null,
      },
    ]);
    const users = parseSubsUsersJson(raw);
    expect(users).toHaveLength(1);
    expect(users[0]!.displayName).toBe("u1");
    expect(users[0]!.emails).toEqual(["a@example.com"]);
    expect(users[0]!.linksB64Lines).toBe("bGluaw==");
  });
});