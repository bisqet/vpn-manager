import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const PATCH_PY = join(ROOT, "patch_cdn_build.py");
const XRAY_INSTALL = join(ROOT, "install-cdn-xray-profile.sh");
const FIXTURE_BUILD = join(ROOT, "fixtures", "synthetic_build.py");

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function listFiles(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? listFiles(p, base) : [p.slice(base.length + 1)];
  });
}

describe("patch_cdn_build.py", () => {
  test("--dry-run writes no files under build directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-relay-dry-"));
    tempDirs.push(dir);
    cpSync(FIXTURE_BUILD, join(dir, "build.py"));
    const before = listFiles(dir);
    const r = spawnSync("python3", [PATCH_PY, join(dir, "build.py"), "--dry-run"], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("would-patch");
    const after = listFiles(dir);
    expect(after.sort()).toEqual(before.sort());
  });

  test("backup file mode matches build.py mode", () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-relay-backup-mode-"));
    tempDirs.push(dir);
    cpSync(FIXTURE_BUILD, join(dir, "build.py"));
    const buildPy = join(dir, "build.py");
    const backup = join(dir, "build.py.vpnmgr-legacy-relay.bak");
    chmodSync(buildPy, 0o600);
    const buildMode = statSync(buildPy).mode & 0o777;
    expect(spawnSync("python3", [PATCH_PY, buildPy, "--backup", backup], { encoding: "utf8" }).status).toBe(0);
    expect(statSync(backup).mode & 0o777).toBe(buildMode);
  });

  test("repairs add() call when helper exists but xray.json line is still unpatched", () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-relay-repair-add-"));
    tempDirs.push(dir);
    cpSync(FIXTURE_BUILD, join(dir, "build.py"));
    const buildPy = join(dir, "build.py");
    expect(spawnSync("python3", [PATCH_PY, buildPy], { encoding: "utf8" }).status).toBe(0);
    let text = readFileSync(buildPy, "utf8");
    text = text.replace(
      /json\.dumps\(_cdn_xray_profiles\(px, u\), ensure_ascii=False\)/,
      "json.dumps([px],ensure_ascii=False)",
    );
    writeFileSync(buildPy, text);
    expect(text).toContain("def _cdn_xray_profiles(px, u):");

    const apply = spawnSync("python3", [PATCH_PY, buildPy], { encoding: "utf8" });
    expect(apply.status).toBe(0);
    const finalText = readFileSync(buildPy, "utf8");
    expect(finalText.match(/def _cdn_xray_profiles\(px, u\):/g)?.length).toBe(1);
    expect(finalText).toContain("json.dumps(_cdn_xray_profiles(px, u), ensure_ascii=False)");
  });

  test("cmd_apply validates before backup; re-apply does not refresh backup bytes", () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-relay-apply-"));
    tempDirs.push(dir);
    cpSync(FIXTURE_BUILD, join(dir, "build.py"));
    const buildPy = join(dir, "build.py");
    const backup = join(dir, "build.py.vpnmgr-legacy-relay.bak");
    const original = readFileSync(buildPy);

    expect(spawnSync("python3", [PATCH_PY, buildPy, "--backup", backup], { encoding: "utf8" }).status).toBe(0);
    expect(readFileSync(backup).equals(original)).toBe(true);
    const firstBackup = readFileSync(backup);

    expect(spawnSync("python3", [PATCH_PY, buildPy, "--backup", backup], { encoding: "utf8" }).status).toBe(0);
    expect(readFileSync(backup).equals(firstBackup)).toBe(true);
  });

  test("cmd_unpatch reverses patch in place and preserves unrelated edits", () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-relay-unpatch-"));
    tempDirs.push(dir);
    cpSync(FIXTURE_BUILD, join(dir, "build.py"));
    const buildPy = join(dir, "build.py");
    const backup = join(dir, "build.py.vpnmgr-legacy-relay.bak");

    expect(spawnSync("python3", [PATCH_PY, buildPy, "--backup", backup], { encoding: "utf8" }).status).toBe(0);
    const edited = `# operator note\n${readFileSync(buildPy, "utf8")}`;
    writeFileSync(buildPy, edited);

    expect(spawnSync("python3", [PATCH_PY, buildPy, "--unpatch", "--backup", backup], { encoding: "utf8" }).status).toBe(0);
    expect(existsSync(backup)).toBe(false);
    const finalText = readFileSync(buildPy, "utf8");
    expect(finalText.startsWith("# operator note\n")).toBe(true);
    expect(finalText).toContain('json.dumps([px],ensure_ascii=False)');
    expect(finalText).not.toContain("_cdn_xray_profiles");
  });

  test("cmd_unpatch fails without modifying build.py when helper block is corrupted", () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-relay-unpatch-fail-"));
    tempDirs.push(dir);
    cpSync(FIXTURE_BUILD, join(dir, "build.py"));
    const buildPy = join(dir, "build.py");
    expect(spawnSync("python3", [PATCH_PY, buildPy], { encoding: "utf8" }).status).toBe(0);
    const beforeText = readFileSync(buildPy, "utf8");
    const corrupted = beforeText.replace(
      "# vpn-manager legacy-relay cdn xray patch",
      "# corrupted marker",
    );
    writeFileSync(buildPy, corrupted);
    const r = spawnSync("python3", [PATCH_PY, buildPy, "--unpatch"], { encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(readFileSync(buildPy, "utf8")).toBe(corrupted);
    expect(readFileSync(buildPy, "utf8")).not.toBe(beforeText);
  });
});

describe("install-cdn-xray-profile.sh patch failure cleanup", () => {
  test("removes copied module and backup on failed fresh patch", () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-relay-xray-fail-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "build.py"), "def cdn_link(u):\n  return 'x'\n");
    const r = spawnSync("bash", [XRAY_INSTALL, dir], { encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(existsSync(join(dir, "cdn_xray_profile.py"))).toBe(false);
    expect(existsSync(join(dir, "build.py.vpnmgr-legacy-relay.bak"))).toBe(false);
  });
});