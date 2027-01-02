import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrateTestDatabase } from "../db/testDatabase";
import {
  getRelaySubscriberRowByPairAndToken,
  insertRelaySubscriber,
} from "../db/relaySubscriberSecrets";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { withDefaultRelayConfig } from "./defaults";
import { ensureVisionRealityMaterial, generateRelayPairSecrets } from "./keys";
import { renderExitProvisionExtras } from "./provisionTemplates";
import { exitRestartUnitsForChangedPaths } from "./relayApplyPaths";
import { buildExitDeploySftpFiles } from "./relayExitSubsDeploy";
import { buildRelaySubscriberArtifacts } from "./relayExitSubscriptionBuild";
import { renderExitSidecarAuthFiles, shouldRenderVisionSidecar } from "./relaySidecarAuth";
import { enrichRelaySubscriberArtifacts } from "./relaySubscriberRealityEnrich";

const baseConfig = withDefaultRelayConfig({
  name: "lab",
  entryAddresses: { ipv4: "203.0.113.10" },
  exitAddresses: { ipv4: "203.0.113.20", tlsName: "exit.test" },
  profileNamePrefix: "De-lab",
});

const token = "11111111-2222-4333-8444-555555555555";

describe("out-of-the-box VLESS Reality Vision", () => {
  test("generateRelayPairSecrets populates valid X25519 Reality material", async () => {
    const secrets = await generateRelayPairSecrets();
    const vision = secrets.panelRealityByTag?.["relay-vision"];
    expect(vision).toBeDefined();
    expect(vision!.privateKeyB64).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(vision!.publicKeyB64).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(vision!.shortIds[0]).toMatch(/^[0-9a-f]{8}$/);
  });

  test("ensureVisionRealityMaterial backfills missing keys and is idempotent", async () => {
    const secrets = await generateRelayPairSecrets();
    delete secrets.panelRealityByTag;
    const filled = await ensureVisionRealityMaterial(secrets);
    const first = filled.panelRealityByTag?.["relay-vision"];
    expect(first?.publicKeyB64).toBeTruthy();
    const again = await ensureVisionRealityMaterial(filled);
    expect(again.panelRealityByTag?.["relay-vision"]).toEqual(first);
  });

  test("provisions test-vless-vision sidecar for standalone pairs and skips for adopted/panel/docker", async () => {
    const secrets = await generateRelayPairSecrets();
    const extras = renderExitProvisionExtras(baseConfig, secrets, [{ token, disabled: false }]);
    const cfgRaw = extras["/opt/vpn-manager/test-vless-vision/config.json"];
    const unit = extras["/etc/systemd/system/test-vless-vision.service"];
    expect(cfgRaw).toBeDefined();
    expect(unit).toContain("/usr/local/bin/sing-box run -c /opt/vpn-manager/test-vless-vision/config.json");

    const cfg = JSON.parse(cfgRaw!) as {
      inbounds: {
        type: string;
        listen: string;
        listen_port: number;
        users: { uuid: string; flow: string }[];
        tls: { enabled: boolean; server_name: string; reality: { enabled: boolean; private_key: string; short_id: string[] } };
      }[];
    };
    const inb = cfg.inbounds[0]!;
    expect(inb.type).toBe("vless");
    expect(inb.listen).toBe("127.0.0.1");
    expect(inb.listen_port).toBe(9443);
    expect(inb.users[0]!.uuid).toBe(token);
    expect(inb.users[0]!.flow).toBe("xtls-rprx-vision");
    expect(inb.tls.reality.enabled).toBe(true);
    expect(inb.tls.reality.private_key).toBe(secrets.panelRealityByTag!["relay-vision"]!.privateKeyB64);
    expect(inb.tls.reality.short_id).toEqual(secrets.panelRealityByTag!["relay-vision"]!.shortIds);

    const authFiles = renderExitSidecarAuthFiles({
      config: baseConfig,
      secrets,
      subscribers: [{ token, disabled: false }],
    });
    expect(authFiles["/opt/vpn-manager/test-vless-vision/config.json"]).toBeDefined();
    expect(authFiles["/usr/local/sbin/vpn-relay-reload-sidecars.sh"]).toContain("test-vless-vision.service");

    expect(shouldRenderVisionSidecar({ ...baseConfig, adoption: {} }, secrets)).toBe(false);
    expect(shouldRenderVisionSidecar({ ...baseConfig, relayE2eDockerMode: true }, secrets)).toBe(false);
    const prevLocal = process.env.RELAY_E2E_LOCAL_XRAY;
    const prevDockerVision = process.env.RELAY_E2E_DOCKER_VISION;
    process.env.RELAY_E2E_LOCAL_XRAY = "1";
    process.env.RELAY_E2E_DOCKER_VISION = "1";
    expect(
      shouldRenderVisionSidecar({ ...baseConfig, relayE2eDockerMode: true }, secrets),
    ).toBe(true);
    expect(
      shouldRenderVisionSidecar({ ...baseConfig, adoption: {}, relayE2eDockerMode: true }, secrets),
    ).toBe(true);
    process.env.RELAY_E2E_LOCAL_XRAY = prevLocal;
    process.env.RELAY_E2E_DOCKER_VISION = prevDockerVision;
    expect(shouldRenderVisionSidecar(baseConfig, secrets, { skipVisionSidecar: true })).toBe(false);

    const restartUnits = exitRestartUnitsForChangedPaths(
      new Set(["/opt/vpn-manager/test-vless-vision/config.json"]),
      { backboneActive: "v4" },
    );
    expect(restartUnits).not.toContain("test-vless-vision.service");
  });

  test("enrichRelaySubscriberArtifacts populates Reality across links, xray, sing-box, and clash", async () => {
    const secrets = await generateRelayPairSecrets();
    const vision = secrets.panelRealityByTag!["relay-vision"]!;
    const input = { displayName: "alice", token };
    const art = enrichRelaySubscriberArtifacts(
      baseConfig,
      secrets,
      input,
      buildRelaySubscriberArtifacts(baseConfig, secrets, input),
    );

    const links = Buffer.from(art.linksB64Lines, "base64").toString("utf8");
    expect(links).toContain(`pbk=${encodeURIComponent(vision.publicKeyB64)}`);
    expect(links).toContain(`sid=${vision.shortIds[0]}`);
    expect(links).toContain("sni=yahoo.com");
    expect(links).toContain("fp=chrome");
    expect(links).toContain("flow=xtls-rprx-vision");

    const xrayOut = (art.xray.outbounds as { tag: string; streamSettings?: { security?: string; realitySettings?: { publicKey?: string; shortId?: string } } }[]).find(
      (o) => o.tag === "vision",
    );
    expect(xrayOut?.streamSettings?.security).toBe("reality");
    expect(xrayOut?.streamSettings?.realitySettings?.publicKey).toBe(vision.publicKeyB64);
    expect(xrayOut?.streamSettings?.realitySettings?.shortId).toBe(vision.shortIds[0]);

    const singOut = (art.singbox.outbounds as { tag: string; tls?: { enabled?: boolean; server_name?: string; utls?: { fingerprint?: string }; reality?: { enabled?: boolean; public_key?: string; short_id?: string } } }[]).find(
      (o) => o.tag === "vision",
    );
    expect(singOut?.tls?.enabled).toBe(true);
    expect(singOut?.tls?.server_name).toBe("yahoo.com");
    expect(singOut?.tls?.utls?.fingerprint).toBe("chrome");
    expect(singOut?.tls?.reality?.enabled).toBe(true);
    expect(singOut?.tls?.reality?.public_key).toBe(vision.publicKeyB64);
    expect(singOut?.tls?.reality?.short_id).toBe(vision.shortIds[0]);

    const clashVless = (art.clash.proxies as { type: string; servername?: string; "reality-opts"?: { "public-key"?: string; "short-id"?: string } }[]).find(
      (p) => p.type === "vless",
    );
    expect(clashVless?.servername).toBe("yahoo.com");
    expect(clashVless?.["reality-opts"]?.["public-key"]).toBe(vision.publicKeyB64);
    expect(clashVless?.["reality-opts"]?.["short-id"]).toBe(vision.shortIds[0]);
  });

  test("buildExitDeploySftpFiles backfills missing Reality keys and upgrades legacy subscriber rows", async () => {
    const masterKey = new Uint8Array(32).fill(4);
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrateTestDatabase(db, masterKey);
    const sshEnc = await encryptVpnPassword(masterKey, "pw");
    for (const label of ["entry", "exit"]) {
      db.query(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
         VALUES (?, ?, 22, 'root', ?, ?, 'working')`,
      ).run(label, `${label}.test`, sshEnc.ciphertext, sshEnc.nonce);
    }
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, apply_status)
       VALUES (1, 'lab', 1, 2, ?, 'applied')`,
    ).run(JSON.stringify(baseConfig));

    const secretsNoReality = await generateRelayPairSecrets();
    delete secretsNoReality.panelRealityByTag;
    const legacy = buildRelaySubscriberArtifacts(baseConfig, secretsNoReality, { displayName: "alice", token });
    insertRelaySubscriber(db, {
      relayPairId: 1,
      displayName: "alice",
      token,
      linksB64Lines: legacy.linksB64Lines,
      xrayJson: JSON.stringify(legacy.xray),
      singboxJson: JSON.stringify(legacy.singbox),
      clashJson: JSON.stringify(legacy.clash),
      disabled: 0,
    });

    const { files, secrets } = await buildExitDeploySftpFiles({
      db,
      relayPairId: 1,
      config: baseConfig,
      secrets: secretsNoReality,
    });
    const vision = secrets.panelRealityByTag?.["relay-vision"];
    expect(vision?.publicKeyB64).toBeTruthy();
    expect(files["/opt/vpn-manager/test-vless-vision/config.json"]).toContain(vision!.privateKeyB64);
    expect(files[`/root/vpn-subs/users/${token}/links.txt`]).toContain(`pbk=${encodeURIComponent(vision!.publicKeyB64)}`);
    expect(files[`/root/vpn-subs/users/${token}/sing-box.json`]).toContain(vision!.publicKeyB64);
    expect(files[`/root/vpn-subs/users/${token}/clash.yaml`]).toContain(vision!.publicKeyB64);

    const updated = getRelaySubscriberRowByPairAndToken(db, 1, token)!;
    expect(Buffer.from(updated.links_b64_lines, "base64").toString("utf8")).toContain("pbk=");
    expect(updated.singbox_json).toContain(vision!.publicKeyB64);
    expect(updated.clash_json).toContain(vision!.publicKeyB64);
  });
});
