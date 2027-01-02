import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { desiredFileSha256 } from "./relayRemoteSha256";
import { Database } from "bun:sqlite";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { DEFAULT_TEST_MASTER_KEY, prepareProtectedDb } from "../testHelpers/protectedSeed";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair } from "./portAllocator";
import { generateRelayPairSecrets } from "./keys";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import { insertRelaySubscriber } from "../db/relaySubscriberSecrets";
import { applyEntryTermination } from "./relayEntryTerminationApply";
import type { SftpUploadFile } from "../vpn/sshSftp";
import type { SshExecFn } from "../vpn/sshExec";

type HostFs = Record<string, string>;

const PAIR2_ENTRY_PROFILE_ID = 6;
const PAIR2_EXIT_PROFILE_ID = 5;

function seedEarlyPair(db: Database, mode: "exit_only" | "early_terminate") {
  db.query(
    `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
     VALUES (?, 'firstvds', 'entry.term.test', 22, 'root', x'00', x'00', 'working'),
            (?, 'avoro', 'exit.term.test', 22, 'root', x'00', x'00', 'working')`,
  ).run(PAIR2_ENTRY_PROFILE_ID, PAIR2_EXIT_PROFILE_ID);
  const chainId = Number(db.query("INSERT INTO chains (name) VALUES ('term-chain')").run().lastInsertRowid);
  db.query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 0, ?)").run(
    chainId,
    PAIR2_ENTRY_PROFILE_ID,
  );
  db.query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 1, ?)").run(
    chainId,
    PAIR2_EXIT_PROFILE_ID,
  );
  const hop0 = db.query<{ id: number }, [number]>("SELECT id FROM chain_hops WHERE chain_id = ? AND position = 0").get(chainId)!.id;
  const hop1 = db.query<{ id: number }, [number]>("SELECT id FROM chain_hops WHERE chain_id = ? AND position = 1").get(chainId)!.id;
  const rp0 = Number(
    db
      .query("INSERT INTO routing_profiles (name, chain_hop_id, default_action, termination_mode) VALUES (?, ?, ?, ?)")
      .run("entry", hop0, "use_chain", mode).lastInsertRowid,
  );
  db.query(
    "INSERT INTO routing_profiles (name, chain_hop_id, default_action, termination_mode) VALUES (?, ?, ?, ?)",
  ).run("exit", hop1, "direct", "exit_only");
  if (mode === "early_terminate") {
    db.query(
      "INSERT INTO rules (routing_profile_id, position, match_kind, match_value, action) VALUES (?, 0, 'domain', ?, 'direct')",
    ).run(rp0, ".early-term-probe.test");
  }
  return { chainId };
}

async function prepareDb(mode: "exit_only" | "early_terminate", dockerE2e = false) {
  const db = new Database(":memory:");
  prepareProtectedDb(db, DEFAULT_TEST_MASTER_KEY);
  const sshEnc = await encryptVpnPassword(DEFAULT_TEST_MASTER_KEY, "pw");
  const { chainId } = seedEarlyPair(db, mode);
  db.query("UPDATE vpn_profiles SET ssh_password_ciphertext = ?, ssh_password_nonce = ?").run(
    sshEnc.ciphertext,
    sshEnc.nonce,
  );
  db.query(
    `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, apply_status)
     VALUES (2, 'pair-2', ?, ?, '{}', 'applied')`,
  ).run(PAIR2_ENTRY_PROFILE_ID, PAIR2_EXIT_PROFILE_ID);
  const allocatedPorts = allocatePortsForPair(db, {
    pairId: 2,
    entryProfileId: PAIR2_ENTRY_PROFILE_ID,
    exitProfileId: PAIR2_EXIT_PROFILE_ID,
    shareBackbone: true,
    yahooEnabled: true,
    yahooSlitokEnabled: true,
    chainGatewayPorts: false,
  });
  const config = withDefaultRelayConfig({
    name: "pair-2",
    shareBackbone: true,
    entryAddresses: { ipv4: "203.0.113.10" },
    exitAddresses: { ipv4: "203.0.113.20", tlsName: "relay.test" },
    allocatedPorts,
    relayE2eDockerMode: dockerE2e,
    backboneTls: { domain: "relay.test", available: true, checkedAt: "2026-01-01T00:00:00.000Z" },
  });
  const secrets = await generateRelayPairSecrets();
  const enc = await encryptRelaySecrets(DEFAULT_TEST_MASTER_KEY, secrets);
  db.query("UPDATE relay_pairs SET config_json = ?, secrets_ciphertext = ?, secrets_nonce = ? WHERE id = 2").run(
    JSON.stringify(config),
    enc.ciphertext,
    enc.nonce,
  );
  return { db, chainId, config };
}

