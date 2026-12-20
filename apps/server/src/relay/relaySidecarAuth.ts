import { createHash } from "node:crypto";
import { normalizeVlessUuid } from "./relayPanelClientMerge";
import { requireHy2ObfsSecrets, requireTuicTlsPaths } from "./relayRenderGuards";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

/** Deterministic per pair; derived from encrypted sync key, not shipped in the public repo. */
export function sidecarLockCredentials(syncKey: string): {
  hy2User: string;
  hy2Pass: string;
  tuicUuid: string;
  tuicPass: string;
} {
  const hy2Pass = createHash("sha256").update(`${syncKey}:hy2-lock-v1`).digest("base64url").slice(0, 32);
  const tuicPass = createHash("sha256").update(`${syncKey}:tuic-lock-v1`).digest("base64url").slice(0, 32);
  const raw = createHash("sha256").update(`${syncKey}:tuic-uuid-v1`).digest().subarray(0, 16);
  raw[6] = (raw[6]! & 0x0f) | 0x40;
  raw[8] = (raw[8]! & 0x3f) | 0x80;
  const hex = Buffer.from(raw).toString("hex");
  const tuicUuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  return { hy2User: "_vpnmgr_locked", hy2Pass, tuicUuid, tuicPass };
}

export type SidecarSubscriber = {
  token: string;
  disabled: boolean;
};

export function hy2UserpassMap(subscribers: SidecarSubscriber[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const s of subscribers) {
    if (s.disabled) continue;
    map[s.token] = s.token;
  }
  return map;
}

/** Docker e2e has no xray socks on 10881 — hysteria must not depend on ruexit outbound. */
function hy2YamlForDockerE2e(yaml: string): string {
  const directOnly = yaml.replace(
    /outbounds:[\s\S]*$/m,
    `outbounds:
  - name: direct
    type: direct
acl:
  inline:
    - direct(all)
`,
  );
  if (directOnly.includes("\ntls:")) return directOnly;
  return `${directOnly}tls:
  cert: /opt/vpn-manager/test-hy2/tls.crt
  key: /opt/vpn-manager/test-hy2/tls.key
`;
}

export function renderHy2ServerYaml(input: {
  listenPort: number;
  obfsPassword: string;
  subscribers: SidecarSubscriber[];
  ruSocksPort: number;
  tlsCertPath?: string;
  tlsKeyPath?: string;
  /** Optional local geoip.dat path; omitted by default so hysteria never attempts external geoip.dat downloads on startup. */
  geoipPath?: string;
  /** When no enabled subscribers, derive non-published lock userpass from this. */
  lockSeed?: string;
}): string {
  const userpass = hy2UserpassMap(input.subscribers);
  if (Object.keys(userpass).length === 0) {
    if (!input.lockSeed) {
      throw new Error("relay render: hy2 userpass empty but lockSeed (subscriptionSyncKey) missing");
    }
    const lock = sidecarLockCredentials(input.lockSeed);
    userpass[lock.hy2User] = lock.hy2Pass;
  }
  const lines = Object.entries(userpass).map(([u, p]) => `    ${u}: ${p}`);
  const userpassBody = lines.join("\n");
  return `listen: :${input.listenPort}
quic:
  maxIdleTimeout: 60s
  disablePathMTUDiscovery: true
obfs:
  type: salamander
  salamander:
    password: ${input.obfsPassword}
auth:
  type: userpass
  userpass:
${userpassBody}
outbounds:
  - name: ruexit
    type: socks5
    socks5:
      addr: 127.0.0.1:${input.ruSocksPort}
  - name: direct
    type: direct
acl:${input.geoipPath ? `\n  geoip: ${input.geoipPath}` : ""}
  inline:
    - ruexit(suffix:ru)
    - ruexit(suffix:rf)${input.geoipPath ? "\n    - ruexit(geoip:ru)" : ""}
    - direct(all)
${input.tlsCertPath && input.tlsKeyPath ? `tls:\n  cert: ${input.tlsCertPath}\n  key: ${input.tlsKeyPath}\n` : ""}`;
}

export function renderTuicSingboxConfig(input: {
  listenPort: number;
  tlsName: string;
  certPath: string;
  keyPath: string;
  subscribers: SidecarSubscriber[];
  lockSeed?: string;
}): string {
  let users = input.subscribers
    .filter((s) => !s.disabled)
    .map((s) => {
      const uuid = normalizeVlessUuid(s.token);
      return { name: s.token, uuid, password: s.token };
    });
  if (users.length === 0) {
    if (!input.lockSeed) {
      throw new Error("relay render: tuic users empty but lockSeed (subscriptionSyncKey) missing");
    }
    const lock = sidecarLockCredentials(input.lockSeed);
    users = [{ name: lock.hy2User, uuid: lock.tuicUuid, password: lock.tuicPass }];
  }
  return JSON.stringify(
    {
      inbounds: [
        {
          type: "tuic",
          tag: "tuic-in",
          listen: "::",
          listen_port: input.listenPort,
          users,
          tls: {
            enabled: true,
            server_name: input.tlsName,
            certificate_path: input.certPath,
            key_path: input.keyPath,
          },
        },
      ],
      outbounds: [{ type: "direct", tag: "direct" }],
      route: { final: "direct" },
    },
    null,
    2,
  );
}

