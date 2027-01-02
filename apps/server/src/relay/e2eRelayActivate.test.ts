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
    const e2eRestart = afterChainGw.slice(afterChainGw.indexOf("if docker_e2e_uses_monolith_xray"));
    expect(e2eRestart).toContain('if [ "$tiered_exit" = "1" ]; then');
    expect(e2eRestart).toContain('pkill -f "xray run -c /usr/local/etc/xray/e2e-config.json"');
    expect(e2eRestart).toContain("exit chain gateway died while restarting e2e xray");
    const tieredBranch = e2eRestart.slice(
      e2eRestart.indexOf('if [ "$tiered_exit" = "1" ]; then'),
      e2eRestart.indexOf("else"),
    );
    expect(tieredBranch).not.toContain("pkill -x xray");
  });

  test("legacy e2e xray uses pinned XRAY_BIN when present", () => {
    expect(activateScript).toContain('"$XRAY_BIN" run -test -format json -c /usr/local/etc/xray/e2e-config.json');
    expect(activateScript).toContain('"$XRAY_BIN" run -c /usr/local/etc/xray/e2e-config.json >>/tmp/e2e-monolith-xray.log');
    expect(activateScript).not.toContain("start_bg xray sh -c");
    expect(activateScript).toContain("/tmp/e2e-monolith-xray.log");
  });

  test("e2e xray start waits until yahoo port 51468 is free", () => {
    const start = activateScript.indexOf('"$XRAY_BIN" run -c /usr/local/etc/xray/e2e-config.json >>/tmp/e2e-monolith-xray.log');
    expect(start).toBeGreaterThan(0);
    const beforeStart = activateScript.slice(0, start);
    expect(beforeStart).toContain("tcp_port_held 51468");
    expect(activateScript).toContain("51468 still held before e2e xray start");
  });

  test("e2e xray start retries when yahoo bind fails", () => {
    const start = activateScript.indexOf('"$XRAY_BIN" run -c /usr/local/etc/xray/e2e-config.json >>/tmp/e2e-monolith-xray.log');
    expect(start).toBeGreaterThan(0);
    const aroundStart = activateScript.slice(Math.max(0, start - 800), start + 900);
    expect(aroundStart).toContain("retrying e2e xray start");
    expect(aroundStart).toContain("51468");
    expect(aroundStart).toContain("stop_legacy_e2e_monolith_xray");
  });

  test("e2e xray readiness accepts a config that does not listen on 42801", () => {
    const start = activateScript.indexOf('"$XRAY_BIN" run -c /usr/local/etc/xray/e2e-config.json >>/tmp/e2e-monolith-xray.log');
    expect(start).toBeGreaterThan(0);
    const ready = activateScript.slice(start, start + 700);
    expect(ready).toContain("e2e_xray_ready");
    expect(activateScript).toContain('cfg.get("inbounds")');
    expect(ready).not.toMatch(/ss -tlnp[^\n]*42801/);
  });

  test("yahoo port check treats only a listener as held", async () => {
    const heldFn = activateScript.slice(
      activateScript.indexOf("tcp_port_held()"),
      activateScript.indexOf("wait_tcp_port_free()"),
    );
    expect(heldFn).toContain("ss -tln");
    expect(heldFn).not.toContain("sock.bind");
    expect(activateScript).toContain("free_tcp_port 51468");
    const start = activateScript.indexOf('"$XRAY_BIN" run -c /usr/local/etc/xray/e2e-config.json >>/tmp/e2e-monolith-xray.log');
    const beforeStart = activateScript.slice(0, start);
    expect(beforeStart).toContain("free_tcp_port 51468");

    const port = 18000 + Math.floor(Math.random() * 1000);
    const setup = Bun.spawnSync([
      "python3",
      "-c",
      `
import socket, time
port = ${port}
srv = socket.socket(); srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("127.0.0.1", 0)); srv.listen(1)
cli = socket.socket(); cli.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
cli.bind(("127.0.0.1", port))
cli.connect(("127.0.0.1", srv.getsockname()[1]))
conn, _ = srv.accept()
cli.close(); conn.close(); srv.close()
time.sleep(0.2)
`,
    ]);
    expect(setup.exitCode).toBe(0);
    const free = Bun.spawnSync(["bash", "-lc", `${heldFn}\ntcp_port_held ${port}`]);
    expect(free.exitCode).not.toBe(0);

    const listener = Bun.spawn(["python3", "-c", `import socket,time; s=socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(("0.0.0.0", ${port})); s.listen(1); time.sleep(20)`], {
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      await Bun.sleep(200);
      const held = Bun.spawnSync(["bash", "-lc", `${heldFn}\ntcp_port_held ${port}`]);
      expect(held.exitCode).toBe(0);
    } finally {
      listener.kill();
    }
  });

  test("legacy e2e xray is skipped when vision sidecar config is installed", () => {
    expect(activateScript).toContain("docker_e2e_uses_monolith_xray");
    expect(activateScript).toContain("start_docker_e2e_vision_sidecars");
    expect(activateScript).toContain("/docker/e2e-restart-sidecar-unit.sh test-vless-vision.service");
    expect(activateScript).toContain("test-vless-vision-${pns}.service");
    expect(activateScript).toContain("/docker/e2e-restart-sidecar-unit.sh test-xray-exit.service");
  });
});

