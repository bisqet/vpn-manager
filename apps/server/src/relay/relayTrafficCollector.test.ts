import { describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrateTestDatabase } from "../db/testDatabase";
import { insertVpnUserWithToken } from "../db/vpnUserTokens";
import { insertRelaySubscriber } from "../db/relaySubscriberSecrets";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import {
  applyRelayPairTrafficDeltas,
  buildEntryMetaJsonUpdateScript,
  buildEntryStatsProbeScript,
  buildExitStatsProbeScript,
  parseDelimitedProbeOutput,
  parseHy2OnlineJson,
  parseHy2TrafficJson,
  parseSingboxClashConnections,
  parseV2rayStatsGrpcBase64,
  parseXrayStatsQueryOutput,
  RELAY_STATS_SSH_STDOUT_LIMIT,
  resolveSubscriberToken,
  syncRelayPairTrafficStats,
  type SingboxConnSnapshot,
} from "./relayTrafficCollector";
import {
  deriveRelayStatsSecret,
  RELAY_STATS_PORTS,
  xrayCdnStatsPort,
} from "./relayStatsConfig";
import {
  renderExitXraySidecarConfig,
  renderHy2ServerYaml,
  renderTuicSingboxConfig,
  renderVlessVisionSingboxConfig,
} from "./relaySidecarAuth";
import { renderXrayCdnJson } from "./cdnFallback/render";
import { cdnFallbackEndpointSchema } from "./cdnFallback/schema";
import { renderUnifiedUserSubscription } from "../users/unifiedSubscription";
import { usersRoutes } from "../routes/users";
import { generateRelayPairSecrets } from "./keys";
import { buildEntryRelayApplyPhases } from "./applyPhases";
import { relayPairConfigSchema } from "./types";

const TEST_RELAY_PAIR_CONFIG_MINIMAL = relayPairConfigSchema.parse({
  name: "pair-1",
  entryAddresses: { ipv4: "192.0.2.10" },
  exitAddresses: { ipv4: "192.0.2.20", tlsName: "sub.example.test" },
});
const TEST_RELAY_PAIR_SECRETS_MINIMAL = await generateRelayPairSecrets();

