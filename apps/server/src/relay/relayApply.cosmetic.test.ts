import { describe, expect, test } from "bun:test";
import { filterChangedFiles } from "./relayApplyPaths";

describe("filterChangedFiles cosmetic normalization", () => {
  test("treats shell comment and blank-line-only drift as unchanged", () => {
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
    expect(Object.keys(changed)).toHaveLength(0);
  });
});