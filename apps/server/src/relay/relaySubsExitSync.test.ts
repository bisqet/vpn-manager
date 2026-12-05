import { expect, test } from "bun:test";
import { withDefaultRelayConfig } from "./defaults";
import { renderExitSubsBuildScript, renderExitSubsUsersJson } from "./relaySubsExitSync";

test("subs exit sync scripts", () => {
  const config = withDefaultRelayConfig({
    name: "t",
    entryAddresses: { ipv4: "203.0.113.1" },
    exitAddresses: { ipv4: "203.0.113.2" },
  });
  expect(renderExitSubsBuildScript()).toContain("bundle.tar.gz");
  expect(renderExitSubsUsersJson(config, [{ displayName: "a", token: "t".repeat(20) }])).toContain("users");
});