function makeRemote(opts?: { failValidate?: boolean; entryState?: string }) {
  const entry: HostFs = {
    "/opt/vpn-manager/sidecars/p2/tuic/tuic.crt": "EXITCERT",
    "/opt/vpn-manager/sidecars/p2/tuic/tuic.key": "EXITKEY",
  };
  const exit: HostFs = {
    "/opt/vpn-manager/sidecars/p2/tuic/tuic.crt": "EXITCERT",
    "/opt/vpn-manager/sidecars/p2/tuic/tuic.key": "EXITKEY",
  };
  if (opts?.entryState) {
    entry["/opt/vpn-manager/sidecars/p2/entry/state.json"] = opts.entryState;
  }
  const scripts: string[] = [];
  const uploads: { host: string; path: string }[] = [];

  const sshExec: SshExecFn = async ({ host, remoteScript, stdoutLimit }) => {
    scripts.push(`${host}:${remoteScript}`);
    const fs = host.includes("entry") ? entry : exit;
    for (const line of remoteScript.split("\n")) {
      const mv = line.match(/^mv -f '([^']+)' '([^']+)'$/);
      if (mv) {
        const from = mv[1]!;
        const to = mv[2]!;
        if (fs[from] != null) {
          fs[to] = fs[from];
          delete fs[from];
        }
      }
    }
    const captureLimit = stdoutLimit === 0 ? null : (stdoutLimit ?? 16_384);
    const finish = (result: { code: number; stdout: string; stderr: string }) => {
      if (captureLimit !== null && result.stdout.length > captureLimit) {
        throw new Error(
          `SSH stdout exceeded capture limit (${captureLimit} bytes); raise stdoutLimit or use SFTP for large payloads`,
        );
      }
      return result;
    };
    if (remoteScript.includes("xray") && remoteScript.includes("run -test") && opts?.failValidate) {
      return { code: 1, stdout: "", stderr: "invalid config" };
    }
    const cat = remoteScript.match(/base64 -w0 '([^']+)'/);
    if (cat) {
      const body = fs[cat[1]!];
      if (body == null) return finish({ code: 1, stdout: "", stderr: `missing ${cat[1]}` });
      return finish({ code: 0, stdout: Buffer.from(body, "utf8").toString("base64"), stderr: "" });
    }
    const read = remoteScript.match(/if \[ -f '([^']+)' \]; then cat '([^']+)'; else echo "__MISSING__"; fi/);
    if (read) {
      const body = fs[read[1]!];
      if (body == null) return finish({ code: 0, stdout: "__MISSING__", stderr: "" });
      return finish({ code: 0, stdout: body, stderr: "" });
    }
    if (remoteScript.includes("ENTRY_TERMINATION_HEALTH_OK")) {
      return finish({ code: 0, stdout: "ENTRY_TERMINATION_HEALTH_OK\n", stderr: "" });
    }
    if (remoteScript.includes("sha256sum") && remoteScript.includes(".vpnmgr-tmp-")) {
      return finish({ code: 0, stdout: "", stderr: "" });
    }
    if (remoteScript.includes("DIGEST_BEGIN_")) {
      const lines: string[] = [];
      const pathRe = /if \[ -f '([^']+)' \]; then echo "DIGEST_BEGIN_(\d+)"/g;
      let m: RegExpExecArray | null;
      while ((m = pathRe.exec(remoteScript)) !== null) {
        const path = m[1]!;
        const idx = m[2]!;
        const body = fs[path];
        lines.push(`DIGEST_BEGIN_${idx}`);
        lines.push(body == null ? "__MISSING__" : desiredFileSha256(body));
      }
      return finish({ code: 0, stdout: `${lines.join("\n")}\n`, stderr: "" });
    }
    return finish({ code: 0, stdout: "", stderr: "" });
  };

  const sftpUpload = async (
    conn: { host: string },
    files: SftpUploadFile[],
  ) => {
    const fs = conn.host.includes("entry") ? entry : exit;
    for (const file of files) {
      const body = typeof file.content === "string" ? file.content : Buffer.from(file.content).toString("utf8");
      fs[file.remotePath] = body;
      uploads.push({ host: conn.host, path: file.remotePath });
    }
  };

  return { entry, exit, scripts, uploads, sshExec, sftpUpload };
}

