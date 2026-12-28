import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execSync } from "node:child_process";
import { chmodSync, mkdirSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as child_process from "node:child_process";
import { Database } from "bun:sqlite";
import { getAppSettings } from "../db/appSettings";
import { migrateTestDatabase, testMasterKey } from "../db/testDatabase";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { generateRelayPairSecrets } from "../relay/keys";
import { withDefaultRelayConfig } from "../relay/defaults";
import { encryptRelaySecrets } from "../relay/relaySecretsCrypto";
import { relayPairConfigSchema } from "../relay/types";
import { resetRelayPairMutationLocksForTests } from "../relay/relayPairMutationLock";
import type { SshExecFn } from "../vpn/sshExec";
import { getPanelControlPlane, setPanelRole, setStandbyTargetProfile } from "./controlPlaneDb";
import { OWNER_JSON_PATH } from "./ownerFence";
import {
  certMetaFromPem,
  collectSubscriptionCertSyncTargets,
  parseRemoteCertProbe,
  renderAcmeSubscriptionNginxVhost,
  renderRemoteCertInstallScript,
  renderRelayExitPostCertReloadScript,
  renderStandbyPostCertReloadScript,
  rewriteRenewalConfToWebroot,
  renewalConfHasWebrootAcme,
  resolveSubscriptionCertHost,
  runSubscriptionCertMaintenance,
  maybeFixLocalStandaloneRenewal,
  ensureSubscriptionAcmeWebroot,
  shouldReplaceRemoteCert,
  splitFullChainPem,
  SUBSCRIPTION_ACME_NGINX_PATH,
  SUBSCRIPTION_ACME_WEBROOT,
  stopSubscriptionCertMaintenanceScheduler,
  trySubscriptionCertMaintenanceRun,
  setSubscriptionCertMaintenanceTickInFlightForTests,
} from "./subscriptionCertMaintenance";

let TEST_CERT_PEM = "";
let TEST_KEY_PEM = "";
let certTempDir = "";

const masterKey = testMasterKey();

const SAMPLE_RENEWAL = `[version = 1.0.0]
archive_dir = /etc/letsencrypt/archive/sub.example.test
cert = /etc/letsencrypt/live/sub.example.test/cert.pem
privkey = /etc/letsencrypt/live/sub.example.test/privkey.pem
chain = /etc/letsencrypt/live/sub.example.test/chain.pem
fullchain = /etc/letsencrypt/live/sub.example.test/fullchain.pem

[renewalparams]
account = abc
authenticator = standalone
server = https://acme-v02.api.letsencrypt.org/directory
key_type = ecdsa

[[webroot_map]]
other.example.test = /var/www/other
`;

const dbs: Database[] = [];

function createDb(): Database {
  const db = new Database(":memory:");
  migrateTestDatabase(db, masterKey);
  dbs.push(db);
  void getAppSettings(db);
  db.query(`UPDATE app_settings SET subscription_base_url = ? WHERE id = 1`).run(
    "https://sub.example.test/",
  );
  setPanelRole(db, { role: "primary", epoch: 1 });
  return db;
}

async function seedProfiles(db: Database): Promise<void> {
  const { ciphertext, nonce } = await encryptVpnPassword(masterKey, "pw");
  db.query(
    `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
     VALUES (1, 'entry', '203.0.113.1', 22, 'root', ?, ?),
            (2, 'exit', '203.0.113.2', 22, 'root', ?, ?)`,
  ).run(ciphertext, nonce, ciphertext, nonce);
}

function relayConfigJson(domain = "sub.example.test"): string {
  return JSON.stringify(
    relayPairConfigSchema.parse(
      withDefaultRelayConfig({
        name: "pair-a",
        entryAddresses: { ipv4: "203.0.113.1" },
        exitAddresses: { ipv4: "203.0.113.2", tlsName: domain },
        sidecarTls: {
          verified: true,
          domain,
          certPath: "/etc/vpn-relay/certs/sub.example.test/fullchain.pem",
          keyPath: "/etc/vpn-relay/certs/sub.example.test/privkey.pem",
        },
      }),
    ),
  );
}

async function seedRelayPair(db: Database, pairId: number, opts?: { stoppedAt?: string }) {
  const secrets = await generateRelayPairSecrets();
  const enc = await encryptRelaySecrets(masterKey, secrets);
  db.query(
    `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, apply_status, stopped_at)
     VALUES (?, 'p', 1, 2, ?, ?, ?, 'applied', ?)`,
  ).run(pairId, relayConfigJson(), enc.ciphertext, enc.nonce, opts?.stoppedAt ?? null);
}

function localPems() {
  return async () => ({ certPem: TEST_CERT_PEM, keyPem: TEST_KEY_PEM });
}

function sshExecForMaintenance(
  db: Database,
  onScript: (remoteScript: string) => { code: number; stdout: string; stderr: string } | null,
): SshExecFn {
  return async ({ remoteScript }) => {
    if (
      remoteScript.includes(OWNER_JSON_PATH) ||
      remoteScript.includes("cat /etc/vpn-manager/owner.json")
    ) {
      const local = getPanelControlPlane(db);
      return {
        code: 0,
        stdout: JSON.stringify({
          instanceId: local.instance_id,
          epoch: local.epoch,
          updatedAt: new Date(0).toISOString(),
        }),
        stderr: "",
      };
    }
    const custom = onScript(remoteScript);
    if (custom) return custom;
    return { code: 0, stdout: "", stderr: "" };
  };
}

beforeAll(async () => {
  certTempDir = await mkdtemp(join(tmpdir(), "submaint-cert-"));
  const certPath = join(certTempDir, "cert.pem");
  const keyPath = join(certTempDir, "key.pem");
  execSync(
    `openssl req -x509 -newkey rsa:2048 -nodes -keyout "${keyPath}" -out "${certPath}" -days 2 -subj '/CN=sub.example.test'`,
  );
  TEST_CERT_PEM = await readFile(certPath, "utf8");
  TEST_KEY_PEM = await readFile(keyPath, "utf8");
});

afterAll(async () => {
  if (certTempDir) {
    await rm(certTempDir, { recursive: true, force: true });
  }
});

afterEach(() => {
  stopSubscriptionCertMaintenanceScheduler();
  setSubscriptionCertMaintenanceTickInFlightForTests(false);
  resetRelayPairMutationLocksForTests();
  while (dbs.length > 0) dbs.pop()!.close();
});

describe("subscriptionCertMaintenance helpers", () => {
  test("rewriteRenewalConfToWebroot updates authenticator and webroot_map idempotently", () => {
    const once = rewriteRenewalConfToWebroot(SAMPLE_RENEWAL, "sub.example.test");
    expect(once).toContain("authenticator = webroot");
    expect(once).toContain(`webroot_path = ${SUBSCRIPTION_ACME_WEBROOT},`);
    expect(once).toContain("sub.example.test = /var/www/acme");
    expect(once).toContain("other.example.test = /var/www/other");
    expect(renewalConfHasWebrootAcme(once, "sub.example.test")).toBe(true);
    const twice = rewriteRenewalConfToWebroot(once, "sub.example.test");
    expect(twice).toBe(once);
  });

  test("ACME vhost includes challenge path and avoids legacy glob", () => {
    const vhost = renderAcmeSubscriptionNginxVhost("sub.example.test");
    expect(vhost).toContain("server_name sub.example.test");
    expect(vhost).toContain("listen 80;");
    expect(vhost).toContain("location ^~ /.well-known/acme-challenge/");
    expect(vhost).toContain(`root ${SUBSCRIPTION_ACME_WEBROOT}`);
    expect(SUBSCRIPTION_ACME_NGINX_PATH).not.toMatch(/vpn-manager-sub-\*/);
  });

  test("standby post-cert reload only touches nginx", () => {
    const script = renderStandbyPostCertReloadScript();
    expect(script).toContain("systemctl reload nginx");
    expect(script).not.toContain("try-restart");
  });

  test("shouldReplaceRemoteCert skips identical or newer remote certs", () => {
    const localMeta = certMetaFromPem(TEST_CERT_PEM);
    expect(localMeta).not.toBeNull();
    const local = localMeta!;
    expect(
      shouldReplaceRemoteCert({
        local,
        remoteFingerprintSha256: local.fingerprintSha256,
        remoteNotAfterSec: local.notAfterSec - 10,
      }),
    ).toBe(false);
    expect(
      shouldReplaceRemoteCert({
        local,
        remoteFingerprintSha256: "deadbeef",
        remoteNotAfterSec: local.notAfterSec + 100_000,
      }),
    ).toBe(false);
    expect(
      shouldReplaceRemoteCert({
        local,
        remoteFingerprintSha256: "deadbeef",
        remoteNotAfterSec: local.notAfterSec - 100,
      }),
    ).toBe(true);
    expect(
      shouldReplaceRemoteCert({
        local,
        remoteFingerprintSha256: null,
        remoteNotAfterSec: null,
      }),
    ).toBe(false);
    expect(
      shouldReplaceRemoteCert({
        local,
        remoteFingerprintSha256: "aa",
        remoteNotAfterSec: local.notAfterSec - 100,
        probeSucceeded: false,
      }),
    ).toBe(false);
  });

  test("parseRemoteCertProbe reads fingerprint and end date", () => {
    const parsed = parseRemoteCertProbe(
      "REMOTE_FP=AA:BB\nREMOTE_NOT_AFTER=Dec 28 12:00:00 2030 GMT\n",
    );
    expect(parsed.fingerprintSha256).toBe("aabb");
    expect(parsed.notAfterSec).toBeGreaterThan(0);
  });

  test("install script never embeds raw PEM lines", () => {
    const { leafPem, chainPem } = splitFullChainPem(TEST_CERT_PEM);
    const script = renderRemoteCertInstallScript({
      certPath: "/etc/ssl/fullchain.pem",
      keyPath: "/etc/ssl/privkey.pem",
      certBodyB64: Buffer.from(TEST_CERT_PEM).toString("base64"),
      keyBodyB64: Buffer.from(TEST_KEY_PEM).toString("base64"),
      leafBodyB64: Buffer.from(leafPem, "utf8").toString("base64"),
      chainBodyB64: Buffer.from(chainPem, "utf8").toString("base64"),
      expectedFp: "abc123",
    });
    expect(script).not.toContain("BEGIN CERTIFICATE");
    expect(script).not.toContain("BEGIN PRIVATE KEY");
    expect(script).toContain("base64 -d");
  });

  test("resolveSubscriptionCertHost no-op on standby or invalid host", () => {
    const db = createDb();
    setPanelRole(db, { role: "standby", epoch: 1 });
    expect(resolveSubscriptionCertHost(db)).toBeNull();
    setPanelRole(db, { role: "primary", epoch: 2 });
    db.query(`UPDATE app_settings SET subscription_base_url = ? WHERE id = 1`).run(
      "https://203.0.113.10/",
    );
    expect(resolveSubscriptionCertHost(db)).toBeNull();
  });

  test("collect targets includes relay exit with matching verified sidecar TLS", async () => {
    const db = createDb();
    await seedProfiles(db);
    await seedRelayPair(db, 10);
    const targets = collectSubscriptionCertSyncTargets(db, "sub.example.test");
    expect(targets).toHaveLength(1);
    expect(targets[0]?.kind).toBe("relay_exit");
    expect(targets[0]?.profileId).toBe(2);
  });

  test("stopped pair post-cert script omits unit restarts when requested", () => {
    const running = renderRelayExitPostCertReloadScript({
      certPath: "/etc/certs/fullchain.pem",
      systemdUnits: ["hy2-sidecar.service", "xray-exit.service"],
      pairStopped: false,
    });
    expect(running).toContain("systemctl try-restart");
    const stopped = renderRelayExitPostCertReloadScript({
      certPath: "/etc/certs/fullchain.pem",
      systemdUnits: ["hy2-sidecar.service"],
      pairStopped: true,
    });
    expect(stopped).not.toContain("systemctl try-restart");
  });

  test("trySubscriptionCertMaintenanceRun skips overlapping ticks", async () => {
    const db = createDb();
    setSubscriptionCertMaintenanceTickInFlightForTests(true);
    const sshExec: SshExecFn = async () => ({ code: 0, stdout: "", stderr: "" });
    const ran = await trySubscriptionCertMaintenanceRun({ db, masterKey, sshExec });
    expect(ran).toBe(false);
  });
});

describe("runSubscriptionCertMaintenance sync", () => {
  let ensureWebrootSpy: ReturnType<typeof spyOn> | undefined;

  beforeEach(async () => {
    ensureWebrootSpy = spyOn(
      await import("./subscriptionCertMaintenance"),
      "ensureSubscriptionAcmeWebroot",
    ).mockImplementation(() => {});
  });

  afterEach(() => {
    ensureWebrootSpy?.mockRestore();
    ensureWebrootSpy = undefined;
  });

  test("no-op without local certificate", async () => {
    const db = createDb();
    await seedProfiles(db);
    await seedRelayPair(db, 12);
    let calls = 0;
    const sshExec: SshExecFn = async () => {
      calls += 1;
      return { code: 0, stdout: "", stderr: "" };
    };
    await runSubscriptionCertMaintenance({ db, masterKey, sshExec });
    expect(calls).toBe(0);
  });

  test("no install when remote cert is newer", async () => {
    const db = createDb();
    await seedProfiles(db);
    await seedRelayPair(db, 11);
    const localMeta = certMetaFromPem(TEST_CERT_PEM)!;
    const scripts: string[] = [];
    const sshExec = sshExecForMaintenance(db, (remoteScript) => {
      scripts.push(remoteScript);
      if (remoteScript.includes("REMOTE_FP=")) {
        return {
          code: 0,
          stdout: `REMOTE_FP=${localMeta.fingerprintSha256}\nREMOTE_NOT_AFTER=${new Date((localMeta.notAfterSec + 86_400) * 1000).toUTCString()}\n`,
          stderr: "",
        };
      }
      if (remoteScript.includes("base64 -d")) {
        return { code: 0, stdout: "INSTALL_OK=1\n", stderr: "" };
      }
      return null;
    });

    await runSubscriptionCertMaintenance({
      db,
      masterKey,
      sshExec,
      readLocalPems: localPems(),
    });
    expect(scripts.length).toBeGreaterThan(0);
    expect(scripts.some((s) => s.includes("base64 -d"))).toBe(false);
  });

  test("older remote cert is installed and exit units restarted when pair is running", async () => {
    const db = createDb();
    await seedProfiles(db);
    await seedRelayPair(db, 20);
    const localMeta = certMetaFromPem(TEST_CERT_PEM)!;
    const scripts: string[] = [];
    const sshExec = sshExecForMaintenance(db, (remoteScript) => {
      scripts.push(remoteScript);
      if (remoteScript.includes("REMOTE_FP=")) {
        return {
          code: 0,
          stdout: `REMOTE_FP=00:11\nREMOTE_NOT_AFTER=${new Date((localMeta.notAfterSec - 86_400) * 1000).toUTCString()}\n`,
          stderr: "",
        };
      }
      if (remoteScript.includes("base64 -d")) {
        return { code: 0, stdout: "INSTALL_OK=1\n", stderr: "" };
      }
      if (remoteScript.includes("POST_CERT_OK")) {
        return { code: 0, stdout: "POST_CERT_OK=1\n", stderr: "" };
      }
      return null;
    });

    await runSubscriptionCertMaintenance({
      db,
      masterKey,
      sshExec,
      readLocalPems: localPems(),
    });
    expect(scripts.some((s) => s.includes("base64 -d"))).toBe(true);
    expect(scripts.some((s) => s.includes("systemctl try-restart"))).toBe(true);
    for (const s of scripts) {
      expect(s).not.toContain("BEGIN CERTIFICATE");
      expect(s).not.toContain("BEGIN PRIVATE KEY");
    }
  });

  test("stopped pair gets cert install but no unit restarts", async () => {
    const db = createDb();
    await seedProfiles(db);
    await seedRelayPair(db, 21, { stoppedAt: "2020-01-01T00:00:00Z" });
    const localMeta = certMetaFromPem(TEST_CERT_PEM)!;
    const scripts: string[] = [];
    const sshExec = sshExecForMaintenance(db, (remoteScript) => {
      scripts.push(remoteScript);
      if (remoteScript.includes("REMOTE_FP=")) {
        return {
          code: 0,
          stdout: `REMOTE_FP=00:11\nREMOTE_NOT_AFTER=${new Date((localMeta.notAfterSec - 86_400) * 1000).toUTCString()}\n`,
          stderr: "",
        };
      }
      if (remoteScript.includes("base64 -d")) {
        return { code: 0, stdout: "INSTALL_OK=1\n", stderr: "" };
      }
      return null;
    });

    await runSubscriptionCertMaintenance({
      db,
      masterKey,
      sshExec,
      readLocalPems: localPems(),
    });
    expect(scripts.some((s) => s.includes("base64 -d"))).toBe(true);
    expect(scripts.some((s) => s.includes("systemctl try-restart"))).toBe(false);
  });

  test("standby target reloads nginx only after both remote live PEMs exist", async () => {
    const db = createDb();
    await seedProfiles(db);
    setStandbyTargetProfile(db, 1);
    const targets = collectSubscriptionCertSyncTargets(db, "sub.example.test");
    expect(targets.some((t) => t.kind === "standby")).toBe(true);

    const scripts: string[] = [];
    const localMeta = certMetaFromPem(TEST_CERT_PEM)!;
    const sshExec = sshExecForMaintenance(db, (remoteScript) => {
      scripts.push(remoteScript);
      if (remoteScript.includes("BOTH_OK")) {
        return { code: 0, stdout: "BOTH_OK\n", stderr: "" };
      }
      if (remoteScript.includes("REMOTE_FP=")) {
        return {
          code: 0,
          stdout: `REMOTE_FP=00:11\nREMOTE_NOT_AFTER=${new Date((localMeta.notAfterSec - 86_400) * 1000).toUTCString()}\n`,
          stderr: "",
        };
      }
      if (remoteScript.includes("base64 -d")) {
        return { code: 0, stdout: "INSTALL_OK=1\n", stderr: "" };
      }
      if (remoteScript.includes("POST_CERT_OK")) {
        return { code: 0, stdout: "POST_CERT_OK=1\n", stderr: "" };
      }
      return null;
    });

    await runSubscriptionCertMaintenance({
      db,
      masterKey,
      sshExec,
      readLocalPems: localPems(),
    });
    const standbyReload = scripts.find((s) => s.includes("systemctl reload nginx"));
    expect(standbyReload).toBeDefined();
    expect(standbyReload).not.toContain("try-restart");
  });

  test("failed remote probe does not install", async () => {
    const db = createDb();
    await seedProfiles(db);
    await seedRelayPair(db, 30);
    const scripts: string[] = [];
    const sshExec = sshExecForMaintenance(db, (remoteScript) => {
      scripts.push(remoteScript);
      if (remoteScript.includes("REMOTE_FP=")) {
        return { code: 1, stdout: "", stderr: "probe failed" };
      }
      return null;
    });
    await runSubscriptionCertMaintenance({
      db,
      masterKey,
      sshExec,
      readLocalPems: localPems(),
    });
    expect(scripts.some((s) => s.includes("base64 -d"))).toBe(false);
  });
});

describe("ensureSubscriptionAcmeWebroot", () => {
  function expectAcmeDirsMode755(webrootPath: string): void {
    const paths = [
      webrootPath,
      join(webrootPath, ".well-known"),
      join(webrootPath, ".well-known", "acme-challenge"),
    ];
    for (const p of paths) {
      expect((statSync(p).mode & 0o777) === 0o755).toBe(true);
    }
  }

  test("creates webroot chain with 0755 under restrictive umask (fresh path)", async () => {
    const root = await mkdtemp(join(tmpdir(), "submaint-acme-fresh-"));
    const webrootPath = join(root, "var", "www", "acme");
    const prevUmask = process.umask(0o077);
    try {
      ensureSubscriptionAcmeWebroot(webrootPath);
      expectAcmeDirsMode755(webrootPath);
      const wwwParent = join(root, "var", "www");
      expect((statSync(wwwParent).mode & 0o777) === 0o755).toBe(true);
    } finally {
      process.umask(prevUmask);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("repairs pre-existing 0700 webroot to 0755 under restrictive umask", async () => {
    const root = await mkdtemp(join(tmpdir(), "submaint-acme-repair-"));
    const webrootPath = join(root, "acme");
    const wellKnown = join(webrootPath, ".well-known");
    const challenge = join(wellKnown, "acme-challenge");
    const prevUmask = process.umask(0o077);
    try {
      mkdirSync(challenge, { recursive: true, mode: 0o700 });
      chmodSync(webrootPath, 0o700);
      chmodSync(wellKnown, 0o700);
      chmodSync(challenge, 0o700);

      ensureSubscriptionAcmeWebroot(webrootPath);
      expectAcmeDirsMode755(webrootPath);
    } finally {
      process.umask(prevUmask);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("runSubscriptionCertMaintenance invokes webroot ensure on each tick", async () => {
    const ensureSpy = spyOn(
      await import("./subscriptionCertMaintenance"),
      "ensureSubscriptionAcmeWebroot",
    ).mockImplementation(() => {});
    try {
      const db = createDb();
      await seedProfiles(db);
      await seedRelayPair(db, 40);
      const sshExec: SshExecFn = async () => ({ code: 0, stdout: "", stderr: "" });

      await runSubscriptionCertMaintenance({
        db,
        masterKey,
        sshExec,
        readLocalPems: localPems(),
      });
      expect(ensureSpy).toHaveBeenCalled();
    } finally {
      ensureSpy.mockRestore();
    }
  });
});

describe("maybeFixLocalStandaloneRenewal", () => {
  test("rolls back ACME vhost when nginx -t fails", async () => {
    const spawnSyncFallback = child_process.spawnSync.bind(child_process);
    const spawnSpy = spyOn(child_process, "spawnSync").mockImplementation(
      ((command: string, args?: readonly string[] | child_process.SpawnSyncOptions) => {
        const argv = Array.isArray(args) ? [...args] : [];
        if (command === "ss") {
          return {
            status: 0,
            stdout: 'users:(("nginx",pid=1,fd=1))\n',
            stderr: "",
            pid: 0,
            output: [null, 'users:(("nginx")', ""],
          } as ReturnType<typeof child_process.spawnSync>;
        }
        if (command === "nginx" && argv[0] === "-t") {
          return {
            status: 1,
            stdout: "",
            stderr: "syntax error",
            pid: 0,
            output: [null, "", "syntax error"],
          } as ReturnType<typeof child_process.spawnSync>;
        }
        return spawnSyncFallback(command, args as never);
      }) as typeof child_process.spawnSync,
    );
    const fs = await import("node:fs");
    const existsFallback = fs.existsSync.bind(fs);
    const existsSpy = spyOn(fs, "existsSync").mockImplementation((p) => {
      const path = String(p);
      if (path.includes("/renewal/sub.example.test.conf")) return true;
      if (path === SUBSCRIPTION_ACME_NGINX_PATH) return false;
      return existsFallback(p);
    });
    const fsp = await import("node:fs/promises");
    const readSpy = spyOn(fsp, "readFile").mockImplementation(((p) => {
      if (String(p).includes("/renewal/sub.example.test.conf")) {
        return Promise.resolve(SAMPLE_RENEWAL);
      }
      return Promise.reject(new Error("unexpected read"));
    }) as typeof fsp.readFile);
    let renewalRewritten = false;
    const copySpy = spyOn(fsp, "copyFile").mockImplementation(async (src) => {
      if (String(src).includes("/renewal/sub.example.test.conf")) renewalRewritten = true;
    });
    const writeSpy = spyOn(fsp, "writeFile").mockImplementation(async () => {});
    const renameSpy = spyOn(fsp, "rename").mockImplementation(async () => {});
    const unlinkSpy = spyOn(fsp, "unlink").mockImplementation(async () => {});
    const mkdirSpy = spyOn(fsp, "mkdir").mockImplementation(async () => {});

    await maybeFixLocalStandaloneRenewal("sub.example.test");

    expect(renewalRewritten).toBe(false);
    spawnSpy.mockRestore();
    existsSpy.mockRestore();
    readSpy.mockRestore();
    copySpy.mockRestore();
    writeSpy.mockRestore();
    renameSpy.mockRestore();
    unlinkSpy.mockRestore();
    mkdirSpy.mockRestore();
  });
});