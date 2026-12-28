import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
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
  shouldReplaceRemoteCert,
  SUBSCRIPTION_ACME_NGINX_PATH,
  SUBSCRIPTION_ACME_WEBROOT,
  stopSubscriptionCertMaintenanceScheduler,
  trySubscriptionCertMaintenanceRun,
  setSubscriptionCertMaintenanceTickInFlightForTests,
} from "./subscriptionCertMaintenance";

let TEST_CERT_PEM = "";
let TEST_KEY_PEM = "";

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
  TEST_CERT_PEM = await readFile("/tmp/submaint-cert.pem", "utf8");
  TEST_KEY_PEM = await readFile("/tmp/submaint-key.pem", "utf8");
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
  });

  test("parseRemoteCertProbe reads fingerprint and end date", () => {
    const parsed = parseRemoteCertProbe(
      "REMOTE_FP=AA:BB\nREMOTE_NOT_AFTER=Dec 28 12:00:00 2030 GMT\n",
    );
    expect(parsed.fingerprintSha256).toBe("aabb");
    expect(parsed.notAfterSec).toBeGreaterThan(0);
  });

  test("install script never embeds raw PEM lines", () => {
    const script = renderRemoteCertInstallScript({
      certPath: "/etc/ssl/fullchain.pem",
      keyPath: "/etc/ssl/privkey.pem",
      certBodyB64: Buffer.from(TEST_CERT_PEM).toString("base64"),
      keyBodyB64: Buffer.from(TEST_KEY_PEM).toString("base64"),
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
});