describe("applyEntryTermination rollback backup paths", () => {
  test("entry backup includes vision and xray systemd unit paths", () => {
    const src = readFileSync(join(import.meta.dir, "relayEntryTerminationApply.ts"), "utf8");
    const block = src.slice(
      src.indexOf("const entryBackupPaths"),
      src.indexOf("const exitBackupPaths"),
    );
    expect(block).toContain("entrySidecarVision");
    expect(block).toContain("entrySidecarXray");
  });

  test("docker e2e restart uses sidecar unit shim instead of full activate", () => {
    const src = readFileSync(join(import.meta.dir, "relayEntryTerminationApply.ts"), "utf8");
    const fn = src.slice(src.indexOf("function dockerAwareRestartScript"), src.indexOf("function buildTerminatorActiveSnapshotShell"));
    expect(fn).toContain("/docker/e2e-restart-sidecar-unit.sh");
    expect(fn).not.toContain("pkill -x rathole");
    expect(fn).not.toContain("/docker/e2e-relay-activate.sh");
    expect(src).not.toContain("if [ -f /docker/e2e-mode ]; then /docker/e2e-relay-activate.sh entry");
    expect(src).not.toContain("if [ -f /docker/e2e-mode ]; then /docker/e2e-relay-activate.sh exit");
  });

  test("staged entry xray validate keeps a json extension", async () => {
    const { db, chainId } = await prepareDb("early_terminate", true);
    const remote = makeRemote();
    const prevDocker = process.env.RELAY_E2E_LOCAL_XRAY;
    const prevTiered = process.env.RELAY_E2E_XRAY_TIERED_BACKBONE;
    process.env.RELAY_E2E_LOCAL_XRAY = "1";
    process.env.RELAY_E2E_XRAY_TIERED_BACKBONE = "1";
    try {
      await applyEntryTermination({
        db,
        chainId,
        masterKey: DEFAULT_TEST_MASTER_KEY,
        sshExec: remote.sshExec,
        sftpUpload: remote.sftpUpload,
      });
    } finally {
      if (prevDocker === undefined) delete process.env.RELAY_E2E_LOCAL_XRAY;
      else process.env.RELAY_E2E_LOCAL_XRAY = prevDocker;
      if (prevTiered === undefined) delete process.env.RELAY_E2E_XRAY_TIERED_BACKBONE;
      else process.env.RELAY_E2E_XRAY_TIERED_BACKBONE = prevTiered;
    }
    const xrayValidate = remote.scripts.find(
      (s) => s.includes("run -test") && s.includes("/entry/xray/config"),
    );
    expect(xrayValidate).toBeDefined();
    expect(xrayValidate).toContain("/entry/xray/config.vpnmgr-validate.json");
    expect(xrayValidate).not.toContain("/entry/xray/config.json.vpnmgr-validate");
  });
});

