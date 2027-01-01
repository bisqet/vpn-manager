import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { withDefaultRelayConfig } from "./defaults";
import { buildRelayRenderContext } from "./relayRenderContext";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { renderExitSidecarAuthFiles } from "./relaySidecarAuth";
import { buildAdoptExistingPairFixture } from "./adoptExistingPairFixture";
import { renderBackboneWatchdogPy } from "./xrayTieredBackbone/renderWatchdog";
import type { PairAllocatedPorts, RelayPairSecrets } from "./types";

const GOLDEN_ROOT = join(import.meta.dir, "fixtures/exit-only-master");
const PR142_WATCHDOG_PATHS = new Set([
  "/usr/local/lib/vpn-backbone/watchdog.py",
]);

function loadGoldenBundle(name: string): Record<string, string> {
  const dir = join(GOLDEN_ROOT, name);
  const index = readFileSync(join(dir, "INDEX.txt"), "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const files: Record<string, string> = {};
  for (const path of index) {
    files[path] = readFileSync(join(dir, path.replaceAll("/", "__")), "utf8");
  }
  return files;
}

function assertByteIdentical(
  actual: Record<string, string>,
  golden: Record<string, string>,
  opts?: { allowPr142Watchdog?: boolean },
) {
  const actualPaths = Object.keys(actual).sort();
  const goldenPaths = Object.keys(golden).sort();
  expect(actualPaths).toEqual(goldenPaths);
  for (const path of goldenPaths) {
    if (opts?.allowPr142Watchdog && (PR142_WATCHDOG_PATHS.has(path) || path.includes("vpn-backbone-watchdog"))) {
      continue;
    }
    expect(actual[path], path).toBe(golden[path]);
  }
}

function assertNoStage2Paths(files: Record<string, string>) {
  for (const path of Object.keys(files)) {
    expect(path.includes("/entry/")).toBe(false);
    expect(path.includes("/chain-gw/")).toBe(false);
    expect(path.includes("entry-hy2")).toBe(false);
    expect(path.includes("exit-chain-gw")).toBe(false);
    expect(path.includes("install-entry-sidecars")).toBe(false);
  }
  const joined = Object.values(files).join("\n");
  expect(joined.includes("chain-socks-in")).toBe(false);
  expect(joined.includes("chain-dial-in")).toBe(false);
  expect(joined.includes("local-chain-gw")).toBe(false);
  expect(joined.includes("entry-selfsteal")).toBe(false);
}

function pair2Secrets(): RelayPairSecrets {
  return {
    ratholeToken: "tokentokentokentokentoke",
    noisePrivateKeyB64: "noisePrivKeyBase64=======",
    noisePublicKeyB64: "noisePubKeyB64==========",
    wgEntryPrivateKeyB64: "wgEntryPriv=============",
    wgEntryPublicKeyB64: "wgEntryPub==============",
    wgExitPrivateKeyB64: "wgExitPriv==============",
    wgExitPublicKeyB64: "wgExitPub===============",
    wgPresharedKeyB64: "psk-shared-key-base64padding==",
    ssRuexitPassword: "c3MyMDIycGFzc3dvcmQ=",
    subscriptionSyncKey: "synckey1234567890123456",
    hy2ObfsPassword: "obfs-password-alpha",
    hy2ObfsPasswordB: "obfs-password-beta",
    tuicTlsCertPath: "/opt/vpn-manager/test-tuic/tuic.crt",
    tuicTlsKeyPath: "/opt/vpn-manager/test-tuic/tuic.key",
    exitXrayVlessencDecryption: "none",
    exitXrayVlessencEncryption: "none",
    panelRealityByTag: {
      "relay-vision": { privateKeyB64: "a".repeat(43), publicKeyB64: "b".repeat(43), shortIds: ["abcd"] },
      "relay-selfsteal": { privateKeyB64: "c".repeat(43), publicKeyB64: "d".repeat(43), shortIds: ["ef01"] },
      "relay-xhttp-reality": { privateKeyB64: "e".repeat(43), publicKeyB64: "f".repeat(43), shortIds: ["1234"] },
      "relay-tcp-reality": { privateKeyB64: "g".repeat(43), publicKeyB64: "h".repeat(43), shortIds: ["5678"] },
      "relay-backbone-reality": { privateKeyB64: "i".repeat(43), publicKeyB64: "j".repeat(43), shortIds: ["9abc"] },
    },
  };
}

describe("exit_only render is byte-identical to master", () => {
  test("Pair-1-shaped adopted fixture matches master entry and exit files", () => {
    const pair1 = buildAdoptExistingPairFixture();
    const entry = renderEntryRelayFiles(pair1.config, pair1.secrets).files;
    const exit = renderExitRelayFiles(pair1.config, pair1.secrets).files;
    assertByteIdentical(entry, loadGoldenBundle("pair1-entry"));
    assertByteIdentical(exit, loadGoldenBundle("pair1-exit"));
    assertNoStage2Paths(entry);
    assertNoStage2Paths(exit);
  });

  test("Pair-2-shaped isolated fixture matches master including reload script", () => {
    const allocatedPorts = JSON.parse(
      readFileSync(join(GOLDEN_ROOT, "pair2-allocatedPorts.json"), "utf8"),
    ) as PairAllocatedPorts;
    const secrets = pair2Secrets();
    const config = withDefaultRelayConfig({
      name: "pair-2",
      shareBackbone: true,
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.20", tlsName: "relay.test" },
      allocatedPorts,
      backboneTls: { domain: "relay.test", available: true, checkedAt: "2026-01-01T00:00:00.000Z" },
    });
    const ctx = buildRelayRenderContext({
      pairId: 2,
      entryProfileId: 6,
      exitProfileId: 5,
      config,
    });
    const pairIds = { pairId: 2, entryProfileId: 6, exitProfileId: 5 };
    const exitOnlyRouting = {
      entry: { terminationMode: "exit_only" as const, defaultAction: "use_chain" as const, rules: [] },
      exit: { terminationMode: "exit_only" as const, defaultAction: "direct" as const, rules: [] },
    };
    const entry = renderEntryRelayFiles(config, secrets, undefined, [], ctx, pairIds, {
      chainRouting: exitOnlyRouting,
    }).files;
    const exit = renderExitRelayFiles(config, secrets, undefined, ctx, pairIds, {
      chainRouting: exitOnlyRouting,
    }).files;
    const sidecars = renderExitSidecarAuthFiles({
      config,
      secrets,
      subscribers: [{ token: "n".repeat(32), disabled: false }],
      ctx,
      entryRouting: exitOnlyRouting.entry,
      exitRouting: exitOnlyRouting.exit,
      entryLocalTermination: false,
    });

    const goldenEntry = loadGoldenBundle("pair2-entry");
    assertByteIdentical(entry, goldenEntry, { allowPr142Watchdog: true });
    assertByteIdentical(exit, loadGoldenBundle("pair2-exit"));
    assertByteIdentical(sidecars, loadGoldenBundle("pair2-sidecars"));
    assertNoStage2Paths(entry);
    assertNoStage2Paths(exit);
    assertNoStage2Paths(sidecars);

    expect(entry["/usr/local/lib/vpn-backbone/watchdog.py"]).toBe(renderBackboneWatchdogPy());
    expect(sidecars["/usr/local/sbin/vpn-relay-reload-sidecars-p2.sh"]).toBe(
      loadGoldenBundle("pair2-sidecars")["/usr/local/sbin/vpn-relay-reload-sidecars-p2.sh"],
    );
    expect(Object.keys(entry).some((p) => p.endsWith("watchdog.py"))).toBe(true);
    expect(readdirSync(join(GOLDEN_ROOT, "pair2-entry")).length).toBeGreaterThan(5);
  });
});
