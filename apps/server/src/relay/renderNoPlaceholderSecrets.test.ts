import { describe, expect, test } from "bun:test";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { renderExitSidecarAuthFiles } from "./relaySidecarAuth";
import { scanHostRenderForForbiddenLiterals } from "./relayRenderGuards";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";

describe("production host render secrets", () => {
  test("no hardcoded placeholder credentials in relay file bundles", async () => {
    const secrets = await generateRelayPairSecrets();
    const config = withDefaultRelayConfig({
      name: "scan",
      entryAddresses: { ipv4: "203.0.113.10", ipv6: "2001:db8::10", wanInterface: "eth0" },
      exitAddresses: { ipv4: "203.0.113.20", ipv6: "2001:db8::20", wanInterface: "eth0", tlsName: "exit.example" },
    });

    const subscriberCases: { token: string; disabled: boolean }[][] = [
      [],
      [{ token: "cccccccccccccccccccccccccccccccc", disabled: false }],
    ];

    for (const subscribers of subscriberCases) {
      const files: Record<string, string> = {
        ...renderEntryRelayFiles(config, secrets).files,
        ...renderExitRelayFiles(config, secrets).files,
        ...renderExitSidecarAuthFiles({ config, secrets, subscribers }).files,
      };
      const hits = scanHostRenderForForbiddenLiterals(files, config);
      expect(hits).toEqual([]);
    }
  });

  test("missing hy2 obfs fails exit render", async () => {
    const secrets = await generateRelayPairSecrets();
    delete (secrets as { hy2ObfsPassword?: string }).hy2ObfsPassword;
    const config = withDefaultRelayConfig({
      name: "x",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "t.example" },
    });
    expect(() => renderExitRelayFiles(config, secrets)).toThrow(/hy2ObfsPassword/);
  });
});