describe("applyEntryTermination transactional routing apply", () => {
  test("enable early_terminate allocates chain ports, runs install preflight, copies TLS, and restarts changed units", async () => {
    const { db, chainId } = await prepareDb("early_terminate");
    insertRelaySubscriber(db, {
      relayPairId: 2,
      displayName: "E2E-Proof",
      token: "22222222-2222-4222-8222-222222222222",
      linksB64Lines: "",
      xrayJson: "{}",
      singboxJson: "{}",
      clashJson: null,
      disabled: 0,
    });
    const remote = makeRemote();
    const prevDocker = process.env.RELAY_E2E_LOCAL_XRAY;
    const prevTiered = process.env.RELAY_E2E_XRAY_TIERED_BACKBONE;
    process.env.RELAY_E2E_LOCAL_XRAY = "1";
    process.env.RELAY_E2E_XRAY_TIERED_BACKBONE = "1";
    let result: Awaited<ReturnType<typeof applyEntryTermination>>;
    try {
      result = await applyEntryTermination({
        db,
        masterKey: DEFAULT_TEST_MASTER_KEY,
        chainId,
        sshExec: remote.sshExec,
        sftpUpload: remote.sftpUpload,
      });
    } finally {
      if (prevDocker === undefined) delete process.env.RELAY_E2E_LOCAL_XRAY;
      else process.env.RELAY_E2E_LOCAL_XRAY = prevDocker;
      if (prevTiered === undefined) delete process.env.RELAY_E2E_XRAY_TIERED_BACKBONE;
      else process.env.RELAY_E2E_XRAY_TIERED_BACKBONE = prevTiered;
    }

    expect(result.mode).toBe("early_terminate");
    expect(result.changed).toBe(true);
    expect(result.restartedUnits.length).toBeGreaterThan(0);
    expect(result.restartedUnits.some((u) => u.includes("entry-hy2"))).toBe(true);
    expect(result.restartedUnits.some((u) => u.includes("selfsteal"))).toBe(false);
    expect(result.restartedUnits.some((u) => u.includes("bb-1-2"))).toBe(false);
    expect(result.restartedUnits.some((u) => u.includes("bb-6-5"))).toBe(true);

    const cfg = JSON.parse(
      db.query<{ config_json: string }, []>("SELECT config_json FROM relay_pairs WHERE id = 2").get()!.config_json,
    ) as { allocatedPorts?: { entry?: Record<string, unknown>; exit?: Record<string, unknown> } };
    expect(cfg.allocatedPorts?.entry?.bb_chain_socks).toBeDefined();
    expect(cfg.allocatedPorts?.exit?.bb_chain_gw).toBeDefined();

    expect(remote.scripts.some((s) => s.includes("vpn-relay-install-entry-sidecars"))).toBe(true);
    expect(remote.scripts.some((s) => s.includes("/usr/local/lib/vpn-manager/xray/26.11.9/xray"))).toBe(true);
    expect(remote.scripts.some((s) => s.includes("run -test"))).toBe(true);
    expect(remote.scripts.some((s) => s.includes(".vpnmgr-validate"))).toBe(true);
    expect(remote.scripts.some((s) => s.includes("mv -f") && s.includes(".vpnmgr-validate"))).toBe(true);
    expect(remote.scripts.some((s) => s.includes("/var/backups/vpn-manager-relay"))).toBe(true);
    expect(remote.entry["/opt/vpn-manager/sidecars/p2/entry/hy2/config.yaml"]).toContain("early-term-probe.test");
    expect(remote.entry["/opt/vpn-manager/sidecars/p2/entry/hy2/config.yaml"]).toContain(
      "22222222-2222-4222-8222-222222222222",
    );
    const exitHy2 = remote.exit["/opt/vpn-manager/sidecars/p2/hy2/config.yaml"] ?? "";
    expect(exitHy2).toContain("direct(all)");
    expect(exitHy2).not.toContain("ruexit");
    expect(remote.entry["/opt/vpn-manager/sidecars/p2/entry/tls/tls.crt"]).toBe("EXITCERT");
    expect(remote.entry["/opt/vpn-manager/sidecars/p2/entry/tls/tls.key"]).toBe("EXITKEY");
    expect(remote.exit["/opt/vpn-manager/sidecars/p2/chain-gw/config.json"]).toBeDefined();
    expect(remote.uploads.some((u) => u.path.includes("/entry/hy2/config.vpnmgr-validate.yaml"))).toBe(true);
    expect(remote.scripts.some((s) => s.includes("wait_terminated_port"))).toBe(true);
    expect(remote.scripts.some((s) => s.includes("still held after entry backbone restart"))).toBe(true);
  });

  test("enable early_terminate omits a disabled subscriber from entry hy2", async () => {
    const { db, chainId } = await prepareDb("early_terminate");
    insertRelaySubscriber(db, {
      relayPairId: 2,
      displayName: "E2E-Proof",
      token: "22222222-2222-4222-8222-222222222222",
      linksB64Lines: "",
      xrayJson: "{}",
      singboxJson: "{}",
      clashJson: null,
      disabled: 1,
    });
    const remote = makeRemote();
    const prevDocker = process.env.RELAY_E2E_LOCAL_XRAY;
    const prevTiered = process.env.RELAY_E2E_XRAY_TIERED_BACKBONE;
    process.env.RELAY_E2E_LOCAL_XRAY = "1";
    process.env.RELAY_E2E_XRAY_TIERED_BACKBONE = "1";
    try {
      await applyEntryTermination({
        db,
        masterKey: DEFAULT_TEST_MASTER_KEY,
        chainId,
        sshExec: remote.sshExec,
        sftpUpload: remote.sftpUpload,
      });
    } finally {
      if (prevDocker === undefined) delete process.env.RELAY_E2E_LOCAL_XRAY;
      else process.env.RELAY_E2E_LOCAL_XRAY = prevDocker;
      if (prevTiered === undefined) delete process.env.RELAY_E2E_XRAY_TIERED_BACKBONE;
      else process.env.RELAY_E2E_XRAY_TIERED_BACKBONE = prevTiered;
    }
    const hy2 = remote.entry["/opt/vpn-manager/sidecars/p2/entry/hy2/config.yaml"] ?? "";
    expect(hy2).not.toContain("22222222-2222-4222-8222-222222222222");
    expect(hy2).toContain("_vpnmgr_locked:");
  });

  test("enable early_terminate allocates ports when the docker pair has none yet", async () => {
    const { db, chainId } = await prepareDb("early_terminate");
    const row = db.query<{ config_json: string }, []>("SELECT config_json FROM relay_pairs WHERE id = 2").get()!;
    const config = JSON.parse(row.config_json) as Record<string, unknown>;
    delete config.allocatedPorts;
    config.relayE2eDockerMode = true;
    db.query("UPDATE relay_pairs SET config_json = ? WHERE id = 2").run(JSON.stringify(config));
    db.query("DELETE FROM host_port_allocations WHERE relay_pair_id = 2").run();

    const remote = makeRemote();
    const result = await applyEntryTermination({
      db,
      masterKey: DEFAULT_TEST_MASTER_KEY,
      chainId,
      sshExec: remote.sshExec,
      sftpUpload: remote.sftpUpload,
    });
    expect(result.mode).toBe("early_terminate");
    expect(result.changed).toBe(true);
    const cfg = JSON.parse(
      db.query<{ config_json: string }, []>("SELECT config_json FROM relay_pairs WHERE id = 2").get()!.config_json,
    ) as { allocatedPorts?: { entry?: Record<string, unknown>; exit?: Record<string, unknown> } };
    expect(cfg.allocatedPorts?.entry?.bb_chain_socks).toBeDefined();
    expect(cfg.allocatedPorts?.exit?.bb_chain_gw).toBeDefined();
  });

  test("exit_only apply is a no-op when hosts have no entry sidecars", async () => {
    const { db, chainId } = await prepareDb("exit_only");
    const remote = makeRemote();
    const result = await applyEntryTermination({
      db,
      masterKey: DEFAULT_TEST_MASTER_KEY,
      chainId,
      sshExec: remote.sshExec,
      sftpUpload: remote.sftpUpload,
    });
    expect(result.mode).toBe("exit_only");
    expect(result.changed).toBe(false);
    expect(result.restartedUnits).toEqual([]);
    expect(remote.uploads).toEqual([]);
  });

  test("repeated early_terminate apply is noop when remote artifacts already match", async () => {
    const { db, chainId } = await prepareDb("early_terminate");
    const remote = makeRemote();
    const first = await applyEntryTermination({
      db,
      masterKey: DEFAULT_TEST_MASTER_KEY,
      chainId,
      sshExec: remote.sshExec,
      sftpUpload: remote.sftpUpload,
    });
    expect(first.changed).toBe(true);
    const backupScriptsAfterFirst = remote.scripts.filter((s) => s.includes("/var/backups/vpn-manager-relay")).length;

    const second = await applyEntryTermination({
      db,
      masterKey: DEFAULT_TEST_MASTER_KEY,
      chainId,
      sshExec: remote.sshExec,
      sftpUpload: remote.sftpUpload,
    });
    expect(second.mode).toBe("early_terminate");
    expect(second.changed).toBe(false);
    expect(second.restartedUnits).toEqual([]);
    const backupScriptsAfterSecond = remote.scripts.filter((s) => s.includes("/var/backups/vpn-manager-relay")).length;
    expect(backupScriptsAfterSecond).toBe(backupScriptsAfterFirst);
  });

  test("revert to exit_only restarts backbone when rendered backbone differs from remote", async () => {
    const { db, chainId } = await prepareDb("early_terminate");
    const remote = makeRemote();
    await applyEntryTermination({
      db,
      masterKey: DEFAULT_TEST_MASTER_KEY,
      chainId,
      sshExec: remote.sshExec,
      sftpUpload: remote.sftpUpload,
    });
    const entryBackbonePath = Object.keys(remote.entry).find((p) => p.endsWith("-entry/backbone.json"))!;
    expect(entryBackbonePath).toBeTruthy();

    db.query("UPDATE routing_profiles SET termination_mode = 'exit_only' WHERE name = 'entry'").run();
    const reverted = await applyEntryTermination({
      db,
      masterKey: DEFAULT_TEST_MASTER_KEY,
      chainId,
      sshExec: remote.sshExec,
      sftpUpload: remote.sftpUpload,
    });
    expect(reverted.mode).toBe("exit_only");
    expect(
      reverted.restartedUnits.some(
        (u) => u.includes("vpn-backbone-bb-") || u.includes("vpn-backbone-xray-exit"),
      ),
    ).toBe(true);
  });

  test("revert to exit_only stops entry units and restores forwarding", async () => {
    const { db, chainId } = await prepareDb("early_terminate");
    const remote = makeRemote();
    await applyEntryTermination({
      db,
      masterKey: DEFAULT_TEST_MASTER_KEY,
      chainId,
      sshExec: remote.sshExec,
      sftpUpload: remote.sftpUpload,
    });

    db.query("UPDATE routing_profiles SET termination_mode = 'exit_only' WHERE name = 'entry'").run();
    const reverted = await applyEntryTermination({
      db,
      masterKey: DEFAULT_TEST_MASTER_KEY,
      chainId,
      sshExec: remote.sshExec,
      sftpUpload: remote.sftpUpload,
    });
    expect(reverted.mode).toBe("exit_only");
    expect(reverted.changed).toBe(true);
    expect(remote.scripts.some((s) => s.includes("systemctl stop") && s.includes("entry-hy2"))).toBe(true);
    expect(remote.scripts.some((s) => s.includes("systemctl disable") && s.includes("entry-hy2"))).toBe(true);
    const backbone = remote.entry[Object.keys(remote.entry).find((p) => p.endsWith("/backbone.json") && p.includes("-entry")) ?? ""];
    expect(backbone ?? "").toContain("fwd-hy2");
    expect(backbone ?? "").not.toContain("chain-socks-in");
  });

  test("validation failure rolls back uploaded entry files", async () => {
    const { db, chainId } = await prepareDb("early_terminate");
    const remote = makeRemote({ failValidate: true });
    await expect(
      applyEntryTermination({
        db,
        masterKey: DEFAULT_TEST_MASTER_KEY,
        chainId,
        sshExec: remote.sshExec,
        sftpUpload: remote.sftpUpload,
      }),
    ).rejects.toThrow(/invalid config|validate/i);
    expect(remote.scripts.some((s) => s.includes("MANIFEST") || s.includes("vpn-manager-relay"))).toBe(true);
    const rollbackScripts = remote.scripts.filter((s) => s.includes("missing backup dir"));
    expect(rollbackScripts.length).toBeGreaterThan(0);
    for (const script of rollbackScripts) {
      expect(script).toContain("systemctl restart");
      expect(script).not.toMatch(/\nvpn-backbone[^\n]*\.service\n/);
    }
  });

  test("docker e2e early_terminate renders vision and xray sidecars without a process-wide vision flag", async () => {
    const { db, chainId } = await prepareDb("early_terminate", true);
    insertRelaySubscriber(db, {
      relayPairId: 2,
      displayName: "E2E-Proof",
      token: "22222222-2222-4222-8222-222222222222",
      linksB64Lines: "",
      xrayJson: "{}",
      singboxJson: "{}",
      clashJson: null,
      disabled: 0,
    });
    const remote = makeRemote();
    const prevDocker = process.env.RELAY_E2E_LOCAL_XRAY;
    const prevVision = process.env.RELAY_E2E_DOCKER_VISION;
    process.env.RELAY_E2E_LOCAL_XRAY = "1";
    delete process.env.RELAY_E2E_DOCKER_VISION;
    try {
      await applyEntryTermination({
        db,
        masterKey: DEFAULT_TEST_MASTER_KEY,
        chainId,
        sshExec: remote.sshExec,
        sftpUpload: remote.sftpUpload,
      });
    } finally {
      if (prevDocker === undefined) delete process.env.RELAY_E2E_LOCAL_XRAY;
      else process.env.RELAY_E2E_LOCAL_XRAY = prevDocker;
      if (prevVision === undefined) delete process.env.RELAY_E2E_DOCKER_VISION;
      else process.env.RELAY_E2E_DOCKER_VISION = prevVision;
    }
    expect(remote.entry["/opt/vpn-manager/sidecars/p2/entry/vless-vision/config.json"]).toBeTruthy();
    expect(remote.entry["/opt/vpn-manager/sidecars/p2/entry/xray/config.json"]).toBeTruthy();
    const visionCfg = JSON.parse(remote.entry["/opt/vpn-manager/sidecars/p2/entry/vless-vision/config.json"]!) as {
      inbounds?: { type?: string; listen_port?: number }[];
    };
    const visionPort = visionCfg.inbounds?.find((inbound) => inbound.type === "vless")?.listen_port;
    expect(visionPort).toBeGreaterThan(0);
    const backbonePath = Object.keys(remote.entry).find(
      (path) => path.endsWith("/backbone.json") && path.includes("-entry"),
    );
    const backbone = JSON.parse(remote.entry[backbonePath ?? ""] ?? "{}") as {
      inbounds?: { tag?: string; port?: number }[];
    };
    expect(backbone.inbounds?.some((inbound) => inbound.tag === "fwd-vision")).toBe(false);
    expect(
      backbone.inbounds?.some(
        (inbound) => inbound.port === visionPort && String(inbound.tag ?? "").startsWith("fwd-"),
      ),
    ).toBe(false);
    expect(remote.scripts.some((script) => script.includes(`wait_terminated_port ${visionPort} tcp`))).toBe(true);
    expect(process.env.RELAY_E2E_DOCKER_VISION).toBeUndefined();
  });
});
