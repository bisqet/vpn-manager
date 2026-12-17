import { describe, expect, test } from "bun:test";
import { patchHy2YamlUserpass } from "./relayHy2SidecarPatch";

const FULL_HY2 = `listen: :443
ignoreClientBandwidth: true
obfs:
  type: salamander
  salamander:
    password: synthetic-obfs-alpha
masquerade:
  type: proxy
  proxy:
    url: https://www.example.com/
    rewriteHost: true
auth:
  type: userpass
  userpass:
    user-alpha: "hy2-pass-alpha"
    user-beta: "hy2-pass-beta"
outbounds:
  - name: ruexit
    type: socks5
    socks5:
      addr: 127.0.0.1:10881
  - name: direct
    type: direct
acl:
  inline:
    - ruexit(suffix:ru)
    - direct(all)
tls:
  cert: /opt/vpn-manager/test-hy2/tls.crt
  key: /opt/vpn-manager/test-hy2/tls.key
`;

describe("patchHy2YamlUserpass", () => {
  test("preserves non-userpass sections verbatim on add", () => {
    const next = patchHy2YamlUserpass(FULL_HY2, "user-gamma", "hy2-pass-gamma", "add");
    expect(next).not.toBeNull();
    const head = next!.split("auth:")[0];
    expect(head).toBe(FULL_HY2.split("auth:")[0]);
    const tail = next!.slice(next!.indexOf("outbounds:"));
    expect(tail).toBe(FULL_HY2.slice(FULL_HY2.indexOf("outbounds:")));
    expect(next).toContain("user-gamma");
  });

  test("rotate updates password without shrinking file", () => {
    const next = patchHy2YamlUserpass(FULL_HY2, "user-beta", "rotated-pass", "rotate");
    expect(next).not.toBeNull();
    expect(next!.length).toBeGreaterThan(FULL_HY2.length - 20);
    expect(next).toContain('user-beta: "rotated-pass"');
    expect(next).toContain("ignoreClientBandwidth: true");
    expect(next).toContain("masquerade:");
  });

  test("uses 4-space userpass entry indent from live yaml", () => {
    const fourSpace = `auth:
  type: userpass
  userpass:
    alice: "pw-a"
outbounds:
  - name: direct
    type: direct
`;
    const next = patchHy2YamlUserpass(fourSpace, "bob", "pw-b", "add");
    expect(next).not.toBeNull();
    expect(next).toContain("    bob:");
    expect(next).not.toMatch(/\n  bob:/);
    expect(next).toContain("    alice:");
  });

  test("remove drops only target user line", () => {
    const next = patchHy2YamlUserpass(FULL_HY2, "user-beta", "", "remove");
    expect(next).not.toBeNull();
    expect(next).not.toContain("user-beta");
    expect(next).toContain("user-alpha");
    expect(next).toContain("acl:");
  });
});