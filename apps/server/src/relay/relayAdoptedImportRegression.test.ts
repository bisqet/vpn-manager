import { describe, expect, test, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { migrateTestDatabase } from "../db/testDatabase";
import { upsertRelaySubscriberImportRow } from "../db/relaySubscriberSecrets";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { buildAdoptExistingPairFixture } from "./adoptExistingPairFixture";
import { mockRemoteFetchStdout } from "./relayRemoteMock";
import {
  applyRatholeServiceOrder,
  mergeConfigAdoption,
  detectSidecarAdoptionsFromDockerProbe,
} from "./liveImportMerge";
import {
  buildAdoptionFromLiveFiles,
  enrichSubsUserTrafficFromPanel,
  mergeImportedSecrets,
  panelClientsFromDockerProbe,
  subscriberPanelEmailsByTokenFromSubsRaw,
  parseSecretsFromEntryFiles,
  parseSecretsFromExitFiles,
  parseSubsUsersJson,
  secretsFromDockerProbe,
} from "./liveImportParse";
import { parseDockerProbeJson } from "./liveImportDockerProbe";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import { withDefaultRelayConfig } from "./defaults";
import { applyRelayPair } from "./relayApply";
import { relayDryRunDiff } from "../routes/relayImport";
import type { SshExecFn } from "../vpn/sshExec";

const masterKey = crypto.getRandomValues(new Uint8Array(32));

describe("adopted import regression gate", () => {
  let db: Database;
  let sshExec: SshExecFn;
  let remoteFiles: Record<string, string>;
  let uploadCount = 0;
  let phaseScripts: string[] = [];
  let pairId = 1;

  beforeAll(async () => {
    const { config, secrets, entryFiles, exitFiles, dockerProbeStdout } = buildAdoptExistingPairFixture();
    const hy2Live = `listen: :443
obfs:
  type: salamander
  password: obfs-password-alpha
auth:
  type: userpass
  userpass:
    user-alpha: hy2-user-pass-alpha
`;
    exitFiles["/root/test-hy2/config.yaml"] = hy2Live;
    exitFiles["/etc/systemd/system/test-hy2.service"] = `[Service]
ExecStart=/usr/local/bin/hysteria server -c /root/test-hy2/config.yaml
`;

    db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrateTestDatabase(db, masterKey);
    const sshEnc = await encryptVpnPassword(masterKey, "pw");
    for (const label of ["entry", "exit"]) {
      db.query(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
         VALUES (?, ?, 22, 'root', ?, ?, 'working')`,
      ).run(label, `${label}.test`, sshEnc.ciphertext, sshEnc.nonce);
    }

    const probe = parseDockerProbeJson(dockerProbeStdout);
    const liveEntry = entryFiles;
    const liveExit = exitFiles;
    let importedConfig = mergeConfigAdoption(config, buildAdoptionFromLiveFiles(liveEntry, liveExit));
    importedConfig = mergeConfigAdoption(importedConfig, {
      sidecarAdoptions: detectSidecarAdoptionsFromDockerProbe(probe),
    });
    importedConfig = applyRatholeServiceOrder(
      importedConfig,
      liveEntry["/etc/vpn-relay/rathole-server.toml"] ?? "",
    );
    const importedSecrets = mergeImportedSecrets(
      secrets,
      parseSecretsFromEntryFiles(liveEntry),
      parseSecretsFromExitFiles(liveExit),
      secretsFromDockerProbe(probe),
      {
        panelImportedClients: panelClientsFromDockerProbe(
          probe,
          liveExit["/root/vpn-subs/subs-users.json"],
        ),
        subscriberPanelEmailsByToken: subscriberPanelEmailsByTokenFromSubsRaw(
          liveExit["/root/vpn-subs/subs-users.json"],
        ),
      },
    );
    importedSecrets.entryFastJsonSnapshot = liveEntry["/etc/vpn-relay/fast.json"];

    const enc = await encryptRelaySecrets(masterKey, importedSecrets);
    db.query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, apply_status)
       VALUES ('pair', 1, 2, ?, ?, ?, 'applied')`,
    ).run(JSON.stringify(withDefaultRelayConfig(importedConfig)), enc.ciphertext, enc.nonce);

    const subs = enrichSubsUserTrafficFromPanel(parseSubsUsersJson(liveExit["/root/vpn-subs/subs-users.json"]), probe);
    for (const s of subs) {
      upsertRelaySubscriberImportRow(db, {
        relayPairId: pairId,
        displayName: s.displayName,
        token: s.token,
        linksB64Lines: s.linksB64Lines,
        xrayJson: s.xrayJson,
        singboxJson: s.singboxJson,
        clashJson: s.clashJson,
        trafficUpload: s.trafficUpload,
        trafficDownload: s.trafficDownload,
        trafficTotal: s.trafficTotal,
        trafficExpire: s.trafficExpire,
      });
    }

    const renderedExit = renderExitRelayFiles(importedConfig, importedSecrets).files;
    const entryHostFiles = {
      ...renderEntryRelayFiles(importedConfig, importedSecrets).files,
      ...liveEntry,
    };
    const exitHostFiles = {
      ...renderedExit,
      ...liveExit,
      "/etc/vpn-relay/backbone.active": "v6\n",
      "/etc/vpn-relay/rathole-client.toml": renderedExit["/etc/vpn-relay/rathole-client.v6.toml"]!,
    };
    remoteFiles = { ...entryHostFiles, ...exitHostFiles };

    const mockFetchStdout = mockRemoteFetchStdout;

    sshExec = async ({ host, remoteScript }) => {
      phaseScripts.push(remoteScript);
      if (remoteScript.includes("owner.json")) {
        return { code: 0, stdout: "{}", stderr: "" };
      }
      if (remoteScript.includes("sha256sum")) {
        uploadCount += 1;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (remoteScript.includes("___META___")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      const files = host === "entry.test" ? entryHostFiles : exitHostFiles;
      return { code: 0, stdout: mockFetchStdout(remoteScript, files), stderr: "" };
    };
  });

  test("import + subscribers: wouldChange false and apply noop", async () => {
    const prevLocalXray = process.env.RELAY_E2E_LOCAL_XRAY;
    const prevForceXray = process.env.RELAY_E2E_ADOPTED_FORCE_XRAY;
    delete process.env.RELAY_E2E_LOCAL_XRAY;
    delete process.env.RELAY_E2E_ADOPTED_FORCE_XRAY;
    uploadCount = 0;
    phaseScripts = [];
    const diff = await relayDryRunDiff({
      db,
      masterKey,
      relayPairId: pairId,
      sshExec,
    });
    expect(diff.wouldChange).toBe(false);
    const result = await applyRelayPair({ db, masterKey, relayPairId: pairId, sshExec });
    expect(result.noop).toBe(true);
    expect(uploadCount).toBe(0);
    expect(phaseScripts.some((s) => s.includes("systemctl restart 'vpn-relay.service'"))).toBe(
      false,
    );
    for (const e of [...diff.entry, ...diff.exit]) {
      expect(e.path).not.toMatch(/bbbbbbbb/);
    }
    process.env.RELAY_E2E_LOCAL_XRAY = prevLocalXray;
    process.env.RELAY_E2E_ADOPTED_FORCE_XRAY = prevForceXray;
  });
});