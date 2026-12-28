import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { prepareProtectedDb } from "../testHelpers/protectedSeed";
import { withDefaultRelayConfig } from "../relay/defaults";
import { allocatePortsForPair } from "../relay/portAllocator";
import { generateRelayPairSecrets } from "../relay/keys";
import { buildRelayRenderContext } from "../relay/relayRenderContext";
import { buildRelayRollbackScript } from "../relay/relayRollback";
import { backboneLinkKey } from "../relay/isolation";

describe("manual isolated pair rollback script", () => {
  test("uses p<id> paths and units, not legacy vpn-relay.service", async () => {
    const db = new Database(":memory:");
    prepareProtectedDb(db);
    db.run(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (10, 'e', '127.0.0.1', 22, 'root', X'', X''), (20, 'x', '127.0.0.2', 22, 'root', X'', X'')`,
    );
    db.run(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json)
       VALUES (7, 'iso', 10, 20, '{}')`,
    );
    const allocated = allocatePortsForPair(db, {
      pairId: 7,
      entryProfileId: 10,
      exitProfileId: 20,
      shareBackbone: true,
      yahooEnabled: true,
      yahooSlitokEnabled: true,
    });
    const config = withDefaultRelayConfig({
      name: "iso-rollback",
      shareBackbone: true,
      entryAddresses: { ipv4: "198.51.100.10" },
      exitAddresses: { ipv4: "198.51.100.20", tlsName: "exit.example" },
      allocatedPorts: allocated,
    });
    const secrets = await generateRelayPairSecrets();
    const ctx = buildRelayRenderContext({
      pairId: 7,
      entryProfileId: 10,
      exitProfileId: 20,
      config,
    });
    const bbNs = backboneLinkKey(10, 20);

    const entryScript = buildRelayRollbackScript("2026-stamp", "entry", config, secrets, {
      renderCtx: ctx,
      xrayTieredBackbone: true,
    });
    const exitScript = buildRelayRollbackScript("2026-stamp", "exit", config, secrets, {
      renderCtx: ctx,
      xrayTieredBackbone: true,
    });

    for (const script of [entryScript, exitScript]) {
      expect(script).toContain("p7");
      expect(script).toContain(bbNs);
      expect(script).not.toContain("'vpn-relay.service'");
      expect(script).not.toContain("'vpn-fast.service'");
    }

    expect(entryScript).toContain(ctx.entry.systemd.entryRelay);
    expect(entryScript).toContain(ctx.entry.systemd.backbone);
    expect(exitScript).toContain(ctx.exit.systemd.sidecarHy2);
    expect(exitScript).toContain(ctx.exit.systemd.backboneXrayExit);
    expect(exitScript).not.toContain("vpn-ruexit-fw.service");
  });
});