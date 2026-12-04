#!/usr/bin/env bun
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withDefaultRelayConfig } from "../../apps/server/src/relay/defaults";
import { generateRelayPairSecrets } from "../../apps/server/src/relay/keys";
import { renderEntryRelayFiles, renderExitRelayFiles } from "../../apps/server/src/relay/renderRelayBundle";

const outDir = join(import.meta.dir, "fixtures");
const mapPath = (p: string) => p.replace(/^\//, "").replaceAll("/", "_");

mkdirSync(join(outDir, "entry"), { recursive: true });
mkdirSync(join(outDir, "exit"), { recursive: true });

const config = withDefaultRelayConfig({
  name: "e2e",
  entryUserspaceWireguard: false,
  entryAddresses: { ipv4: "172.30.0.10", ipv6: "fd90::10", wanInterface: "eth0" },
  exitAddresses: { ipv4: "172.30.0.20", ipv6: "fd90::20", wanInterface: "eth0", tlsName: "relay.test" },
});
const secrets = await generateRelayPairSecrets();

for (const [p, c] of Object.entries(renderEntryRelayFiles(config, secrets).files)) {
  writeFileSync(join(outDir, "entry", mapPath(p)), c);
}
for (const [p, c] of Object.entries(renderExitRelayFiles(config, secrets).files)) {
  writeFileSync(join(outDir, "exit", mapPath(p)), c);
}
console.log("fixtures ok:", outDir);