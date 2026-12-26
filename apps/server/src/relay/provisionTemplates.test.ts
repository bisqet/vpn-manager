import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair } from "./portAllocator";
import { renderEntryProvisionExtras, renderExitProvisionExtras } from "./provisionTemplates";
import { buildRelayRenderContext } from "./relayRenderContext";
import type { RelayPairSecrets } from "./types";

const secrets = {
  ratholeToken: "t",
  noisePrivateKeyB64: "a",
  noisePublicKeyB64: "b",
  wgEntryPrivateKeyB64: "c",
  wgEntryPublicKeyB64: "d",
  wgExitPrivateKeyB64: "e",
  wgExitPublicKeyB64: "f",
  ssRuexitPassword: "g",
  subscriptionSyncKey: "sync-key-abcdefghijkl",
  hy2ObfsPassword: "obfs-a-secret-1234",
  hy2ObfsPasswordB: "obfs-b-secret-5678",
  tuicTlsCertPath: "/opt/vpn-manager/test-tuic/tuic.crt",
  tuicTlsKeyPath: "/opt/vpn-manager/test-tuic/tuic.key",
} satisfies RelayPairSecrets;

describe("provisionTemplates", () => {
  test("entry nginx uses separate conf and :8443", () => {
    const config = withDefaultRelayConfig({
      name: "x",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2" },
    });
    const nginx = renderEntryProvisionExtras(config, secrets)["/etc/nginx/conf.d/vpn-manager-subs.conf"]!;
    expect(nginx).toContain("/sub/");
    expect(nginx).toContain("8443");
    expect(nginx).not.toContain("listen 80");
  });

  test("exit includes hy2 salamander and awg nft", () => {
    const config = withDefaultRelayConfig({
      name: "x",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "test.example" },
    });
    const files = renderExitProvisionExtras(config, secrets);
    expect(files["/opt/vpn-manager/test-hy2/config.yaml"]).toContain("salamander");
    expect(files["/etc/vpn-relay/ruexit-awg.nft"]).toContain("awg0");
  });

  test("isolated ctx uses per-pair sidecar dir and systemd unit names", () => {
    const db = new Database(":memory:");
    migrate(db);
    db.run(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('e', '203.0.113.1', 22, 'root', X'', X'')`,
    );
    db.run(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('x', '203.0.113.2', 22, 'root', X'', X'')`,
    );
    const entryId = db.query<{ id: number }, []>(`SELECT id FROM vpn_profiles WHERE label = 'e'`).get()!.id;
    const exitId = db.query<{ id: number }, []>(`SELECT id FROM vpn_profiles WHERE label = 'x'`).get()!.id;
    db.run(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json)
       VALUES (2, 'iso', ?, ?, '{}')`,
      [entryId, exitId],
    );
    const allocatedPorts = allocatePortsForPair(db, {
      pairId: 2,
      entryProfileId: entryId,
      exitProfileId: exitId,
    });
    const config = withDefaultRelayConfig({
      name: "iso",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "test.example" },
      allocatedPorts,
    });
    const ctx = buildRelayRenderContext({
      pairId: 2,
      entryProfileId: entryId,
      exitProfileId: exitId,
      config,
    });
    const exitFiles = renderExitProvisionExtras(config, secrets, [], undefined, ctx);
    expect(Object.keys(exitFiles).some((p) => p.includes("/sidecars/p2/hy2/config.yaml"))).toBe(true);
    expect(exitFiles[`/etc/systemd/system/${ctx.exit.systemd.sidecarHy2}`]).toContain("sidecars/p2/hy2");
  });

  test("exit selfsteal Caddyfile places https_port in top-level global options block", () => {
    const config = withDefaultRelayConfig({
      name: "x",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "test.example" },
    });
    const caddyfile = renderExitProvisionExtras(config, secrets)["/opt/vpn-manager/test-selfsteal/Caddyfile"]!;
    expect(caddyfile).toMatch(/^\{\n\s*auto_https disable_redirects\n\s*https_port 8444\n\}\n/);
    const siteBlock = caddyfile.slice(caddyfile.indexOf("test.example {"));
    expect(siteBlock).not.toContain("https_port");
    expect(siteBlock).toContain("tls internal");
  });
});