describe("relayTrafficCollector parsers", () => {
  test("parseXrayStatsQueryOutput parses uplink and downlink per user", () => {
    const out = JSON.stringify({
      stat: [
        { name: "user>>>tok-aaa>>>traffic>>>uplink", value: "1024" },
        { name: "user>>>tok-aaa>>>traffic>>>downlink", value: "4096" },
        { name: "user>>>cdn-12345678@vpn-manager.local>>>traffic>>>downlink", value: 8192 },
        { name: "inbound>>>api>>>traffic>>>uplink", value: "999" },
      ],
    });
    const parsed = parseXrayStatsQueryOutput(out);
    expect(parsed.get("tok-aaa")).toEqual({ upload: 1024, download: 4096 });
    expect(parsed.get("cdn-12345678@vpn-manager.local")).toEqual({ upload: 0, download: 8192 });
    expect(parsed.size).toBe(2);
  });

  test("parseHy2TrafficJson and parseHy2OnlineJson", () => {
    const traffic = parseHy2TrafficJson(
      JSON.stringify({
        "tok-1": { tx: 500, rx: 1500 },
        "tok-zero": { tx: 0, rx: 0 },
      }),
    );
    expect(traffic.get("tok-1")).toEqual({ upload: 500, download: 1500 });
    expect(traffic.has("tok-zero")).toBe(false);

    const online = parseHy2OnlineJson(JSON.stringify({ "tok-1": 2, "tok-2": 0 }));
    expect(online.get("tok-1")).toBe(2);
    expect(online.has("tok-2")).toBe(false);
  });

  test("parseSingboxClashConnections computes incremental deltas and online counts", () => {
    const snap1 = parseSingboxClashConnections(
      JSON.stringify({
        connections: [
          { id: "c1", metadata: { user: "tok-1" }, upload: 100, download: 300 },
          { id: "c2", metadata: { user: "tok-1" }, upload: 50, download: 150 },
        ],
      }),
      new Map(),
    );
    expect(snap1.deltas.get("tok-1")).toEqual({ upload: 150, download: 450 });
    expect(snap1.online.get("tok-1")).toBe(2);

    const snap2 = parseSingboxClashConnections(
      JSON.stringify({
        connections: [
          { id: "c1", metadata: { user: "tok-1" }, upload: 250, download: 900 },
        ],
      }),
      snap1.nextByConnId,
    );
    expect(snap2.deltas.get("tok-1")).toEqual({ upload: 150, download: 600 });
    expect(snap2.online.get("tok-1")).toBe(1);
    expect(snap2.nextByConnId.has("c2")).toBe(false);
  });

  test("resolveSubscriberToken matches exact token and cdn email prefix, ignores lock user", () => {
    const tokens = ["11111111-2222-4333-8444-555555555555", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"];
    expect(resolveSubscriberToken("11111111-2222-4333-8444-555555555555", tokens)).toBe(tokens[0]);
    expect(resolveSubscriberToken("cdn-aaaaaaaa@vpn-manager.local", tokens)).toBe(tokens[1]);
    expect(resolveSubscriberToken("_vpnmgr_locked", tokens)).toBeNull();
    expect(resolveSubscriberToken("unknown", tokens)).toBeNull();
  });

  test("parseDelimitedProbeOutput splits sections cleanly", () => {
    const sections = parseDelimitedProbeOutput(
      '===SECTION:a===\n{"x":1}\n===SECTION:b===\n{"y":2}\n',
    );
    expect(sections.a).toBe('{"x":1}');
    expect(sections.b).toBe('{"y":2}');
  });
});

describe("managed relay engine stats config rendering", () => {
  test("renderHy2ServerYaml emits trafficStats when configured", () => {
    const secret = deriveRelayStatsSecret("sync-key-1");
    const yaml = renderHy2ServerYaml({
      listenPort: 443,
      obfsPassword: "obfs",
      subscribers: [{ token: "tok-1", disabled: false }],
      ruSocksPort: 10881,
      trafficStats: { listen: `127.0.0.1:${RELAY_STATS_PORTS.hy2}`, secret },
    });
    expect(yaml).toContain("trafficStats:");
    expect(yaml).toContain(`listen: 127.0.0.1:${RELAY_STATS_PORTS.hy2}`);
    expect(yaml).toContain(`secret: ${secret}`);
  });

  test("renderTuicSingboxConfig and renderVlessVisionSingboxConfig emit experimental.clash_api", () => {
    const secret = deriveRelayStatsSecret("sync-key-2");
    const tuic = JSON.parse(
      renderTuicSingboxConfig({
        listenPort: 15831,
        tlsName: "sub.example.test",
        certPath: "/tmp/c.crt",
        keyPath: "/tmp/c.key",
        subscribers: [{ token: "tok-1", disabled: false }],
        clashApi: { listen: `127.0.0.1:${RELAY_STATS_PORTS.singboxTuic}`, secret },
      }),
    ) as { experimental?: { clash_api?: { external_controller?: string; secret?: string } } };
    expect(tuic.experimental?.clash_api?.external_controller).toBe(
      `127.0.0.1:${RELAY_STATS_PORTS.singboxTuic}`,
    );
    expect(tuic.experimental?.clash_api?.secret).toBe(secret);

    const vision = JSON.parse(
      renderVlessVisionSingboxConfig({
        listenPort: 9443,
        serverNames: ["yahoo.com"],
        privateKeyB64: "priv",
        shortIds: ["01234567"],
        subscribers: [{ token: "tok-1", disabled: false }],
        clashApi: { listen: `127.0.0.1:${RELAY_STATS_PORTS.singboxVision}`, secret },
      }),
    ) as { experimental?: { clash_api?: { external_controller?: string; secret?: string } } };
    expect(vision.experimental?.clash_api?.external_controller).toBe(
      `127.0.0.1:${RELAY_STATS_PORTS.singboxVision}`,
    );
  });

  test("renderExitXraySidecarConfig and renderXrayCdnJson emit stats, api, and policy", () => {
    const exitXray = JSON.parse(
      renderExitXraySidecarConfig({
        config: TEST_RELAY_PAIR_CONFIG_MINIMAL,
        secrets: {
          ...TEST_RELAY_PAIR_SECRETS_MINIMAL,
          exitXrayVlessencDecryption: "mlkem768x25519plus.native.0rtt.test-dec",
          exitXrayVlessencEncryption: "mlkem768x25519plus.native.0rtt.test-enc",
          panelRealityByTag: {
            "relay-selfsteal": { privateKeyB64: "p1", publicKeyB64: "u1", shortIds: ["aa"] },
            "relay-xhttp-reality": { privateKeyB64: "p2", publicKeyB64: "u2", shortIds: ["bb"] },
            "relay-tcp-reality": { privateKeyB64: "p3", publicKeyB64: "u3", shortIds: ["cc"] },
          },
        },
        certPath: "/tmp/c.crt",
        keyPath: "/tmp/c.key",
        tlsName: "sub.example.test",
        subscribers: [{ token: "tok-1", disabled: false }],
      }),
    ) as {
      stats?: Record<string, unknown>;
      api?: { listen?: string; services?: string[] };
      policy?: {
        system?: { statsInboundUplink?: boolean; statsInboundDownlink?: boolean };
        levels?: { "0"?: { statsUserUplink?: boolean; statsUserDownlink?: boolean } };
      };
    };
    expect(exitXray.stats).toEqual({});
    expect(exitXray.api?.listen).toBe(`127.0.0.1:${RELAY_STATS_PORTS.xrayExit}`);
    expect(exitXray.api?.services).toContain("StatsService");
    expect(exitXray.policy?.system?.statsInboundUplink).toBe(true);
    expect(exitXray.policy?.system?.statsInboundDownlink).toBe(true);
    expect(exitXray.policy?.levels?.["0"]?.statsUserUplink).toBe(true);
    expect(exitXray.policy?.levels?.["0"]?.statsUserDownlink).toBe(true);

    const cf = cdnFallbackEndpointSchema.parse({
      enabled: true,
      cdnHostname: "cdn.example.test",
      originHostname: "origin.example.test",
      xrayCdnListenPort: 20444,
    });
    const cdnXray = JSON.parse(
      renderXrayCdnJson(cf, TEST_RELAY_PAIR_SECRETS_MINIMAL, [{ token: "tok-1", disabled: false }]),
    ) as {
      stats?: Record<string, unknown>;
      api?: { listen?: string; services?: string[] };
      policy?: { levels?: { "0"?: { statsUserDownlink?: boolean } } };
    };
    expect(cdnXray.stats).toEqual({});
    expect(cdnXray.api?.listen).toBe(`127.0.0.1:${xrayCdnStatsPort(20444)}`);
    expect(cdnXray.policy?.levels?.["0"]?.statsUserDownlink).toBe(true);
  });
});

function encodeProtoVarint(value: number | bigint): number[] {
  let v = typeof value === "bigint" ? value : BigInt(value);
  const out: number[] = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

function encodeV2rayQueryStatsGrpcBase64(stats: Array<{ name: string; value: number }>): string {
  const te = new TextEncoder();
  const msgBytes: number[] = [];
  for (const s of stats) {
    const nameBytes = Array.from(te.encode(s.name));
    const sub: number[] = [
      0x0a, ...encodeProtoVarint(nameBytes.length), ...nameBytes,
      ...(s.value > 0 ? [0x10, ...encodeProtoVarint(s.value)] : []),
    ];
    msgBytes.push(0x0a, ...encodeProtoVarint(sub.length), ...sub);
  }
  const len = msgBytes.length;
  const frame = new Uint8Array(5 + len);
  frame[0] = 0;
  frame[1] = (len >>> 24) & 0xff;
  frame[2] = (len >>> 16) & 0xff;
  frame[3] = (len >>> 8) & 0xff;
  frame[4] = len & 0xff;
  frame.set(msgBytes, 5);
  return Buffer.from(frame).toString("base64");
}


describe("SQLite accumulation, live sync, and users traffic API", () => {
  async function seedDbWithPair() {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    const masterKey = new Uint8Array(32).fill(7);
    migrateTestDatabase(db, masterKey);
    const encPw = await encryptVpnPassword(masterKey, "test-pass");
    db.query(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (1, 'entry-1', '192.0.2.10', 22, 'root', ?, ?),
              (2, 'exit-1', '192.0.2.20', 22, 'root', ?, ?)`,
    ).run(encPw.ciphertext, encPw.nonce, encPw.ciphertext, encPw.nonce);
    db.query("INSERT INTO chains (id, name) VALUES (1, 'Test Chain')").run();
    db.query(
      "INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (1, 0, 1), (1, 1, 2)",
    ).run();

    const encSec = await encryptRelaySecrets(masterKey, TEST_RELAY_PAIR_SECRETS_MINIMAL);
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, apply_status)
       VALUES (1, 'pair-1', 1, 2, ?, ?, ?, 'applied')`,
    ).run(JSON.stringify(TEST_RELAY_PAIR_CONFIG_MINIMAL), encSec.ciphertext, encSec.nonce);

    const token = "11111111-2222-4333-8444-555555555555";
    const subId = insertRelaySubscriber(db, {
      relayPairId: 1,
      displayName: "Alice",
      token,
      linksB64Lines: "",
      xrayJson: "{}",
      singboxJson: "{}",
      clashJson: null,
      disabled: 0,
    });
    insertVpnUserWithToken(db, {
      id: "u-alice",
      name: "Alice",
      subscriptionToken: token,
      enabled: true,
    });
    db.query(
      `INSERT INTO vpn_user_chains (user_id, chain_id, relay_subscriber_id)
       VALUES ('u-alice', 1, ?)`,
    ).run(subId);

    return { db, masterKey, token };
  }

  test("syncRelayPairTrafficStats accumulates deltas, updates meta.json, and reflects in Subscription-Userinfo", async () => {
    const { db, masterKey, token } = await seedDbWithPair();
    const sshCalls: Array<{ host: string; remoteScript: string }> = [];
    const mockSsh = async (opts: { host: string; remoteScript: string }) => {
      sshCalls.push({ host: opts.host, remoteScript: opts.remoteScript });
      if (opts.host === "192.0.2.20") {
        return {
          code: 0,
          stdout: [
            "===SECTION:hy2_traffic===",
            JSON.stringify({ [token]: { tx: 1000, rx: 5000 } }),
            "===SECTION:hy2_online===",
            JSON.stringify({ [token]: 2 }),
            "===SECTION:hy2b_traffic===",
            "{}",
            "===SECTION:hy2b_online===",
            "{}",
            "===SECTION:xray_exit===",
            JSON.stringify({
              stat: [
                { name: `user>>>${token}>>>traffic>>>uplink`, value: "2000" },
                { name: `user>>>${token}>>>traffic>>>downlink`, value: "8000" },
              ],
            }),
            "===SECTION:sb_tuic===",
            JSON.stringify({ connections: [{ id: "tuic-1", metadata: { user: token }, upload: 300, download: 700 }] }),
            "===SECTION:sb_vision===",
            "{}",
          ].join("\n"),
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    const cache = new Map<string, SingboxConnSnapshot>();
    const res = await syncRelayPairTrafficStats({
      db,
      masterKey,
      relayPairId: 1,
      sshExec: mockSsh,
      singboxCache: cache,
    });
    expect(res.ok).toBe(true);
    expect(res.updatedSubscribers).toBe(1);
    expect(res.updatedUsers).toBe(1);
    // Entry meta.json refresh should have been invoked on 192.0.2.10
    expect(sshCalls.some((c) => c.host === "192.0.2.10" && c.remoteScript.includes("meta.json"))).toBe(true);

    const app = usersRoutes(db, { masterKey, sshExec: mockSsh });

    // Set quota and expiry via PATCH
    const patchRes = await app.request("/u-alice", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trafficLimitGb: 10, expireAt: 1893456000 }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      user: {
        uploadBytes: number;
        downloadBytes: number;
        totalBytes: number;
        trafficLimitGb: number;
        expireAt: number;
        onlineConnections: number;
        status: string;
      };
    };
    expect(patched.user.uploadBytes).toBe(3300);
    expect(patched.user.downloadBytes).toBe(13700);
    expect(patched.user.totalBytes).toBe(17000);
    expect(patched.user.trafficLimitGb).toBe(10);
    expect(patched.user.expireAt).toBe(1893456000);
    expect(patched.user.onlineConnections).toBe(3);
    expect(patched.user.status).toBe("online");

    // Verify Subscription-Userinfo header
    const sub = await renderUnifiedUserSubscription({
      db,
      masterKey,
      token,
      userAgent: "Happ/1.0",
    });
    expect(sub).not.toBeNull();
    expect(sub!.headers["Subscription-Userinfo"]).toBe(
      `upload=3300; download=13700; total=${10 * 1024 * 1024 * 1024}; expire=1893456000`,
    );

    // Reset traffic
    const resetRes = await app.request("/u-alice/reset-traffic", { method: "POST" });
    expect(resetRes.status).toBe(200);
    const resetJson = (await resetRes.json()) as { user: { uploadBytes: number; downloadBytes: number; totalBytes: number } };
    expect(resetJson.user.uploadBytes).toBe(0);
    expect(resetJson.user.downloadBytes).toBe(0);
    expect(resetJson.user.totalBytes).toBe(0);

    // Manual stats/sync endpoint
    const syncEndpointRes = await app.request("/stats/sync", { method: "POST" });
    expect(syncEndpointRes.status).toBe(200);
    const syncEndpointJson = (await syncEndpointRes.json()) as { ok: boolean; syncedPairs: number };
    expect(syncEndpointJson.ok).toBe(true);
    expect(syncEndpointJson.syncedPairs).toBe(1);

    // Verify probe script & meta script builders
    expect(buildExitStatsProbeScript({ statsSecret: "sec", xrayCdnPort: 21444 })).toContain("xray_cdn");
    expect(
      buildEntryMetaJsonUpdateScript([
        { token, name: "Alice", upload: 1, download: 2, total: 3, expire: 4 },
      ]),
    ).toContain(`/var/lib/vpn-subs/users/${token}`);
  });

  test("applyRelayPairTrafficDeltas marks over_limit and expired statuses accurately", async () => {
    const { db, masterKey, token } = await seedDbWithPair();
    applyRelayPairTrafficDeltas({
      db,
      relayPairId: 1,
      deltasByToken: new Map([[token, { upload: 500, download: 600 }]]),
      onlineByToken: new Map(),
    });
    const app = usersRoutes(db, { masterKey });
    const overRes = await app.request("/u-alice", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trafficLimitBytes: 1000 }),
    });
    const overJson = (await overRes.json()) as { user: { status: string } };
    expect(overJson.user.status).toBe("over_limit");

    const expRes = await app.request("/u-alice", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expireAt: 1000 }),
    });
    const expJson = (await expRes.json()) as { user: { status: string } };
    expect(expJson.user.status).toBe("expired");
  });

  test("syncRelayPairTrafficStats uses elevated stdoutLimit and parses xray stats larger than 16 KiB", async () => {
    const { db, masterKey, token } = await seedDbWithPair();
    const paddingStat = {
      name: `user>>>pad-${"x".repeat(200)}>>>traffic>>>uplink`,
      value: "1",
    };
    const statEntries = Array.from({ length: 90 }, () => paddingStat);
    statEntries.push({ name: `user>>>${token}>>>traffic>>>uplink`, value: "4242" });
    const xrayBody = JSON.stringify({ stat: statEntries });
    expect(xrayBody.length).toBeGreaterThan(16 * 1024);

    const mockSsh = async (opts: {
      remoteScript: string;
      stdoutLimit?: number;
    }) => {
      if (opts.remoteScript.includes("===SECTION:hy2_traffic===")) {
        expect(opts.stdoutLimit).toBe(RELAY_STATS_SSH_STDOUT_LIMIT);
        return {
          code: 0,
          stdout: [
            "===SECTION:hy2_traffic===",
            "{}",
            "===SECTION:hy2_online===",
            "{}",
            "===SECTION:hy2b_traffic===",
            "{}",
            "===SECTION:hy2b_online===",
            "{}",
            "===SECTION:xray_exit===",
            xrayBody,
            "===SECTION:sb_tuic===",
            "{}",
            "===SECTION:sb_vision===",
            "{}",
          ].join("\n"),
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    const res = await syncRelayPairTrafficStats({
      db,
      masterKey,
      relayPairId: 1,
      sshExec: mockSsh,
      singboxCache: new Map(),
    });
    expect(res.ok).toBe(true);
    expect(res.updatedSubscribers).toBe(1);
    const sub = db
      .query<{ traffic_upload: number }, [number]>(
        "SELECT traffic_upload FROM relay_subscribers WHERE relay_pair_id = ?",
      )
      .get(1);
    expect(sub?.traffic_upload).toBe(4242);
  });

  test("exit on-chain journal failure does not block xray traffic stats persistence", async () => {
    const { db, masterKey, token } = await seedDbWithPair();
    const mockSsh = async (opts: { remoteScript: string }) => {
      if (opts.remoteScript.includes("onchain_exit_logs")) {
        throw new Error("journalctl timed out");
      }
      if (opts.remoteScript.includes("===SECTION:hy2_traffic===")) {
        return {
          code: 0,
          stdout: [
            "===SECTION:hy2_traffic===",
            JSON.stringify({ [token]: { tx: 11, rx: 22 } }),
            "===SECTION:hy2_online===",
            "{}",
            "===SECTION:hy2b_traffic===",
            "{}",
            "===SECTION:hy2b_online===",
            "{}",
            "===SECTION:xray_exit===",
            JSON.stringify({
              stat: [{ name: `user>>>${token}>>>traffic>>>downlink`, value: "33" }],
            }),
            "===SECTION:sb_tuic===",
            "{}",
            "===SECTION:sb_vision===",
            "{}",
          ].join("\n"),
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await syncRelayPairTrafficStats({
        db,
        masterKey,
        relayPairId: 1,
        sshExec: mockSsh,
        singboxCache: new Map(),
      });
      expect(res.ok).toBe(true);
      expect(res.updatedSubscribers).toBe(1);
      const sub = db
        .query<{ traffic_upload: number; traffic_download: number }, [number]>(
          "SELECT traffic_upload, traffic_download FROM relay_subscribers WHERE relay_pair_id = ?",
        )
        .get(1);
      expect(sub?.traffic_upload).toBe(11);
      expect(sub?.traffic_download).toBe(55);
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("[relay-traffic]"))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("syncRelayPairTrafficStats logs exit stats probe failures", async () => {
    const { db, masterKey } = await seedDbWithPair();
    const mockSsh = async () => {
      throw new Error("SSH transport reset");
    };
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await syncRelayPairTrafficStats({
        db,
        masterKey,
        relayPairId: 1,
        sshExec: mockSsh,
      });
      expect(res.ok).toBe(false);
      expect(
        warnSpy.mock.calls.some(
          (c) =>
            String(c[0]).includes("[relay-traffic]") &&
            String(c[0]).includes("exit stats probe failed"),
        ),
      ).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("syncRelayPairTrafficStats uses v2ray_api deltas without double-counting Clash API, preserving online", async () => {
    const { db, masterKey, token } = await seedDbWithPair();
    const tuicV2rayB64 = encodeV2rayQueryStatsGrpcBase64([
      { name: `user>>>${token}>>>traffic>>>uplink`, value: 2000 },
      { name: `user>>>${token}>>>traffic>>>downlink`, value: 8000 },
    ]);
    const visionV2rayB64 = encodeV2rayQueryStatsGrpcBase64([
      { name: `user>>>${token}>>>traffic>>>uplink`, value: 500 },
      { name: `user>>>${token}>>>traffic>>>downlink`, value: 1500 },
    ]);
    const mockSsh = async (opts: { remoteScript: string }) => {
      if (opts.remoteScript.includes("sb_tuic_v2ray")) {
        return {
          stdout: [
            "===SECTION:hy2_traffic===",
            "{}",
            "===SECTION:hy2_online===",
            "{}",
            "===SECTION:hy2b_traffic===",
            "{}",
            "===SECTION:hy2b_online===",
            "{}",
            "===SECTION:xray_exit===",
            "{}",
            "===SECTION:sb_tuic_v2ray===",
            tuicV2rayB64,
            "===SECTION:sb_tuic===",
            // Clash API also reports an active connection with 9999 bytes — must NOT be double-counted!
            JSON.stringify({
              connections: [{ id: "c-tuic", metadata: { user: token }, upload: 9999, download: 9999 }],
            }),
            "===SECTION:sb_vision_v2ray===",
            visionV2rayB64,
            "===SECTION:sb_vision===",
            JSON.stringify({ connections: [] }),
          ].join("\n"),
          stderr: "",
          code: 0,
        };
      }
      return { stdout: "", stderr: "", code: 0 };
    };

    const res = await syncRelayPairTrafficStats({
      db,
      masterKey,
      relayPairId: 1,
      sshExec: mockSsh,
      singboxCache: new Map<string, SingboxConnSnapshot>(),
    });
    expect(res.ok).toBe(true);
    const app = usersRoutes(db, { masterKey });
    const listRes = await app.request("/");
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      users: Array<{ id: string; uploadBytes: number; downloadBytes: number; onlineConnections: number }>;
    };
    const alice = listJson.users.find((u) => u.id === "u-alice");
    expect(alice?.uploadBytes).toBe(2500);
    expect(alice?.downloadBytes).toBe(9500);
    expect(alice?.onlineConnections).toBe(1);
  });

});


describe("sing-box v2ray_api cumulative stats", () => {
  test("parseV2rayStatsGrpcBase64 decodes multi-user stats, empty valid frame, and rejects invalid frames", () => {
    const b64 = encodeV2rayQueryStatsGrpcBase64([
      { name: "user>>>tok-1>>>traffic>>>uplink", value: 12345 },
      { name: "user>>>tok-1>>>traffic>>>downlink", value: 65651 },
      { name: "user>>>tok-2>>>traffic>>>downlink", value: 999999 },
      { name: "inbound>>>tuic-in>>>traffic>>>downlink", value: 777 },
      { name: "user>>>tok-zero>>>traffic>>>uplink", value: 0 },
    ]);
    const parsed = parseV2rayStatsGrpcBase64(b64);
    expect(parsed).not.toBeNull();
    expect(parsed!.get("tok-1")).toEqual({ upload: 12345, download: 65651 });
    expect(parsed!.get("tok-2")).toEqual({ upload: 0, download: 999999 });
    expect(parsed!.has("tok-zero")).toBe(false);
    expect(parsed!.size).toBe(2);

    // Valid empty gRPC response (5 zero bytes -> "AAAAAAA=") must return empty Map, not null
    const emptyValid = parseV2rayStatsGrpcBase64(encodeV2rayQueryStatsGrpcBase64([]));
    expect(emptyValid).not.toBeNull();
    expect(emptyValid!.size).toBe(0);

    // Invalid / empty / truncated outputs return null to trigger Clash API fallback
    expect(parseV2rayStatsGrpcBase64("")).toBeNull();
    expect(parseV2rayStatsGrpcBase64("not-a-grpc-frame")).toBeNull();
    expect(parseV2rayStatsGrpcBase64(Buffer.from([1, 0, 0, 0, 0]).toString("base64"))).toBeNull();
    expect(parseV2rayStatsGrpcBase64(Buffer.from([0, 0, 0, 0, 10, 1, 2]).toString("base64"))).toBeNull();
  });

  test("probe scripts include sing-box v2ray_api gRPC sections and ports", () => {
    const exitScript = buildExitStatsProbeScript({ statsSecret: "sec" });
    expect(exitScript).toContain("===SECTION:xray_inbound===");
    expect(exitScript).toContain('-pattern "inbound>>>"');
    expect(exitScript).toContain("===SECTION:sb_tuic_v2ray===");
    expect(exitScript).toContain("===SECTION:sb_vision_v2ray===");
    expect(exitScript).toContain(`127.0.0.1:${RELAY_STATS_PORTS.singboxTuicV2ray}/v2ray.core.app.stats.command.StatsService/QueryStats`);
    expect(exitScript).toContain(`127.0.0.1:${RELAY_STATS_PORTS.singboxVisionV2ray}/v2ray.core.app.stats.command.StatsService/QueryStats`);

    const entryScript = buildEntryStatsProbeScript({ statsSecret: "sec" });
    expect(entryScript).not.toContain("sb_entry_fast");
  });

  test("sing-box configs emit experimental.v2ray_api with matching user names", () => {
    const subs = [
      { token: "11111111-2222-4333-8444-555555555555", disabled: false },
      { token: "22222222-2222-4333-8444-555555555555", disabled: true },
    ];
    const tuicCfg = JSON.parse(
      renderTuicSingboxConfig({
        listenPort: 15831,
        tlsName: "sub.example.test",
        certPath: "/etc/cert.pem",
        keyPath: "/etc/key.pem",
        subscribers: subs,
        lockSeed: "seed",
        clashApi: { listen: "127.0.0.1:19921", secret: "sec" },
        v2rayApi: { listen: "127.0.0.1:19931" },
      }),
    ) as { experimental?: { clash_api?: unknown; v2ray_api?: { listen: string; stats: { enabled: boolean; users: string[] } } } };
    expect(tuicCfg.experimental?.clash_api).toBeDefined();
    expect(tuicCfg.experimental?.v2ray_api).toEqual({
      listen: "127.0.0.1:19931",
      stats: { enabled: true, users: ["11111111-2222-4333-8444-555555555555"] },
    });

    const visionCfg = JSON.parse(
      renderVlessVisionSingboxConfig({
        listenPort: 9443,
        serverNames: ["yahoo.com"],
        privateKeyB64: "priv",
        shortIds: ["abcd"],
        subscribers: subs,
        lockSeed: "seed",
        clashApi: { listen: "127.0.0.1:19922", secret: "sec" },
        v2rayApi: { listen: "127.0.0.1:19932" },
      }),
    ) as { experimental?: { v2ray_api?: { listen: string; stats: { enabled: boolean; users: string[] } } } };
    expect(visionCfg.experimental?.v2ray_api).toEqual({
      listen: "127.0.0.1:19932",
      stats: { enabled: true, users: ["11111111-2222-4333-8444-555555555555"] },
    });

  });

  test("install_bins checks with_v2ray_api tag and atomically upgrades sing-box", () => {
    const phases = buildEntryRelayApplyPhases({
      backupStamp: "20261221",
      backupPaths: [],
      dockerE2e: false,
    });
    const installPhase = phases.find((p) => p.id === "install_bins");
    expect(installPhase).toBeDefined();
    expect(installPhase!.script).toContain("with_v2ray_api");
    expect(installPhase!.script).toContain("bisqet/vpn-manager/releases/download/sing-box-v1.11.5-v2ray-api");
    expect(installPhase!.script).toContain("/usr/local/bin/sing-box.new");
    expect(installPhase!.script).toContain("mv -f /usr/local/bin/sing-box.new /usr/local/bin/sing-box");
  });

});
