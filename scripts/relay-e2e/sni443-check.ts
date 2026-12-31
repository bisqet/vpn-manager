#!/usr/bin/env bun
/**
 * SNI:443 stream front checks (docker e2e supplement).
 * Full proof paths (xray clients against entry:443) run in relay-docker when enabled.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");

const unit = spawnSync("bun", ["test", "apps/server/src/relay/sni443"], {
  cwd: ROOT,
  stdio: "inherit",
});
if (unit.status !== 0) process.exit(unit.status ?? 1);

const dockerfile = readFileSync(join(ROOT, "scripts/relay-e2e/Dockerfile.relay"), "utf8");
if (!dockerfile.includes("libnginx-mod-stream")) {
  console.error("Dockerfile.relay missing libnginx-mod-stream");
  process.exit(1);
}

if (process.env.DOCKER && process.env.SKIP_DOCKER_E2E !== "1") {
  const D = process.env.DOCKER;
  const ENTRY = "relay-e2e-entry-1";
  const probe = spawnSync(D, ["exec", ENTRY, "sh", "-c", "nginx -V 2>&1 | head -1"], {
    encoding: "utf8",
  });
  if (probe.status === 0 && !/stream/.test(probe.stdout ?? "")) {
    console.warn("sni443-check: nginx in entry container may lack stream (non-fatal)");
  }
}

console.log("sni443-check OK");