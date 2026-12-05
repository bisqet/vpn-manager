import { describe, expect, test } from "bun:test";
import {
  enrichSubsUserTrafficFromPanel,
  panelAdoptionFromDockerProbe,
  parseSecretsFromEntryFiles,
  parseSubsUsersJson,
} from "./liveImportParse";
import type { DockerProbeResult } from "./liveImportDockerProbe";

describe("liveImportParse", () => {
  test("entry rathole + wg", () => {
    const sec = parseSecretsFromEntryFiles({
      "/etc/vpn-relay/rathole-server.toml": 'default_token = "tok12345678"\nlocal_private_key = "noisePriv"\n',
      "/etc/vpn-relay/fast.json": JSON.stringify({
        endpoints: [{ private_key: "wgPriv", peers: [{ public_key: "wgPub" }] }],
        inbounds: [{ password: "sspass" }],
      }),
      "/etc/vpn-subs/synckey": "synckey123456789012",
    });
    expect(sec.ratholeToken).toBe("tok12345678");
    expect(sec.wgEntryPrivateKeyB64).toBe("wgPriv");
    expect(sec.ssRuexitPassword).toBe("sspass");
    expect(sec.subscriptionSyncKey).toBe("synckey123456789012");
  });

  test("subs users json object shape", () => {
    const u = parseSubsUsersJson(JSON.stringify({ users: [{ name: "a", token: "t".repeat(20) }] }));
    expect(u[0]!.displayName).toBe("a");
    expect(u[0]!.token).toBe("t".repeat(20));
  });

  test("subs users json array shape", () => {
    const u = parseSubsUsersJson(JSON.stringify([{ name: "b", token: "u".repeat(20), emails: [] }]));
    expect(u[0]!.displayName).toBe("b");
  });

  test("enrichSubsUserTrafficFromPanel fills zero traffic from x-ui clients", () => {
    const users = parseSubsUsersJson(
      JSON.stringify([{ name: "u", token: "t".repeat(24), emails: ["a@example.com"] }]),
    );
    const probe = {
      containers: [],
      sidecar: {},
      ss: "",
      awgSystemd: false,
      xuiContainer: null,
      panel: {
        dbPath: "/db",
        error: null,
        inbounds: [],
        clients: [{ id: 1, email: "a@example.com", up: 50, down: 99 }],
        clientInbounds: [],
        clientTraffics: [{ email: "a@example.com", client_id: 99, up: 50, down: 99 }],
      },
    } as DockerProbeResult;
    const out = enrichSubsUserTrafficFromPanel(users, probe);
    expect(out[0]!.trafficUpload).toBe(50);
    expect(out[0]!.trafficDownload).toBe(99);
  });

  test("enrichSubsUserTrafficFromPanel sums traffic across all subscriber emails", () => {
    const users = parseSubsUsersJson(
      JSON.stringify([
        {
          name: "u",
          token: "t".repeat(24),
          emails: ["one@test.invalid", "two@test.invalid"],
        },
      ]),
    );
    const probe = {
      containers: [],
      sidecar: {},
      ss: "",
      awgSystemd: false,
      xuiContainer: null,
      panel: {
        dbPath: "/db",
        error: null,
        inbounds: [],
        clients: [],
        clientInbounds: [],
        clientTraffics: [
          { email: "one@test.invalid", up: 10, down: 20 },
          { email: "two@test.invalid", up: 3, down: 4 },
        ],
      },
    } as DockerProbeResult;
    const out = enrichSubsUserTrafficFromPanel(users, probe);
    expect(out[0]!.trafficUpload).toBe(13);
    expect(out[0]!.trafficDownload).toBe(24);
  });

  test("enrichSubsUserTrafficFromPanel prefers client_traffics email not client id order", () => {
    const users = parseSubsUsersJson(
      JSON.stringify([{ name: "u", token: "t".repeat(24), emails: ["user@test.invalid"] }]),
    );
    const probe = {
      containers: [],
      sidecar: {},
      ss: "",
      awgSystemd: false,
      xuiContainer: null,
      panel: {
        dbPath: "/db",
        error: null,
        inbounds: [],
        clients: [{ id: 1, email: "user@test.invalid", up: 1, down: 2 }],
        clientInbounds: [],
        clientTraffics: [{ email: "user@test.invalid", client_id: 77, up: 4_000_000, down: 2_000_000 }],
      },
    } as DockerProbeResult;
    const out = enrichSubsUserTrafficFromPanel(users, probe);
    expect(out[0]!.trafficUpload).toBe(4_000_000);
    expect(out[0]!.trafficDownload).toBe(2_000_000);
  });

  test("subs users json carries traffic counters", () => {
    const u = parseSubsUsersJson(
      JSON.stringify([{ name: "b", token: "u".repeat(20), upload: 100, download: 200, total: 300, expire: 9 }]),
    );
    expect(u[0]!.trafficUpload).toBe(100);
    expect(u[0]!.trafficDownload).toBe(200);
  });

  test("xhttp+tls inbound kind is xhttp-tls not vision-reality-xhttp", () => {
    const probe: DockerProbeResult = {
      containers: [],
      sidecar: {},
      ss: "",
      awgSystemd: false,
      xuiContainer: null,
      panel: {
        dbPath: "/db",
        error: null,
        inbounds: [
          {
            id: 13,
            port: 443,
            tag: "relay-xhttp-tls",
            remark: "imported-xhttp-tls",
            protocol: "vless",
            stream_settings: JSON.stringify({ network: "xhttp", security: "tls" }),
          },
        ],
        clients: [],
        clientInbounds: [],
      },
    };
    const panel = panelAdoptionFromDockerProbe(probe);
    expect(panel.panelInboundAdoptions[0]?.kind).toBe("xhttp-tls");
  });
});