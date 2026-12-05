import { describe, expect, test } from "bun:test";
import { buildAdoptExistingPairFixture } from "./adoptExistingPairFixture";
import {
  buildBackupScript,
  EXIT_DEPLOY_ACTIVE_PATHS,
  relayBackupPathsForSide,
  renderedRelayRemotePaths,
} from "./relayApplyPaths";

describe("relay apply backup coverage", () => {
  test("backup script includes every rendered remote path", () => {
    const { config, secrets } = buildAdoptExistingPairFixture();
    const paths = renderedRelayRemotePaths(config, secrets);
    const all = [...paths.entry, ...paths.exit];
    expect(all.length).toBeGreaterThan(10);
    for (const p of all) {
      expect(p.startsWith("/")).toBe(true);
    }
    const script = buildBackupScript("2026-01-01T00-00-00", paths.entry);
    for (const p of paths.entry) {
      expect(script).toContain(`'${p}'`);
    }
  });

  test("exit backup includes deploy_configs activation paths", () => {
    const { config, secrets } = buildAdoptExistingPairFixture();
    const exitPaths = relayBackupPathsForSide("exit", config, secrets);
    for (const p of EXIT_DEPLOY_ACTIVE_PATHS) {
      expect(exitPaths).toContain(p);
    }
  });
});