describe("docker e2e sidecar unit restart", () => {
  const restartScript = readFileSync(
    join(import.meta.dir, "../../../../scripts/relay-e2e/docker/e2e-restart-sidecar-unit.sh"),
    "utf8",
  );

  test("entry backbone unit avoids full entry activate on rollback", () => {
    expect(restartScript).toContain("restart_entry_backbone_xray_unit");
    expect(restartScript).not.toMatch(
      /vpn-backbone-bb-\*\.service[\s\S]*e2e-relay-activate\.sh entry/,
    );
    expect(restartScript).toContain("entry-hy2-p*.service");
  });

  test("entry vision unit restart waits for TCP listen without exit monolith stop", () => {
    expect(restartScript).toContain("restart_entry_vless_vision_cfg");
    expect(restartScript).toContain("wait_singbox_vless_tcp_listen");
    expect(restartScript).toContain("dump_entry_vision_failure");
    expect(restartScript).toContain("wait_public_port_released");
    expect(restartScript).toContain("pkill -x rathole");
    expect(restartScript).not.toMatch(
      /entry-vless-vision-p\*\.service[\s\S]*restart_vision_singbox_cfg/,
    );
  });

  test("tiered backbone and watch units avoid full exit activate on rollback", () => {
    expect(restartScript).toContain("restart_exit_backbone_xray_unit");
    expect(restartScript).not.toMatch(
      /vpn-backbone-watch-p\*\.service[\s\S]*e2e-relay-activate\.sh exit/,
    );
    expect(restartScript).not.toMatch(
      /vpn-backbone-xray-exit-bb-\*\.service[\s\S]*e2e-relay-activate\.sh exit/,
    );
  });

  test("monolith e2e xray runs -test before start and logs failures", () => {
    expect(activateScript).toContain("xray run -test failed for e2e-config.json");
    expect(activateScript).toContain("/tmp/e2e-monolith-xray.log");
    expect(activateScript).toContain("wait_e2e_xray_ports_free");
    expect(activateScript).toContain("free_e2e_xray_listeners");
    expect(activateScript).toContain("e2e xray 51468 sockets:");
    expect(activateScript).not.toContain("2>/dev/null >&2");
    const earlyTerminateCheck = readFileSync(
      join(import.meta.dir, "../../../../scripts/relay-e2e/early-terminate-check.ts"),
      "utf8",
    );
    expect(earlyTerminateCheck).toContain('inbound.tag === "xhttp-reality-in"');
    expect(earlyTerminateCheck).not.toContain('find((i) => /xhttp/i.test(i.tag ?? ""))');
  });
});

describe("docker e2e fail-closed backbone drop", () => {
  test("drop script blocks backbone ports and leaves the exit IP reachable", () => {
    const script = readFileSync(
      join(import.meta.dir, "../../../../scripts/relay-e2e/docker/early-terminate-drop-backbone.sh"),
      "utf8",
    );
    expect(script).toContain("--dport");
    expect(script).not.toContain('-d "$EXIT_IP" -j DROP');
    expect(script).not.toContain('-s "$EXIT_IP" -j DROP');
  });
});

