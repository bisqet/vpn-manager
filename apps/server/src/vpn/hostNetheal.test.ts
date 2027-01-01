import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  patchInterfacesAllowHotplug,
  parseHostNethealInstallOutput,
  renderHostNethealCheckScript,
  renderHostNethealInstallerScript,
  renderInterfacesPatchShellFragment,
} from "./hostNetheal";

const SAMPLE_IFUPDOWN = `auto lo
iface lo inet loopback

auto ens3
iface ens3 inet static
    address 203.0.113.10/32
    gateway 10.0.0.1
    onlink
`;

describe("hostNetheal renderers", () => {
  test("patchInterfacesAllowHotplug inserts allow-hotplug after auto and is idempotent", () => {
    const first = patchInterfacesAllowHotplug(SAMPLE_IFUPDOWN);
    expect(first.changed).toBe(true);
    expect(first.interfaces).toEqual(["ens3"]);
    expect(first.content).toContain("auto ens3\nallow-hotplug ens3\n");
    expect(first.content).not.toContain("allow-hotplug lo");
    const otherLines = first.content.split("\n").filter((l) => !l.includes("allow-hotplug ens3"));
    expect(SAMPLE_IFUPDOWN.split("\n").every((l) => otherLines.includes(l) || l === "")).toBe(true);

    const second = patchInterfacesAllowHotplug(first.content);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  test("patchInterfacesAllowHotplug handles interfaces.d stanzas and skips lo", () => {
    const content = "auto eth0\niface eth0 inet dhcp\nauto lo\n";
    const patched = patchInterfacesAllowHotplug(content);
    expect(patched.interfaces).toEqual(["eth0"]);
    expect(patched.content.match(/allow-hotplug/g)?.length).toBe(1);
  });

  test("check script includes rate limit and forbids destructive actions", () => {
    const script = renderHostNethealCheckScript();
    expect(script).toContain("RATE_LIMIT_SEC=120");
    expect(script).toContain("vpn-manager-netheal");
    expect(script).toContain("ifdown --force");
    expect(script.toLowerCase()).not.toContain("ufw");
    expect(script.toLowerCase()).not.toContain("reboot");
    expect(script.toLowerCase()).not.toContain("systemctl restart ssh");
  });

  test("installer script contains systemd timer tuning", () => {
    const installer = renderHostNethealInstallerScript();
    expect(installer).toContain("OnBootSec=60s");
    expect(installer).toContain("OnUnitActiveSec=30s");
    expect(installer).toContain("AccuracySec=5s");
    expect(installer).toContain("vpn-manager-netheal.timer");
  });

  test("installed check script keeps shebang; systemd uses /bin/bash", () => {
    const installer = renderHostNethealInstallerScript();
    expect(installer).toContain("#!/bin/bash");
    expect(installer).toContain("ExecStart=/bin/bash /usr/local/sbin/vpn-manager-netheal");
    expect(installer).toContain("should_patch_interfaces_file");
    expect(installer).toContain("netheal-interfaces-backups");
  });

  test("rendered check script runs via shebang when executable", async () => {
    const work = mkdtempSync(join(tmpdir(), "netheal-exec-"));
    const bin = join(work, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "ifquery"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, "ifquery"), 0o755);
    const scriptPath = join(work, "vpn-manager-netheal");
    writeFileSync(scriptPath, renderHostNethealCheckScript());
    chmodSync(scriptPath, 0o755);
    expect(readFileSync(scriptPath, "utf8").startsWith("#!/bin/bash\n")).toBe(true);
    const proc = Bun.spawn([scriptPath], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(code).toBe(0);
    expect(err).toBe("");
  });

  test("parseHostNethealInstallOutput reads markers", () => {
    const stdout = `log line\n___NETHEAL___\nchangedInterfacesFile=1\ninterfaces=ens3,eth0\ntimerActive=1\n___NETHEAL_END___\n`;
    const parsed = parseHostNethealInstallOutput(stdout);
    expect(parsed).not.toBeNull();
    expect(parsed!.changedInterfacesFile).toBe(true);
    expect(parsed!.interfaces).toEqual(["ens3", "eth0"]);
    expect(parsed!.timerActive).toBe(true);
  });
});

describe("hostNetheal bash interfaces patch", () => {
  test("patch_interfaces_allow_hotplug_file is idempotent against a temp interfaces file", async () => {
    const work = mkdtempSync(join(tmpdir(), "netheal-"));
    const bin = join(work, "bin");
    const backupDir = join(work, "backups");
    mkdirSync(bin, { recursive: true });
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(
      join(bin, "ifquery"),
      `#!/bin/sh
if [ "$1" = "--list" ]; then exit 0; fi
exit 0
`,
    );
    chmodSync(join(bin, "ifquery"), 0o755);

    const ifacePath = join(work, "interfaces");
    writeFileSync(ifacePath, SAMPLE_IFUPDOWN);

    const fragment = renderInterfacesPatchShellFragment();
    const runPatch = `export PATH="${bin}:$PATH"
export VPN_MANAGER_NETHEAL_BACKUP_DIR="${backupDir}"
${fragment}
t1="$(patch_interfaces_allow_hotplug_file "${ifacePath}")"
t2="$(patch_interfaces_allow_hotplug_file "${ifacePath}")"
printf 't1=%s\\n' "$t1"
printf 't2=%s\\n' "$t2"
`;

    const proc = Bun.spawn(["bash", "-c", runPatch], { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code).toBe(0);
    expect(out.trim()).toBe("t1=ens3\nt2=");
    expect(err).toBe("");

    const onDisk = readFileSync(ifacePath, "utf8");
    const ts = patchInterfacesAllowHotplug(SAMPLE_IFUPDOWN);
    expect(onDisk).toBe(ts.content);
  });

  test("patch_interfaces_allow_hotplug_file preserves source file mode", async () => {
    const work = mkdtempSync(join(tmpdir(), "netheal-mode-"));
    const bin = join(work, "bin");
    const backupDir = join(work, "backups");
    mkdirSync(bin, { recursive: true });
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(
      join(bin, "ifquery"),
      `#!/bin/sh
if [ "$1" = "--list" ]; then exit 0; fi
exit 0
`,
    );
    chmodSync(join(bin, "ifquery"), 0o755);

    const ifacePath = join(work, "interfaces");
    writeFileSync(ifacePath, SAMPLE_IFUPDOWN);
    chmodSync(ifacePath, 0o644);
    const beforeMode = statSync(ifacePath).mode & 0o777;

    const fragment = renderInterfacesPatchShellFragment();
    const runPatch = `export PATH="${bin}:$PATH"
export VPN_MANAGER_NETHEAL_BACKUP_DIR="${backupDir}"
${fragment}
patch_interfaces_allow_hotplug_file "${ifacePath}" >/dev/null
`;

    const proc = Bun.spawn(["bash", "-c", runPatch], { stdout: "pipe", stderr: "pipe" });
    const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(code).toBe(0);
    expect(err).toBe("");
    const afterMode = statSync(ifacePath).mode & 0o777;
    expect(afterMode).toBe(beforeMode);
    const backupName = readdirSync(backupDir).find((n) => n.includes("vpn-manager.bak"));
    expect(backupName).toBeDefined();
    expect(readFileSync(join(backupDir, backupName!), "utf8")).toContain("auto ens3");
  });

  test("should_patch_interfaces_file skips vpn-manager backups and re-patch stays idempotent", async () => {
    const work = mkdtempSync(join(tmpdir(), "netheal-bak-"));
    const ifd = join(work, "interfaces.d");
    const bin = join(work, "bin");
    const backupDir = join(work, "backups");
    mkdirSync(ifd, { recursive: true });
    mkdirSync(bin, { recursive: true });
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(
      join(bin, "ifquery"),
      `#!/bin/sh
if [ "$1" = "--list" ]; then exit 0; fi
exit 0
`,
    );
    chmodSync(join(bin, "ifquery"), 0o755);

    const live = join(ifd, "50-cloud-init");
    const bogus = join(ifd, "50-cloud-init.vpn-manager.bak.123");
    writeFileSync(live, "auto eth0\niface eth0 inet dhcp\n");
    writeFileSync(bogus, "auto eth0\niface eth0 inet dhcp\n");
    const bogusBefore = readFileSync(bogus, "utf8");

    const fragment = renderInterfacesPatchShellFragment();
    const installerPaths = {
      interfacesMain: join(work, "interfaces"),
      interfacesDir: ifd,
      checkScript: join(work, "check.sh"),
      serviceUnit: join(work, "svc"),
      timerUnit: join(work, "tmr"),
    };
    writeFileSync(installerPaths.interfacesMain, "auto lo\niface lo inet loopback\n");

    const runInstall = `export PATH="${bin}:$PATH"
export VPN_MANAGER_NETHEAL_BACKUP_DIR="${backupDir}"
# Fake ifupdown host for installer branch
systemctl() { if [ "$1" = "is-enabled" ] && [ "$2" = networking ]; then return 0; fi; return 1; }
export -f systemctl
NETHEAL_INTERFACES_MAIN="${installerPaths.interfacesMain}"
NETHEAL_INTERFACES_D="${ifd}"
CHANGED_IFACES_FILE=0
IFACE_ACCUM=""
${fragment}
maybe_patch_file() {
  local f="$1"
  local touched=""
  touched="$(patch_interfaces_allow_hotplug_file "$f")" || exit 1
  if [ -n "$touched" ]; then CHANGED_IFACES_FILE=1; IFACE_ACCUM="$IFACE_ACCUM$touched"; fi
}
maybe_patch_file "$NETHEAL_INTERFACES_MAIN"
for f in "$NETHEAL_INTERFACES_D"/*; do
  [ -f "$f" ] || continue
  should_patch_interfaces_file "$(basename "$f")" || continue
  maybe_patch_file "$f"
done
for f in "$NETHEAL_INTERFACES_D"/*; do
  [ -f "$f" ] || continue
  should_patch_interfaces_file "$(basename "$f")" || continue
  maybe_patch_file "$f"
done
`;

    const proc = Bun.spawn(["bash", "-c", runInstall], { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code).toBe(0);
    expect(err).toBe("");
    expect(readFileSync(bogus, "utf8")).toBe(bogusBefore);
    expect(readFileSync(live, "utf8")).toContain("allow-hotplug eth0");
    expect(out.trim()).toBe("");
  });
});