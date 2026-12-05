import { describe, expect, test } from "bun:test";
import { filterChangedFiles } from "./relayApplyPaths";

describe("filterChangedFiles apply strictness", () => {
  test("shell comment drift is a apply-time change", () => {
    const desired = `#!/bin/bash
iptables -A FORWARD -j ACCEPT
`;
    const actual = `#!/bin/bash
# legacy comment

iptables -A FORWARD -j ACCEPT

`;
    const changed = filterChangedFiles(
      { "/usr/local/sbin/vpn-relay-fw.sh": desired },
      { "/usr/local/sbin/vpn-relay-fw.sh": actual },
    );
    expect(Object.keys(changed)).toHaveLength(1);
  });
});