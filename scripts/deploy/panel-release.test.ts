import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

const script = join(import.meta.dir, "panel-release.sh");

function run(cmd: string, env: Record<string, string>) {
  return spawnSync("bash", ["-c", cmd], {
    env: { ...process.env, ...env },
    encoding: "utf8",
    cwd: join(import.meta.dir, "../.."),
  });
}

describe("panel-release.sh", () => {
  test("activate rolls back symlink when post-start health check fails", () => {
    const root = mkdtempSync(join(tmpdir(), "panel-release-"));
    const releases = join(root, "releases");
    const active = join(root, "active");
    const state = join(root, "state");
    mkdirSync(releases, { recursive: true });
    mkdirSync(state, { recursive: true });
    mkdirSync(join(releases, "rel-a"), { recursive: true });
    mkdirSync(join(releases, "rel-b"), { recursive: true });
    writeFileSync(join(releases, "rel-a/RELEASE_ID"), "rel-a\n");
    writeFileSync(join(releases, "rel-b/RELEASE_ID"), "rel-b\n");

    const env = {
      VPN_MANAGER_RELEASES_DIR: releases,
      VPN_MANAGER_ACTIVE_LINK: active,
      VPN_MANAGER_RELEASE_STATE_DIR: state,
      VPN_MANAGER_RELEASE_MARKER: join(root, "marker"),
      VPN_MANAGER_RELEASE_TEST_MODE: "1",
      PATH: process.env.PATH ?? "/usr/bin",
    };

    run(`ln -sfn "${join(releases, "rel-a")}" "${active}"`, env);
    writeFileSync(join(state, "previous-release"), join(releases, "rel-a"));

    const activate = run(`bash "${script}" activate rel-b`, env);
    expect(activate.status).toBe(0);

    writeFileSync(join(state, "previous-release"), join(releases, "rel-b"));
    writeFileSync(join(state, "force-health-fail"), "1");
    mkdirSync(join(releases, "rel-c"), { recursive: true });
    writeFileSync(join(releases, "rel-c/RELEASE_ID"), "rel-c\n");
    const fail = run(`bash "${script}" activate rel-c`, env);
    expect(fail.status).not.toBe(0);
    const link = run(`readlink -f "${active}"`, env).stdout.trim();
    expect(link.endsWith("rel-b") || link.endsWith("rel-a")).toBe(true);
  });
});