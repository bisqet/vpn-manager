import { describe, expect, test } from "bun:test";
import { diffFileMaps, relayApplyContentEqual } from "./fileDiff";
import { filterChangedFiles } from "./relayApplyPaths";

describe("relayApplyContentEqual strict apply", () => {
  test("TOML key moved between tables is not equal for apply", () => {
    const a = `[server]\nport = 1\n`;
    const b = `[client]\nport = 1\n`;
    const path = "/etc/vpn-relay/rathole-server.toml";
    expect(relayApplyContentEqual(path, a, b)).toBe(false);
    const diff = diffFileMaps({ [path]: a }, { [path]: b });
    expect(diff[0]!.changeKind).toBe("functional");
  });

  test("Python indentation change is not equal for apply but may classify cosmetic in diff", () => {
    const path = "/usr/local/lib/vpn-subs/server.py";
    const a = "def run():\n    return 1\n";
    const b = "def run():\n  return 1\n";
    expect(relayApplyContentEqual(path, a, b)).toBe(false);
    const diff = diffFileMaps({ [path]: a }, { [path]: b });
    expect(diff[0]!.changeKind).toBe("cosmetic");
  });

  test("shell hash inside double quotes is not stripped for apply", () => {
    const path = "/usr/local/sbin/vpn-relay-fw.sh";
    const a = 'echo "foo # bar"\n';
    const b = 'echo "foo"\n';
    expect(relayApplyContentEqual(path, a, b)).toBe(false);
    expect(filterChangedFiles({ [path]: a }, { [path]: b })[path]).toBe(a);
  });

  test("trailing newline normalization only for apply", () => {
    const path = "/etc/vpn-relay/fast.json";
    const body = '{"x":1}';
    expect(relayApplyContentEqual(path, `${body}\n`, body)).toBe(true);
    expect(relayApplyContentEqual(path, body, `${body}\n\n`)).toBe(true);
  });
});