#!/usr/bin/env bun
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withDefaultRelayConfig } from "../../apps/server/src/relay/defaults";
import { generateRelayPairSecrets } from "../../apps/server/src/relay/keys";
import { renderEntryRelayFiles, renderExitRelayFiles } from "../../apps/server/src/relay/renderRelayBundle";
import { renderHy2ServerYaml } from "../../apps/server/src/relay/relaySidecarAuth";

/** Fixed docker-e2e subscriber (no secrets — UUID only, hy2 userpass = token:token). */
export const E2E_DOCKER_SUBSCRIBER_TOKEN = "11111111-1111-4111-8111-111111111111";

export const e2eRelayConfig = () =>
  withDefaultRelayConfig({
    name: "e2e",
    entryUserspaceWireguard: false,
    entryAddresses: { ipv4: "172.30.0.10", ipv6: "fd90::10", wanInterface: "eth0" },
    exitAddresses: { ipv4: "172.30.0.20", ipv6: "fd90::20", wanInterface: "eth0", tlsName: "relay.test" },
    relayE2eDockerMode: true,
  });

export const mapFixturePath = (p: string) => p.replace(/^\//, "").replaceAll("/", "_");

export function buildE2eFixtureFileMaps(
  config: ReturnType<typeof e2eRelayConfig>,
  secrets: Awaited<ReturnType<typeof generateRelayPairSecrets>>,
): { entry: Record<string, string>; exit: Record<string, string> } {
  const entry = renderEntryRelayFiles(config, secrets).files;
  const exit = { ...renderExitRelayFiles(config, secrets).files };
  const hy2Subscriber = { token: E2E_DOCKER_SUBSCRIBER_TOKEN, disabled: false };
  const hy2E2eBase = renderHy2ServerYaml({
    listenPort: 443,
    obfsPassword: secrets.hy2ObfsPassword ?? "e2e-obfs",
    subscribers: [hy2Subscriber],
    ruSocksPort: 10881,
  });
  // Docker e2e has no xray socks on 10881 — direct-only ACL so hysteria stays up.
  exit["/opt/vpn-manager/test-hy2/config.yaml"] = hy2E2eBase.replace(
    /outbounds:[\s\S]*/m,
    `outbounds:
  - name: direct
    type: direct
acl:
  inline:
    - direct(all)
`,
  );
  exit["/opt/vpn-manager/test-hy2-b/config.yaml"] = renderHy2ServerYaml({
    listenPort: 16443,
    obfsPassword: secrets.hy2ObfsPasswordB ?? "e2e-obfs-b",
    subscribers: [hy2Subscriber],
    ruSocksPort: 10881,
  });
  return { entry, exit };
}

const outDir = join(import.meta.dir, "fixtures");

async function writeFixturesToDisk() {
  mkdirSync(join(outDir, "entry"), { recursive: true });
  mkdirSync(join(outDir, "exit"), { recursive: true });

  const config = e2eRelayConfig();
  const secrets = await generateRelayPairSecrets();
  const maps = buildE2eFixtureFileMaps(config, secrets);

  for (const [p, c] of Object.entries(maps.entry)) {
    writeFileSync(join(outDir, "entry", mapFixturePath(p)), c);
  }
  writeFileSync(join(outDir, "e2e-subscriber-token.txt"), `${E2E_DOCKER_SUBSCRIBER_TOKEN}\n`);
  writeFileSync(join(outDir, "e2e-hy2-obfs.txt"), `${secrets.hy2ObfsPassword ?? "e2e-obfs"}\n`);
  writeFileSync(join(outDir, "secrets.json"), JSON.stringify(secrets, null, 2));
  for (const [p, c] of Object.entries(maps.exit)) {
    writeFileSync(join(outDir, "exit", mapFixturePath(p)), c);
  }
  console.log("fixtures ok:", outDir);
}

if (import.meta.main) {
  await writeFixturesToDisk();
}