import { describe, expect, test } from "bun:test";
import { buildAdoptExistingPairFixture } from "./adoptExistingPairFixture";
import { diffFileMaps, diffHasFunctionalChanges, redactForDiff } from "./fileDiff";
import { redactRelayConfigForApi } from "./relayDto";
import { encodeSubTxtBody } from "./subscriptionBuild";
import { parseDockerProbeJson } from "./liveImportDockerProbe";
import {
  panelAdoptionFromDockerProbe,
  secretsFromDockerProbe,
  subTxtBodyFromUserLinks,
} from "./liveImportParse";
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

function stripLegacyFastHostFiles(files: Record<string, string>): Record<string, string> {
  const out = { ...files };
  for (const p of [
    "/etc/vpn-relay/fast.json",
    "/etc/vpn-relay/fast.v4.json",
    "/etc/vpn-relay/fast.v6.json",
    "/usr/local/sbin/vpn-fast-check.sh",
    "/usr/local/sbin/vpn-fast-nat.sh",
  ]) {
    delete out[p];
  }
  return out;
}

describe("adopt existing pair", () => {
  test("import round-trip yields no-op diff and preserves secrets", async () => {
    const { config, secrets, entryFiles, exitFiles } = buildAdoptExistingPairFixture();
    const liveEntry = stripLegacyFastHostFiles(entryFiles);
    const liveExit = stripLegacyFastHostFiles(exitFiles);
    const { dockerProbeStdout } = buildAdoptExistingPairFixture();
    const probe = parseDockerProbeJson(dockerProbeStdout);
    const importedSecrets = mergeImportedSecrets(
      parseSecretsFromEntryFiles(entryFiles),
      parseSecretsFromExitFiles(exitFiles),
      secretsFromDockerProbe(probe),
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

    const reEntry = { ...renderEntryRelayFiles(importedConfig, importedSecrets).files };
    const reExit = { ...renderExitRelayFiles(importedConfig, importedSecrets).files };
    const entryDiff = diffFileMaps(reEntry, liveEntry, { includePreview: true });
    const exitDiff = diffFileMaps(reExit, liveExit, { includePreview: true });
    expect(diffHasFunctionalChanges(entryDiff)).toBe(false);
    expect(diffHasFunctionalChanges(exitDiff)).toBe(false);
    expect(entryDiff.every((e) => e.status === "same")).toBe(true);
    expect(exitDiff.every((e) => e.status === "same")).toBe(true);
    const structural = [...entryDiff, ...exitDiff].filter(
      (e) => e.status === "added" || e.status === "removed",
    );
    expect(structural).toHaveLength(0);
    const paddedKey = "c29tZV9wYWRkZWRfa2V5X2RhdGE=";
    expect(redactForDiff(`"private_key":"${paddedKey}"`)).not.toContain(paddedKey);
    for (const e of [...entryDiff, ...exitDiff]) {
      if (e.preview) {
        expect(e.preview).not.toContain("wgEntryPriv");
        expect(e.preview).not.toMatch(/"[A-Za-z0-9+/]{24,}={0,2}"/);
      }
    }
    const apiConfig = redactRelayConfigForApi(importedConfig);
    expect(JSON.stringify(apiConfig.adoption).length).toBeLessThan(4_000);
    expect(JSON.stringify(apiConfig)).not.toContain("entryFastRouteRules");
  });

  test("docker probe parses sidecars, panel DB, and hy2 obfs paths", () => {
    const { dockerProbeStdout } = buildAdoptExistingPairFixture();
    const probe = parseDockerProbeJson(dockerProbeStdout);
    expect(probe.panel.dbPath).toContain("x-ui.db");
    expect(probe.sidecar.hy2?.configPath).toBe("/root/test-hy2/config.yaml");
    expect(secretsFromDockerProbe(probe).hy2ObfsPassword).toBe("obfs-password-alpha");
    const panel = panelAdoptionFromDockerProbe(probe);
    expect(panel.panelCatalog[0]?.tag).toBe("relay-vision");
    expect(probe.sidecar.awg?.mode).toBe("systemd");
  });

  test("Hiddify b64 bundle decodes once to share link lines", () => {
    const plain = "vless://uuid@203.0.113.10:9443?encryption=none#user\n";
    const subTxt = encodeSubTxtBody(plain);
    expect(subTxt).toBe(Buffer.from(plain, "utf8").toString("base64"));
    expect(Buffer.from(subTxt, "base64").toString("utf8")).toBe(plain);
    const fromLinks = subTxtBodyFromUserLinks([Buffer.from("vless://x", "utf8").toString("base64")]);
    expect(Buffer.from(fromLinks, "base64").toString("utf8")).toBe("vless://x\n");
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
    expect(users[0]!.linksB64Lines).toBe(subTxtBodyFromUserLinks(["bGluaw=="]));
  });
});