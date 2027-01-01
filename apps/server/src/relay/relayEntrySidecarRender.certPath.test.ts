import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair } from "./portAllocator";
import { generateRelayPairSecrets } from "./keys";
import { buildRelayRenderContext } from "./relayRenderContext";
import { planEntryTermination } from "./relayEntryTermination";
import { renderEntrySidecarAuthFiles } from "./relayEntrySidecarRender";

describe("entry sidecar TLS paths", () => {
  test("uses entryCertPath when set and otherwise the copied entry tls files", async () => {
    const db = new Database(":memory:");
    migrate(db);
    db.query(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
       VALUES ('e', '203.0.113.10', 22, 'root', x'00', x'00', 'working'),
              ('x', '203.0.113.20', 22, 'root', x'00', x'00', 'working')`,
    ).run();
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json)
       VALUES (2, 'pair-2', 1, 2, '{}')`,
    ).run();
    const allocatedPorts = allocatePortsForPair(db, {
      pairId: 2,
      entryProfileId: 1,
      exitProfileId: 2,
      shareBackbone: true,
      yahooEnabled: true,
      yahooSlitokEnabled: true,
      chainGatewayPorts: true,
    });
    const secrets = await generateRelayPairSecrets();
    const compiled = {
      entry: {
        terminationMode: "early_terminate" as const,
        defaultAction: "use_chain" as const,
        rules: [{ matchKind: "domain" as const, matchValue: ".direct.test", action: "direct" as const }],
      },
      exit: null,
    };

    const copiedConfig = withDefaultRelayConfig({
      name: "pair-2",
      shareBackbone: true,
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.20", tlsName: "relay.test" },
      allocatedPorts,
      sidecarTls: {
        domain: "relay.test",
        verified: true,
        certPath: "/etc/letsencrypt/live/exit.example/fullchain.pem",
        keyPath: "/etc/letsencrypt/live/exit.example/privkey.pem",
      },
    });
    const copiedCtx = buildRelayRenderContext({
      pairId: 2,
      entryProfileId: 1,
      exitProfileId: 2,
      config: copiedConfig,
    });
    const copiedPlan = planEntryTermination(compiled, copiedConfig, secrets);
    const copied = renderEntrySidecarAuthFiles({
      config: copiedConfig,
      secrets,
      subscribers: [],
      ctx: copiedCtx,
      chainRouting: compiled,
      plan: copiedPlan,
    });
    const copiedHy2 = Object.entries(copied).find(([p]) => p.endsWith("/entry/hy2/config.yaml"))?.[1] ?? "";
    expect(copiedHy2).toContain("/opt/vpn-manager/sidecars/p2/entry/tls/tls.crt");
    expect(copiedHy2).not.toContain("/etc/letsencrypt/live/exit.example/fullchain.pem");

    const entryCertConfig = withDefaultRelayConfig({
      ...copiedConfig,
      sidecarTls: {
        ...copiedConfig.sidecarTls,
        entryCertPath: "/etc/letsencrypt/live/entry.example/fullchain.pem",
        entryKeyPath: "/etc/letsencrypt/live/entry.example/privkey.pem",
      },
    });
    const entryCtx = buildRelayRenderContext({
      pairId: 2,
      entryProfileId: 1,
      exitProfileId: 2,
      config: entryCertConfig,
    });
    const entryPlan = planEntryTermination(compiled, entryCertConfig, secrets);
    const rendered = renderEntrySidecarAuthFiles({
      config: entryCertConfig,
      secrets,
      subscribers: [],
      ctx: entryCtx,
      chainRouting: compiled,
      plan: entryPlan,
    });
    const hy2 = Object.entries(rendered).find(([p]) => p.endsWith("/entry/hy2/config.yaml"))?.[1] ?? "";
    expect(hy2).toContain("/etc/letsencrypt/live/entry.example/fullchain.pem");
    expect(hy2).toContain("/etc/letsencrypt/live/entry.example/privkey.pem");
  });
});
