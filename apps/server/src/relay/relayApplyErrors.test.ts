import { describe, expect, test } from "bun:test";
import {
  formatRelayApplyPhaseError,
  redactRelayApplyErrorMessage,
  shellSystemctlWithJournal,
  wrapPhaseScriptWithErrTrap,
} from "./relayApplyErrors";
import type { RelayPairSecrets } from "./types";

describe("relayApplyErrors", () => {
  test("ERR trap surfaces failing command text", () => {
    const script = wrapPhaseScriptWithErrTrap(`set -euo pipefail
missing_file() { test -f /tmp/vpnmgr-missing-apply-errors-test; }
missing_file
`);
    expect(script).toContain("trap ");
    expect(script).toContain("command failed");
    expect(script).toContain("test -f");
  });

  test("systemctl restart helper includes journalctl snippet", () => {
    const wrapped = shellSystemctlWithJournal("restart", "'vpn-relay-p9-entry.service'");
    expect(wrapped).toContain("journalctl -u 'vpn-relay-p9-entry.service'");
    expect(wrapped).toContain("exit 1");
    expect(wrapped).not.toMatch(/if ! if !/);
  });

  test("formatted message names side, label, and step title", () => {
    const msg = formatRelayApplyPhaseError({
      side: "exit",
      profileLabel: "eu-exit",
      phaseTitle: "Restart exit services",
      stdout: "",
      stderr: "command failed (exit 1): test -f /etc/x",
      exitCode: 1,
    });
    expect(msg).toContain("Exit server eu-exit:");
    expect(msg).toContain("Restart exit services failed.");
    expect(msg).toContain("test -f");
  });

  test("secrets are redacted in stored error text", () => {
    const secrets = {
      subscriptionSyncKey: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    } as RelayPairSecrets;
    const raw =
      "Exit server x: Deploy failed. journal shows token aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee leaked";
    const redacted = redactRelayApplyErrorMessage(raw, secrets);
    expect(redacted).not.toContain("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    expect(redacted).toContain("[redacted]");
  });
});