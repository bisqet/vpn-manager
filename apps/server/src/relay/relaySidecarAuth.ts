import { normalizeVlessUuid } from "./relayPanelClientMerge";
import { randomToken } from "./keys";
import { requireHy2ObfsSecrets, requireTuicTlsPaths } from "./relayRenderGuards";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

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
}): string {
  const userpass = hy2UserpassMap(input.subscribers);
  if (Object.keys(userpass).length === 0) {
    // Non-published lock cred: hysteria rejects real users; not stored in DB or logs.
    userpass._vpnmgr_locked = randomToken(24);
  }
  const lines = Object.entries(userpass).map(([u, p]) => `    ${u}: ${p}`);
  const userpassBody = lines.join("\n");
  return `listen: :${input.listenPort}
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
acl:
  inline:
    - ruexit(suffix:ru)
    - ruexit(geoip:ru)
    - direct(all)
${input.tlsCertPath && input.tlsKeyPath ? `tls:\n  cert: ${input.tlsCertPath}\n  key: ${input.tlsKeyPath}\n` : ""}`;
}

export function renderTuicSingboxConfig(input: {
  listenPort: number;
  tlsName: string;
  certPath: string;
  keyPath: string;
  subscribers: SidecarSubscriber[];
}): string {
  let users = input.subscribers
    .filter((s) => !s.disabled)
    .map((s) => {
      const uuid = normalizeVlessUuid(s.token);
      return { name: s.token, uuid, password: s.token };
    });
  if (users.length === 0) {
    users = [{ name: "_vpnmgr_locked", uuid: crypto.randomUUID(), password: randomToken(24) }];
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

export function renderSidecarReloadScript(): string {
  return `#!/bin/bash
set -euo pipefail
systemctl try-reload-or-restart test-hy2.service test-hy2-b.service test-tuic.service 2>/dev/null || {
  systemctl restart test-hy2.service test-hy2-b.service test-tuic.service 2>/dev/null || true
}
`;
}

export function renderExitSidecarAuthFiles(input: {
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  subscribers: SidecarSubscriber[];
}): Record<string, string> {
  const { obfs, obfsB } = requireHy2ObfsSecrets(input.secrets);
  const tlsName = input.config.exitAddresses.tlsName ?? "relay.example";
  const { certPath, keyPath } = requireTuicTlsPaths(input.secrets);
  const hy2 = renderHy2ServerYaml({
    listenPort: 443,
    obfsPassword: obfs,
    subscribers: input.subscribers,
    ruSocksPort: 10881,
  });
  const hy2b = renderHy2ServerYaml({
    listenPort: 16443,
    obfsPassword: obfsB,
    subscribers: input.subscribers,
    ruSocksPort: 10881,
  });
  const dockerHy2 = process.env.RELAY_E2E_LOCAL_XRAY === "1";
  return {
    "/opt/vpn-manager/test-hy2/config.yaml": dockerHy2 ? hy2YamlForDockerE2e(hy2) : hy2,
    "/opt/vpn-manager/test-hy2-b/config.yaml": dockerHy2 ? hy2YamlForDockerE2e(hy2b) : hy2b,
    "/opt/vpn-manager/test-tuic/config.json": renderTuicSingboxConfig({
      listenPort: 15831,
      tlsName,
      certPath,
      keyPath,
      subscribers: input.subscribers,
    }),
    "/usr/local/sbin/vpn-relay-reload-sidecars.sh": renderSidecarReloadScript(),
  };
}