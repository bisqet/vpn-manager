import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { insertRelaySubscriber } from "../db/relaySubscriberSecrets";
import { DEFAULT_TEST_MASTER_KEY, prepareProtectedDb, seedRelaySubscriber } from "../testHelpers/protectedSeed";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair } from "./portAllocator";
import { generateRelayPairSecrets } from "./keys";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import { buildRelayDesiredState } from "./relayDesiredState";
import { buildExitDeploySftpFiles } from "./relayExitSubsDeploy";
import type { SshExecFn } from "../vpn/sshExec";

const ENTRY_RULE_SUFFIX = "deploy-entry-marker.test";

function mockRelaySshStdout(script: string): string {
  const fetchPaths = [...script.matchAll(/echo "___FILE___([^"]+)___"/g)].map((m) => m[1]!);
  const lines: string[] = [];
  for (const p of fetchPaths) {
    lines.push(`___FILE___${p}___`, "___BYTES___0___", "___END___");
  }
  lines.push("___FETCH_DONE___");
  return `${lines.join("\n")}\n`;
}

const mockSsh: SshExecFn = async (opts) => ({
  code: 0,
  stdout: mockRelaySshStdout(opts.remoteScript ?? ""),
  stderr: "",
});

function seedRelayPairChainWithEntryRule(db: Database): { relayPairId: number } {
  db.query(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
     VALUES ('entry', '203.0.113.10', 22, 'root', x'00', x'00', 'working'),
            ('exit', '203.0.113.20', 22, 'root', x'00', x'00', 'working')`,
  ).run();
  const entryProfileId = 1;
  const exitProfileId = 2;
  const chainId = Number(db.query("INSERT INTO chains (name) VALUES ('chain-a')").run().lastInsertRowid);
  db.query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 0, ?)").run(
    chainId,
    entryProfileId,
  );
  db.query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 1, ?)").run(
    chainId,
    exitProfileId,
  );
  const hop0Id = db
    .query<{ id: number }, [number]>("SELECT id FROM chain_hops WHERE chain_id = ? AND position = 0")
    .get(chainId)!.id;
  const entryRoutingProfileId = Number(
    db
      .query(
        "INSERT INTO routing_profiles (name, chain_hop_id, default_action, termination_mode) VALUES (?, ?, ?, ?)",
      )
      .run("entry routing", hop0Id, "use_chain", "exit_only").lastInsertRowid,
  );
  db.query(
    "INSERT INTO rules (routing_profile_id, position, match_kind, match_value, action) VALUES (?, 0, 'domain', ?, 'block')",
  ).run(entryRoutingProfileId, `.${ENTRY_RULE_SUFFIX}`);
  const relayPairId = Number(
    db
      .query(
        `INSERT INTO relay_pairs (entry_profile_id, exit_profile_id, name, config_json, apply_status)
         VALUES (?, ?, 'pair', '{}', 'applied')`,
      )
      .run(entryProfileId, exitProfileId).lastInsertRowid,
  );
  return { relayPairId };
}

describe("exit sidecar deploy includes entry-hop routing", () => {
  test("buildExitDeploySftpFiles merges entry-hop block rule into Hy2 acl", async () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    prepareProtectedDb(db, DEFAULT_TEST_MASTER_KEY);
    const { relayPairId } = seedRelayPairChainWithEntryRule(db);
    const token = "m".repeat(32);
    seedRelaySubscriber(db, { relayPairId, displayName: "u", token });
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.20", tlsName: "relay.test" },
    });
    const secrets = await generateRelayPairSecrets();
    const { files } = await buildExitDeploySftpFiles({ db, relayPairId, config, secrets });
    const hy2 = files["/opt/vpn-manager/test-hy2/config.yaml"] ?? "";
    expect(hy2).toContain(`reject(suffix:${ENTRY_RULE_SUFFIX})`);
  });

  test("buildRelayDesiredState isolated exit Hy2 omits entry-hop rules when entry terminates locally", async () => {
    const masterKey = DEFAULT_TEST_MASTER_KEY;
    const db = new Database(":memory:");
    prepareProtectedDb(db, masterKey);
    const sshEnc = await encryptVpnPassword(masterKey, "pw");
    db.run(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('e', '203.0.113.10', 22, 'root', ?, ?),
              ('x', '203.0.113.20', 22, 'root', ?, ?)`,
      [sshEnc.ciphertext, sshEnc.nonce, sshEnc.ciphertext, sshEnc.nonce],
    );
    const entryId = 1;
    const exitId = 2;
    db.run(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json)
       VALUES (42, 'iso-entry-routing', ?, ?, '{}')`,
      [entryId, exitId],
    );
    const chainId = Number(db.query("INSERT INTO chains (name) VALUES ('iso-chain')").run().lastInsertRowid);
    db.query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 0, ?)").run(
      chainId,
      entryId,
    );
    db.query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 1, ?)").run(
      chainId,
      exitId,
    );
    const hop0Id = db
      .query<{ id: number }, [number]>("SELECT id FROM chain_hops WHERE chain_id = ? AND position = 0")
      .get(chainId)!.id;
    const entryRoutingProfileId = Number(
      db
        .query(
          "INSERT INTO routing_profiles (name, chain_hop_id, default_action, termination_mode) VALUES (?, ?, ?, ?)",
        )
        .run("entry", hop0Id, "use_chain", "early_terminate").lastInsertRowid,
    );
    db.query(
      "INSERT INTO rules (routing_profile_id, position, match_kind, match_value, action) VALUES (?, 0, 'domain', ?, 'block')",
    ).run(entryRoutingProfileId, `.${ENTRY_RULE_SUFFIX}`);

    const allocated = allocatePortsForPair(db, {
      pairId: 42,
      entryProfileId: entryId,
      exitProfileId: exitId,
      shareBackbone: false,
      yahooEnabled: true,
      yahooSlitokEnabled: true,
      chainGatewayPorts: true,
    });
    const config = withDefaultRelayConfig({
      name: "iso-entry-routing",
      shareBackbone: false,
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.20", tlsName: "relay.test" },
      allocatedPorts: allocated,
    });
    const secrets = await generateRelayPairSecrets();
    if (secrets.panelRealityByTag) {
      delete secrets.panelRealityByTag["relay-tcp-reality"];
    }
    const enc = await encryptRelaySecrets(masterKey, secrets);
    db.run(`UPDATE relay_pairs SET config_json = ?, secrets_ciphertext = ?, secrets_nonce = ? WHERE id = 42`, [
      JSON.stringify(config),
      enc.ciphertext,
      enc.nonce,
    ]);
    const token = "n".repeat(32);
    insertRelaySubscriber(db, {
      relayPairId: 42,
      displayName: "sub",
      token,
      linksB64Lines: "",
      xrayJson: "{}",
      singboxJson: "{}",
      clashJson: null,
      disabled: 0,
    });

    const state = await buildRelayDesiredState({
      db,
      relayPairId: 42,
      config,
      secrets,
      sshExec: mockSsh,
      entryConn: { host: "203.0.113.10", port: 22, user: "root", password: "x" },
      exitConn: { host: "203.0.113.20", port: 22, user: "root", password: "x" },
    });
    const hy2Key = Object.keys(state.exitDesired).find((p) => p.endsWith("/hy2/config.yaml"));
    expect(hy2Key).toBeDefined();
    expect(state.exitDesired[hy2Key!]).not.toContain(`reject(suffix:${ENTRY_RULE_SUFFIX})`);
  });
});