import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair } from "./portAllocator";
import { generateRelayPairSecrets } from "./keys";
import { planEntryTermination } from "./relayEntryTermination";
import { buildRelayRenderContext } from "./relayRenderContext";
import { renderXrayTieredEntryFiles } from "./xrayTieredBackbone/renderBundle";
import { backboneLayout } from "./relayBackboneLayout";
import { prepareProtectedDb, DEFAULT_TEST_MASTER_KEY } from "../testHelpers/protectedSeed";

const PAIR2_ENTRY = 6;
const PAIR2_EXIT = 5;

function earlyTerminateHarnessConfig(db: Database) {
  prepareProtectedDb(db, DEFAULT_TEST_MASTER_KEY);
  db.query(
    `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
     VALUES (?, 'e', 'h', 22, 'root', x'00', x'00', 'working'),
            (?, 'x', 'h', 22, 'root', x'00', x'00', 'working')`,
  ).run(PAIR2_ENTRY, PAIR2_EXIT);
  db.query(
    `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, apply_status)
     VALUES (2, 'pair-2', ?, ?, '{}', 'applied')`,
  ).run(PAIR2_ENTRY, PAIR2_EXIT);
  const allocatedPorts = allocatePortsForPair(db, {
    pairId: 2,
    entryProfileId: PAIR2_ENTRY,
    exitProfileId: PAIR2_EXIT,
    shareBackbone: true,
    yahooEnabled: true,
    yahooSlitokEnabled: true,
    chainGatewayPorts: true,
  });
  return withDefaultRelayConfig({
    name: "pair-2",
    shareBackbone: true,
    entryAddresses: { ipv4: "203.0.113.10" },
    exitAddresses: { ipv4: "203.0.113.20", tlsName: "relay.test" },
    allocatedPorts,
    relayE2eDockerMode: true,
    backboneTls: { domain: "relay.test", available: true, checkedAt: "2026-01-01T00:00:00.000Z" },
  });
}

describe("early_terminate entry backbone forwards", () => {
  test("omits fwd-* inbounds on terminated protocol public ports", async () => {
    const db = new Database(":memory:");
    const config = earlyTerminateHarnessConfig(db);
    const secrets = await generateRelayPairSecrets();
    const compiled = {
      entry: {
        terminationMode: "early_terminate" as const,
        defaultAction: "use_chain" as const,
        rules: [{ matchKind: "domain" as const, matchValue: ".early-term-probe.test", action: "direct" as const }],
      },
      exit: null,
    };
    const prevVision = process.env.RELAY_E2E_DOCKER_VISION;
    const prevTiered = process.env.RELAY_E2E_XRAY_TIERED_BACKBONE;
    process.env.RELAY_E2E_DOCKER_VISION = "1";
    process.env.RELAY_E2E_XRAY_TIERED_BACKBONE = "1";
  try {
    const plan = planEntryTermination(compiled, config, secrets);
    expect(plan.early).toBe(true);
    expect(plan.terminatedServices).toContain("vision");

    const ctx = buildRelayRenderContext({
      pairId: 2,
      entryProfileId: PAIR2_ENTRY,
      exitProfileId: PAIR2_EXIT,
      config,
    });
    const files = renderXrayTieredEntryFiles(config, secrets, ctx, {
      terminationPlan: plan,
      chainRouting: compiled,
      subscribers: [{ token: "subscriber-token", disabled: false }],
    });
    const layout = backboneLayout(ctx);
    const backbone = JSON.parse(files[layout.xrayConfigPath]!) as {
      inbounds: { tag?: string; port?: number; listen?: string }[];
    };

    const services = config.ratholeServices ?? [];
    const terminatedPorts = new Map<string, number>();
    for (const name of plan.terminatedServices) {
      const svc = services.find((s) => s.name === name);
      if (svc?.entryBindPort) terminatedPorts.set(name, svc.entryBindPort);
    }

    for (const name of plan.terminatedServices) {
      const tag = `fwd-${name}`;
      expect(backbone.inbounds.some((ib) => ib.tag === tag)).toBe(false);
    }
    for (const [name, port] of terminatedPorts) {
      const publicListeners = backbone.inbounds.filter(
        (ib) => ib.port === port && ib.listen !== "127.0.0.1" && ib.listen !== "localhost",
      );
      expect(publicListeners).toEqual([]);
    }

    const visionPort = terminatedPorts.get("vision");
    expect(visionPort).toBeDefined();
    expect(backbone.inbounds.find((ib) => ib.tag === "fwd-vision")).toBeUndefined();
    expect(backbone.inbounds.some((ib) => ib.port === visionPort && String(ib.tag).startsWith("fwd-"))).toBe(
      false,
    );
  } finally {
    if (prevVision === undefined) delete process.env.RELAY_E2E_DOCKER_VISION;
    else process.env.RELAY_E2E_DOCKER_VISION = prevVision;
    if (prevTiered === undefined) delete process.env.RELAY_E2E_XRAY_TIERED_BACKBONE;
    else process.env.RELAY_E2E_XRAY_TIERED_BACKBONE = prevTiered;
  }
  });
});