export const DEFAULT_VISION_REALITY_SNI = "yahoo.com";

export function shouldRenderVisionSidecar(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  opts?: { skipVisionSidecar?: boolean },
): boolean {
  if (opts?.skipVisionSidecar) return false;
  if (process.env.RELAY_E2E_LOCAL_XRAY === "1" || config.relayE2eDockerMode === true) return false;
  if (config.adoption) return false;
  const vision = secrets.panelRealityByTag?.["relay-vision"];
  return Boolean(vision?.privateKeyB64 && vision.publicKeyB64 && vision.shortIds[0]);
}

export function renderVlessVisionSingboxConfig(input: {
  listenPort: number;
  sni: string;
  privateKeyB64: string;
  shortIds: string[];
  subscribers: SidecarSubscriber[];
  lockSeed?: string;
}): string {
  let users = input.subscribers
    .filter((s) => !s.disabled)
    .map((s) => ({
      name: s.token,
      uuid: normalizeVlessUuid(s.token),
      flow: "xtls-rprx-vision",
    }));
  if (users.length === 0) {
    if (!input.lockSeed) {
      throw new Error("relay render: vision users empty but lockSeed (subscriptionSyncKey) missing");
    }
    const lock = sidecarLockCredentials(input.lockSeed);
    users = [{ name: lock.hy2User, uuid: lock.tuicUuid, flow: "xtls-rprx-vision" }];
  }
  return JSON.stringify(
    {
      log: { level: "warn" },
      inbounds: [
        {
          type: "vless",
          tag: "vless-vision-in",
          listen: "127.0.0.1",
          listen_port: input.listenPort,
          users,
          tls: {
            enabled: true,
            server_name: input.sni,
            reality: {
              enabled: true,
              handshake: {
                server: input.sni,
                server_port: 443,
              },
              private_key: input.privateKeyB64,
              short_id: input.shortIds,
            },
          },
        },
      ],
      outbounds: [{ type: "direct", tag: "direct" }],
      route: { final: "direct" },
    },
    null,
    2,
  );
}

export function renderSidecarReloadScript(opts?: { includeVision?: boolean }): string {
  const units = opts?.includeVision
    ? "test-hy2.service test-hy2-b.service test-tuic.service test-vless-vision.service"
    : "test-hy2.service test-hy2-b.service test-tuic.service";
  return `#!/bin/bash
set -euo pipefail
systemctl try-reload-or-restart ${units} 2>/dev/null || {
  systemctl restart ${units} 2>/dev/null || true
}
`;
}

export function renderExitSidecarAuthFiles(input: {
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  subscribers: SidecarSubscriber[];
  skipVisionSidecar?: boolean;
}): Record<string, string> {
  const obfs = requireHy2ObfsSecrets(input.secrets, input.config, "hy2");
  const obfsB = requireHy2ObfsSecrets(input.secrets, input.config, "hy2b");
  const tlsName = input.config.sidecarTls?.domain?.trim() || input.config.exitAddresses.tlsName || "relay.example";
  const { certPath, keyPath } = requireTuicTlsPaths(input.secrets, input.config);
  const lockSeed = input.secrets.subscriptionSyncKey;
  const hy2 = renderHy2ServerYaml({
    listenPort: 443,
    obfsPassword: obfs,
    subscribers: input.subscribers,
    ruSocksPort: 10881,
    tlsCertPath: certPath,
    tlsKeyPath: keyPath,
    lockSeed,
  });
  const hy2b = renderHy2ServerYaml({
    listenPort: 16443,
    obfsPassword: obfsB,
    subscribers: input.subscribers,
    ruSocksPort: 10881,
    tlsCertPath: certPath,
    tlsKeyPath: keyPath,
    lockSeed,
  });
  const dockerHy2 = process.env.RELAY_E2E_LOCAL_XRAY === "1";
  const includeVision = shouldRenderVisionSidecar(input.config, input.secrets, {
    skipVisionSidecar: input.skipVisionSidecar,
  });
  const out: Record<string, string> = {
    "/opt/vpn-manager/test-hy2/config.yaml": dockerHy2 ? hy2YamlForDockerE2e(hy2) : hy2,
    "/opt/vpn-manager/test-hy2-b/config.yaml": dockerHy2 ? hy2YamlForDockerE2e(hy2b) : hy2b,
    "/opt/vpn-manager/test-tuic/config.json": renderTuicSingboxConfig({
      listenPort: 15831,
      tlsName,
      certPath,
      keyPath,
      subscribers: input.subscribers,
      lockSeed,
    }),
    "/usr/local/sbin/vpn-relay-reload-sidecars.sh": renderSidecarReloadScript({ includeVision }),
  };
  if (includeVision) {
    const vision = input.secrets.panelRealityByTag!["relay-vision"]!;
    out["/opt/vpn-manager/test-vless-vision/config.json"] = renderVlessVisionSingboxConfig({
      listenPort: 9443,
      sni: DEFAULT_VISION_REALITY_SNI,
      privateKeyB64: vision.privateKeyB64,
      shortIds: vision.shortIds,
      subscribers: input.subscribers,
      lockSeed,
    });
  }
  return out;
}