describe("docker e2e entry activate", () => {
  test("entry activate starts entry TUIC sidecars", () => {
    const entryRole = activateScript.slice(
      activateScript.indexOf('if [ "$ROLE" = entry ]; then'),
      activateScript.indexOf('if [ "$ROLE" = "exit" ]; then'),
    );
    expect(entryRole).toContain("entry/tuic/config.json");
    expect(entryRole).toContain("started entry tuic");
  });

  test("entry activate waits for backbone xray and chain socks", () => {
    const entryRole = activateScript.slice(
      activateScript.indexOf('if [ "$ROLE" = entry ]; then'),
      activateScript.indexOf('if [ "$ROLE" = "exit" ]; then'),
    );
    expect(entryRole).toContain("entry backbone xray failed to stay running");
    expect(entryRole).toContain("chain-socks-in");
    expect(entryRole).toContain("backbone-active-routing.json");
    expect(entryRole).toContain("xray run -test failed for entry");
    expect(activateScript).toContain("rerunning entry backbone xray in foreground");
    expect(activateScript).toContain("entry backbone port already held");
  });

  test("exit activate waits for the chain gateway process", () => {
    const exitRole = activateScript.slice(activateScript.indexOf('if [ "$ROLE" = "exit" ]; then'));
    expect(exitRole).toContain("exit chain gateway failed to stay running");
  });

  test("entry activate starts entry vision and xray terminators", () => {
    const entryRole = activateScript.slice(
      activateScript.indexOf('if [ "$ROLE" = entry ]; then'),
      activateScript.indexOf('if [ "$ROLE" = "exit" ]; then'),
    );
    expect(entryRole).toContain("entry/vless-vision/config.json");
    expect(entryRole).toContain("started entry vision");
    expect(entryRole).toContain("entry/xray/config.json");
    expect(entryRole).toContain("started entry xray");
  });

  test("entry activate keeps tiered backbone dirs for exit_only revert", () => {
    const entryRole = activateScript.slice(
      activateScript.indexOf('if [ "$ROLE" = entry ]; then'),
      activateScript.indexOf('if [ "$ROLE" = "exit" ]; then'),
    );
    expect(entryRole).not.toContain("rm -rf \"$_tier_bb\"");
    expect(entryRole).toContain("/etc/vpn-relay/bb-*-entry/backbone.json");
  });
});

describe("docker e2e sidecar reload vision", () => {
  test("sidecar reload leaves vision on the local xray inbound", () => {
    const script = readFileSync(
      join(import.meta.dir, "../../../../scripts/relay-e2e/sidecar-reload-check.ts"),
      "utf8",
    );
    expect(script).toContain('process.env.RELAY_E2E_LOCAL_XRAY = "1"');
    expect(script).not.toContain('process.env.RELAY_E2E_DOCKER_VISION = "1"');
  });
});

describe("docker e2e adopted lifecycle rathole handoff", () => {
  test("adopted check clears harness backbone dirs before starting rathole", () => {
    const adopted = readFileSync(
      join(import.meta.dir, "../../../../scripts/relay-e2e/adopted-subscriber-lifecycle-check.ts"),
      "utf8",
    );
    const clearAt = adopted.indexOf("clearHarnessTieredBackbone()");
    const activateAt = adopted.indexOf('phaseLog("activate entry/exit stacks")');
    expect(clearAt).toBeGreaterThan(0);
    expect(activateAt).toBeGreaterThan(clearAt);
    expect(adopted).toContain("rm -rf /etc/vpn-relay/bb-*-entry");
    expect(adopted).toContain("rm -rf /etc/vpn-relay/bb-*-exit");
  });
});

describe("entry termination health probe", () => {
  test("health shell exports ENTRY_HEALTH env and probes backbone on exit_only", () => {
    const src = readFileSync(
      join(import.meta.dir, "entryTerminationHealthProbe.ts"),
      "utf8",
    );
    expect(src).toContain("ENTRY_HEALTH_HY2_SERVER");
    expect(src).toContain("probe_entry_backbone_active");
    expect(src).toContain("probe_entry_hy2_local");
  });
});

describe("docker e2e revert hysteria probe", () => {
  test("process check does not match the checker shell itself", () => {
    const probe = Bun.spawnSync([
      "bash",
      "-lc",
      'pgrep -a hysteria 2>/dev/null | grep -E "/opt/vpn-manager/sidecars/.*/entry/hy2(-b)?/config.yaml" || true',
    ]);
    expect(probe.stdout.toString()).not.toContain("entry/hy2");

    const revert = readFileSync(
      join(import.meta.dir, "../../../../scripts/relay-e2e/revert-harness-early-terminate.ts"),
      "utf8",
    );
    expect(revert).toContain("pgrep -a hysteria");
    expect(revert).not.toContain('pgrep -af "hysteria server"');
  });
});

