#!/usr/bin/env bun
/**
 * Seventh-pass synthetic checks (no real pair data): import/apply safety regressions.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const tests = [
  "apps/server/src/vpn/sshExecStream.test.ts",
  "apps/server/src/relay/relayRemote.test.ts",
  "apps/server/src/relay/relayApply.cosmetic.test.ts",
  "apps/server/src/relay/relayRemoteFileMeta.test.ts",
  "apps/server/src/relay/relayRollback.test.ts",
  "apps/server/src/relay/relayApply.noop.test.ts",
  "apps/server/src/routes/relayImport.test.ts",
  "apps/server/src/relay/applyPhases.e2eInject.test.ts",
];

const env = { ...process.env };
delete env.RELAY_E2E_LOCAL_XRAY;
delete env.RELAY_E2E_FORCE_EXIT_DEPLOY;
delete env.RELAY_E2E_INJECT_FAIL_PHASE;
const res = spawnSync("bun", ["test", ...tests], { cwd: ROOT, stdio: "inherit", env });
if (res.status !== 0) process.exit(res.status ?? 1);
console.log("seventh-pass-check OK");