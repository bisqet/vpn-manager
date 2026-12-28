import { describe, expect, test } from "bun:test";
import { withDefaultRelayConfig } from "../defaults";
import { generateRelayPairSecrets } from "../keys";
import { renderEntryRelayFiles, renderExitRelayFiles } from "../renderRelayBundle";
import { backboneRuExitVlessUuidFromSyncKey } from "./vlessUuid";

const ENTRY_IP = "203.0.113.10";
const EXIT_IP = "198.51.100.20";

describe("renderBackboneXray ru-exit reverse path", () => {
  test("entry tier5-reverse-accept-in includes ru-exit@exit client and direct routing rule", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
    });
    const secrets = await generateRelayPairSecrets();
    const raw = renderEntryRelayFiles(config, secrets).files["/etc/vpn-relay/backbone.json"]!;
    const doc = JSON.parse(raw) as {
      inbounds: { tag: string; settings?: { clients?: { email: string }[] } }[];
      routing: { rules: { ruleTag?: string; user?: string[]; outboundTag?: string }[] };
    };
    const accept = doc.inbounds.find((i) => i.tag === "tier5-reverse-accept-in");
    expect(accept?.settings?.clients?.some((c) => c.email === "ru-exit@exit")).toBe(true);
    const ruRule = doc.routing.rules.find((r) => r.ruleTag === "ru-exit-direct");
    expect(ruRule).toMatchObject({ user: ["ru-exit@exit"], outboundTag: "direct" });
    const portalIdx = doc.routing.rules.findIndex((r) => r.ruleTag === "tier5-portal-route");
    const ruIdx = doc.routing.rules.findIndex((r) => r.ruleTag === "ru-exit-direct");
    expect(ruIdx).toBeGreaterThanOrEqual(0);
    expect(ruIdx).toBeLessThan(portalIdx);
  });

  test("exit routes ru-hub to ru-exit outbound when tier5 enabled", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
    });
    const secrets = await generateRelayPairSecrets();
    const ruExitUuid = backboneRuExitVlessUuidFromSyncKey(secrets.subscriptionSyncKey);
    const raw = renderExitRelayFiles(config, secrets).files["/etc/vpn-relay/backbone.json"]!;
    const doc = JSON.parse(raw) as {
      outbounds: { tag: string; settings?: { id?: string } }[];
      routing: { rules: { inboundTag?: string[]; outboundTag?: string }[] };
    };
    expect(doc.outbounds.some((o) => o.tag === "ru-exit")).toBe(true);
    const ruOutbound = doc.outbounds.find((o) => o.tag === "ru-exit");
    expect(ruOutbound?.settings?.id).toBe(ruExitUuid);
    expect(doc.routing.rules[0]).toMatchObject({ inboundTag: ["ru-hub"], outboundTag: "ru-exit" });
  });
});