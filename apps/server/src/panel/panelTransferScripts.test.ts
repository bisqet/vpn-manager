import { describe, expect, test } from "bun:test";
import {
  missingToolIdsFromChecks,
  RELAY_RUNTIME_OPT_SUBDIRS,
  renderBootstrapDepsScript,
  renderRelayRuntimeDirsPreserveBeforeWipeShell,
  renderRelayRuntimeDirsRestoreAfterStageShell,
  renderResolvePanelTlsScript,
  renderReadRemoteStagedCommitScript,
  renderStageCodeFromArchiveScript,
  renderStageCodeScript,
} from "./panelTransferScripts";

describe("panelTransferScripts", () => {
  test("missingToolIdsFromChecks collects non-ok tool checks", () => {
    expect(
      missingToolIdsFromChecks([
        { id: "bun", status: "warn" },
        { id: "nginx", status: "ok" },
        { id: "git", status: "warn" },
      ]),
    ).toEqual(["bun", "git"]);
  });

  test("renderBootstrapDepsScript installs apt packages and bun when needed", () => {
    const script = renderBootstrapDepsScript(["bun", "nginx"]);
    expect(script).toContain("apt-get install -y");
    expect(script).toContain("nginx sqlite3 git");
    expect(script).toContain("bun.sh/install");
    expect(script).toContain("/usr/local/bin/bun");
  });

  test("renderStageCodeScript updates existing git repo and always rebuilds dist", () => {
    const script = renderStageCodeScript("/tmp/vpn-manager.bundle");
    expect(script).toContain("if [ -d .git ]; then");
    expect(script).toContain("git fetch '/tmp/vpn-manager.bundle' HEAD");
    expect(script).toContain("git checkout -f FETCH_HEAD");
    expect(script).toContain("find /opt/vpn-manager -mindepth 1 -maxdepth 1 -exec rm -rf {} +");
    expect(script).toContain("bun install --frozen-lockfile");
    expect(script).toContain("rm -rf apps/web/dist");
    expect(script).toContain("bun --cwd apps/web build");
    expect(script).not.toContain("DIST_PRESENT");
  });

  test("renderStageCodeFromArchiveScript unpacks archive and records commit", () => {
    const script = renderStageCodeFromArchiveScript("/tmp/code.tar.gz", "abc123");
    expect(script).toContain("tar -xzf '/tmp/code.tar.gz'");
    expect(script).toContain(".vpn-manager-staged-commit");
    expect(script).toContain("abc123");
    expect(script).toContain("bun --cwd apps/web build");
  });

  test("relay runtime preserve shell stashes and restores sidecars, geo, and test-*", () => {
    const stash = renderRelayRuntimeDirsPreserveBeforeWipeShell();
    const restore = renderRelayRuntimeDirsRestoreAfterStageShell();
    for (const sub of RELAY_RUNTIME_OPT_SUBDIRS) {
      expect(stash).toContain(`relay_runtime_stash ${sub}`);
      expect(stash).toContain('"$VM_ROOT/$name"');
      expect(restore).toContain("relay_runtime_restore_all");
    }
    expect(stash).toContain("relay_runtime_stash_test_glob");
    expect(stash).toContain('mktemp -d "$VM_PARENT/.vpn-manager-preserve.XXXXXX"');
    expect(stash).toContain("mv -T");
    expect(stash.indexOf("trap relay_runtime_restore_all EXIT")).toBeLessThan(
      stash.indexOf("relay_runtime_stash sidecars"),
    );
    expect(restore).toContain("trap - EXIT");
  });

  test("renderStageCodeFromArchiveScript preserves relay runtime dirs across wipe and tar", () => {
    const script = renderStageCodeFromArchiveScript("/tmp/code.tar.gz", "abc123");
    const tarIdx = script.indexOf("tar -xzf");
    const findIdx = script.indexOf('find "$VM_ROOT" -mindepth 1');
    const stashIdx = script.indexOf("relay_runtime_stash sidecars");
    const restoreAfterTarIdx = script.indexOf("relay_runtime_restore_all\ntrap - EXIT");
    expect(stashIdx).toBeGreaterThan(-1);
    expect(findIdx).toBeGreaterThan(stashIdx);
    expect(tarIdx).toBeGreaterThan(findIdx);
    expect(restoreAfterTarIdx).toBeGreaterThan(tarIdx);
    expect(restoreAfterTarIdx).toBeLessThan(script.indexOf(".vpn-manager-staged-commit"));
  });

  test("renderStageCodeScript preserves relay runtime dirs on git clone fallback wipe", () => {
    const script = renderStageCodeScript("/tmp/vpn-manager.bundle");
    const elseBranch = script.slice(script.indexOf("else"));
    expect(elseBranch).toContain("relay_runtime_stash sidecars");
    expect(elseBranch.indexOf("relay_runtime_stash")).toBeLessThan(
      elseBranch.indexOf("find /opt/vpn-manager -mindepth 1"),
    );
    expect(elseBranch.indexOf("git checkout -f HEAD")).toBeLessThan(
      elseBranch.indexOf("relay_runtime_restore_all"),
    );
  });

  test("renderReadRemoteStagedCommitScript prefers git over marker when both exist", () => {
    const script = renderReadRemoteStagedCommitScript();
    expect(script).toContain("/opt/vpn-manager/.vpn-manager-staged-commit");
    expect(script).toContain("git -C /opt/vpn-manager rev-parse HEAD");
    expect(script.indexOf("rev-parse HEAD")).toBeLessThan(
      script.indexOf(".vpn-manager-staged-commit"),
    );
  });

  test("renderResolvePanelTlsScript falls back to self-signed paths", () => {
    const script = renderResolvePanelTlsScript("panel.example.test");
    expect(script).toContain("openssl req -x509");
    expect(script).toContain("/etc/vpn-manager/tls/panel.example.test.crt");
    expect(script).toContain("subjectAltName=DNS:panel.example.test");
  });

});