import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
    mkdirSync(bin, { recursive: true });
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
});