describe("docker e2e systemctl stop", () => {
  const shim = join(import.meta.dir, "../../../../scripts/relay-e2e/docker/e2e-sidecar-systemctl");

  test("stop entry-hy2 kills that pair's entry hysteria process", async () => {
    const cfg = "/opt/vpn-manager/sidecars/p1/entry/hy2/config.yaml";
    const marker = `hysteria server -c ${cfg}`;
    const dummy = Bun.spawn(["bash", "-lc", `exec -a ${JSON.stringify(marker)} sleep 30`], {
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      for (let i = 0; i < 20; i++) {
        const seen = Bun.spawnSync(["pgrep", "-f", cfg]);
        if (seen.exitCode === 0) break;
        await Bun.sleep(50);
      }
      expect(Bun.spawnSync(["pgrep", "-f", cfg]).exitCode).toBe(0);

      const stop = Bun.spawnSync(["bash", shim, "stop", "entry-hy2-p1.service"]);
      expect(stop.exitCode).toBe(0);

      for (let i = 0; i < 20; i++) {
        if (Bun.spawnSync(["pgrep", "-f", cfg]).exitCode !== 0) break;
        await Bun.sleep(50);
      }
      expect(Bun.spawnSync(["pgrep", "-f", cfg]).exitCode).not.toBe(0);
    } finally {
      dummy.kill();
      Bun.spawnSync(["pkill", "-f", cfg]);
    }
  });

  test("is-active sees backbone and chain gateway processes", async () => {
    const cases = [
      {
        unit: "vpn-backbone-bb-1-2.service",
        marker: "xray run -c /etc/vpn-relay/bb-1-2-entry/backbone.json",
      },
      {
        unit: "vpn-backbone-xray-exit-bb-1-2.service",
        marker: "xray run -c /etc/vpn-relay/bb-1-2-exit/backbone.json",
      },
      {
        unit: "exit-chain-gw-p1.service",
        marker: "xray run -c /opt/vpn-manager/sidecars/p1/chain-gw/config.json",
      },
    ];
    for (const row of cases) {
      const dummy = Bun.spawn(["bash", "-lc", `exec -a ${JSON.stringify(row.marker)} sleep 30`], {
        stdout: "ignore",
        stderr: "ignore",
      });
      try {
        for (let i = 0; i < 20; i++) {
          if (Bun.spawnSync(["pgrep", "-f", row.marker]).exitCode === 0) break;
          await Bun.sleep(50);
        }
        const active = Bun.spawnSync(["bash", shim, "is-active", row.unit]);
        expect(active.stdout.toString().trim()).toBe("active");
        expect(active.exitCode).toBe(0);
      } finally {
        dummy.kill();
        Bun.spawnSync(["pkill", "-f", row.marker]);
      }
    }
  });

  test("is-active sees entry vision and xray terminator processes", async () => {
    const cases = [
      {
        unit: "entry-vless-vision-p1.service",
        marker: "sing-box run -c /opt/vpn-manager/sidecars/p1/entry/vless-vision/config.json",
      },
      {
        unit: "entry-xray-p1.service",
        marker: "xray run -c /opt/vpn-manager/sidecars/p1/entry/xray/config.json",
      },
    ];
    for (const row of cases) {
      const dummy = Bun.spawn(["bash", "-lc", `exec -a ${JSON.stringify(row.marker)} sleep 30`], {
        stdout: "ignore",
        stderr: "ignore",
      });
      try {
        for (let i = 0; i < 20; i++) {
          if (Bun.spawnSync(["pgrep", "-f", row.marker]).exitCode === 0) break;
          await Bun.sleep(50);
        }
        const active = Bun.spawnSync(["bash", shim, "is-active", row.unit]);
        expect(active.stdout.toString().trim()).toBe("active");
        expect(active.exitCode).toBe(0);
      } finally {
        dummy.kill();
        Bun.spawnSync(["pkill", "-f", row.marker]);
      }
    }
  });
});
