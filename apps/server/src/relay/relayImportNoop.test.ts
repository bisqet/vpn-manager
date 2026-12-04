import { describe, expect, test } from "bun:test";
import { diffFileMaps, diffHasChanges } from "./fileDiff";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";

describe("import/diff no-op", () => {
  test("hand-built bundle identical to render yields no diff", async () => {
    const config = withDefaultRelayConfig({
      name: "imported",
      entryAddresses: { ipv4: "203.0.113.10", ipv6: "2001:db8::10", wanInterface: "eth0" },
      exitAddresses: { ipv4: "203.0.113.20", ipv6: "2001:db8::20", wanInterface: "eth0", tlsName: "exit.example" },
    });
    const secrets = await generateRelayPairSecrets();
    const entry = renderEntryRelayFiles(config, secrets).files;
    const exit = renderExitRelayFiles(config, secrets).files;
    const entryDiff = diffFileMaps(entry, { ...entry });
    const exitDiff = diffFileMaps(exit, { ...exit });
    expect(diffHasChanges(entryDiff)).toBe(false);
    expect(diffHasChanges(exitDiff)).toBe(false);
  });
});