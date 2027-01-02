import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const activateScript = readFileSync(
  join(import.meta.dir, "../../../../scripts/relay-e2e/docker/e2e-relay-activate.sh"),
  "utf8",
);

describe("docker e2e exit activate", () => {
  test("restarting legacy e2e xray leaves tiered backbone and chain gateway running", () => {
    const chainGwStart = activateScript.indexOf("started exit chain-gw xray");
    expect(chainGwStart).toBeGreaterThan(0);
    const afterChainGw = activateScript.slice(chainGwStart);
    const e2eRestart = afterChainGw.slice(afterChainGw.indexOf("if [ -f /usr/local/etc/xray/e2e-config.json ]"));
    expect(e2eRestart).toContain('if [ "$tiered_exit" = "1" ]; then');
    expect(e2eRestart).toContain('pkill -f "xray run -c /usr/local/etc/xray/e2e-config.json"');
    expect(e2eRestart).toContain("exit chain gateway died while restarting e2e xray");
    const tieredBranch = e2eRestart.slice(
      e2eRestart.indexOf('if [ "$tiered_exit" = "1" ]; then'),
      e2eRestart.indexOf("else"),
    );
    expect(tieredBranch).not.toContain("pkill -x xray");
  });
});
