import type { Database } from "bun:sqlite";
import type { SshExecFn } from "../vpn/sshExec";
import {
  backboneNamespace,
  pairNamespace,
  pairRoleNamespace,
  resolveIsolatedPaths,
  shouldTearDownSharedBackboneResources,
  type RelaySide,
} from "./isolation";
import { renderTransactionalNginxSnippetRemoveScript } from "./relayNginxTransactional";
import {
  backboneUfwCommentTag,
  isolatedAcmeUfwTag,
  renderIsolatedUfwDeleteByExactTagShell,
} from "./isolatedRelayFirewall";
import { isIsolatedRelayPair, tieredIsolatedSkipsRuexit } from "./isolatedRelay";
import { getPurposeSpec } from "./portAllocator";
import { activeCdnFallback } from "./cdnFallback/schema";
import { xrayCdnConfigPath } from "./cdnFallback/render";
import type { RelayPairConfig } from "./types";

export type TeardownSide = RelaySide;

export type PairTeardownScope = {
  pairId: number;
  entryProfileId: number;
  exitProfileId: number;
  includeSharedBackbone: boolean;
};

export function pairTeardownScope(
  db: Database,
  pairId: number,
  entryProfileId: number,
  exitProfileId: number,
  config: RelayPairConfig | null | undefined,
): PairTeardownScope {
  const shareBackbone = config?.shareBackbone ?? true;
  return {
    pairId,
    entryProfileId,
    exitProfileId,
    includeSharedBackbone: shouldTearDownSharedBackboneResources(
      db,
      pairId,
      entryProfileId,
      exitProfileId,
      shareBackbone,
    ),
  };
}

/** Units that vpn-manager teardown and Clear server must NEVER stop, disable, or remove. */
export const PROTECTED_UNITS = [
  "vpn-manager.service",
  "nginx.service",
  "xray-cdn.service",
  "cdn-quota-guard.service",
  "cdn-quota-guard.timer",
  "ssh.service",
  "sshd.service",
] as const;

const PROTECTED_UNIT_SET = new Set<string>(PROTECTED_UNITS);

export const ENTRY_MANAGED_UNITS = [
  "vpn-relay.service",
  "vpn-backbone.service",
  "vpn-backbone-udp-bridge.service",
  "vpn-backbone-udp-exit.service",
  "vpn-backbone-watchdog.service",
  "vpn-fast.service",
  "vpn-relay-fw.service",
  "vpn-backbone-watch.service",
  "vpn-backbone-watch.timer",
  "vpn-subs-http.service",
  "vpn-subs-sync.service",
  "vpn-subs-sync.timer",
  "vpn-sub-sync.service",
  "vpn-sub-sync.timer",
] as const;

export const EXIT_MANAGED_UNITS = [
  "vpn-relay.service",
  "vpn-backbone-xray-exit.service",
  "vpn-fast.service",
  "vpn-ruexit-fw.service",
  "vpn-backbone-watch.service",
  "vpn-backbone-watch.timer",
  "test-hy2.service",
  "test-hy2-b.service",
  "test-tuic.service",
  "test-vless-vision.service",
  "test-xray-exit.service",
  "test-selfsteal.service",
] as const;

export const ALL_MANAGED_STATIC_UNITS = Array.from(
  new Set<string>([...ENTRY_MANAGED_UNITS, ...EXIT_MANAGED_UNITS, "vpn-manager-mgmt-bridge.service"]),
);

export const ENTRY_MANAGED_PATHS = [
  "/etc/vpn-relay",
  "/var/lib/vpn-subs",
  "/etc/vpn-subs",
  "/usr/local/lib/vpn-subs",
  "/usr/local/bin/vpn-subs-promote",
  "/usr/local/bin/vpn-subs-sync",
  "/usr/local/sbin/vpn-relay-fw.sh",
  "/usr/local/sbin/vpn-fast-check.sh",
  "/usr/local/sbin/vpn-backbone-watch.sh",
  "/usr/local/sbin/vpn-backbone-watchdog.sh",
  "/usr/local/lib/vpn-backbone/watchdog.py",
  "/var/lib/vpn-backbone",
  "/usr/local/sbin/vpn-sub-sync.sh",
] as const;

export const EXIT_MANAGED_PATHS = [
  "/etc/vpn-relay",
  "/opt/vpn-manager/test-*",
  "/var/lib/vpn-subs",
  "/root/vpn-subs",
  "/usr/local/sbin/vpn-ruexit-fw.sh",
  "/usr/local/sbin/vpn-fast-nat.sh",
  "/usr/local/sbin/vpn-backbone-watch.sh",
  "/usr/local/sbin/vpn-backbone-tier2-cert.sh",
  "/usr/local/sbin/vpn-sub-sync.sh",
] as const;

export const ALL_MANAGED_PATHS = Array.from(
  new Set<string>([...ENTRY_MANAGED_PATHS, ...EXIT_MANAGED_PATHS, "/etc/vpn-manager-mgmt"]),
);

export const MANAGED_NGINX_GLOBS = [
  "/etc/nginx/conf.d/vpn-manager-*.conf",
  "/etc/nginx/conf.d/vpn-subs.conf",
  "/etc/nginx/snippets/vpn-manager-*.conf",
] as const;

const SLUGGED_CDN_SERVICE_RE = /^xray-cdn-[a-zA-Z0-9_-]+$/;

export type TeardownPlan = {
  side?: TeardownSide;
  units: string[];
  dynamicUnitPatterns: string[];
  paths: string[];
  nginxPaths: string[];
  firewallActions: string[];
  protectedUnits: string[];
  notes: string[];
};

export type ClearServerPlan = TeardownPlan & {
  profileId: number;
  label: string;
  host: string;
};

export type TeardownSummary = {
  stoppedUnits: string[];
  removedPaths: string[];
  closedFirewall: string[];
  warnings: string[];
};

export type TeardownHostResult = TeardownSummary & {
  profileId: number;
  label: string;
  host: string;
  side?: TeardownSide;
  ok: boolean;
  error?: string;
};

function sanitizeUnitName(unit: string): string | null {
  const trimmed = unit.trim();
  if (!/^[a-zA-Z0-9_@.-]+\.(service|timer)$/.test(trimmed)) return null;
  if (PROTECTED_UNIT_SET.has(trimmed)) return null;
  return trimmed;
}

function resolvePairCdnUnit(config: RelayPairConfig | null | undefined): string | null {
  const rawName = config?.cdnFallback?.serviceName?.trim();
  if (!rawName || !SLUGGED_CDN_SERVICE_RE.test(rawName)) {
    return null;
  }
  return sanitizeUnitName(`${rawName}.service`);
}

function collectIsolatedAllocatedPorts(
  config: RelayPairConfig | null | undefined,
  side: TeardownSide,
  sshPort: number,
  includeSharedBackbone: boolean,
): Array<{ port: number; proto: "tcp" | "udp" }> {
  const protectedPorts = new Set<number>([22, sshPort]);
  const seen = new Set<string>();
  const ports: Array<{ port: number; proto: "tcp" | "udp" }> = [];
  const bucket =
    side === "entry" ? config?.allocatedPorts?.entry : config?.allocatedPorts?.exit;
  if (!bucket) return ports;
  for (const [purpose, ref] of Object.entries(bucket)) {
    if (!includeSharedBackbone) {
      const spec = getPurposeSpec(purpose);
      if (spec?.category === "backbone") continue;
    }
    if (!ref?.port) continue;
    if (ref.bindScope === "loopback") continue;
    if (protectedPorts.has(ref.port)) continue;
    const proto = ref.protocol === "udp" ? "udp" : "tcp";
    const key = `${ref.port}/${proto}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ports.push({ port: ref.port, proto });
  }
  return ports;
}

function collectChainEntryPorts(
  config: RelayPairConfig | null | undefined,
  sshPort: number,
): Array<{ port: number; proto: "tcp" | "udp" }> {
  const protectedPorts = new Set<number>([22, sshPort]);
  const seen = new Set<string>();
  const ports: Array<{ port: number; proto: "tcp" | "udp" }> = [];
  const add = (port: number | undefined, proto: "tcp" | "udp") => {
    if (!port || !Number.isInteger(port) || port < 1 || port > 65535) return;
    if (protectedPorts.has(port)) return;
    const key = `${port}/${proto}`;
    if (seen.has(key)) return;
    seen.add(key);
    ports.push({ port, proto });
  };

  if (config) {
    add(config.backbone?.ratholeControlPort, "tcp");
    add(config.backbone?.wireguardPort, "udp");
    add(config.reserved?.subscriptionHttpsPort, "tcp");
    for (const svc of config.ratholeServices ?? []) {
      add(svc.entryBindPort, svc.protocol);
    }
  }
  return ports;
}

function isolatedPlanForSide(
  config: RelayPairConfig | null | undefined,
  side: TeardownSide,
  sshPort: number,
  scope: PairTeardownScope,
): TeardownPlan {
  const shareBackbone = config?.shareBackbone ?? true;
  const bbNs = backboneNamespace({
    pairId: scope.pairId,
    entryProfileId: scope.entryProfileId,
    exitProfileId: scope.exitProfileId,
    shareBackbone,
  });
  const paths = resolveIsolatedPaths(scope.pairId, side, bbNs);
  const pairNs = pairNamespace(scope.pairId);

  const cdnUnit = resolvePairCdnUnit(config);
  const skipRuexit = Boolean(config && tieredIsolatedSkipsRuexit(config));
  const pairUnits =
    side === "entry"
      ? [
          paths.systemd.entryRelay,
          paths.systemd.entryFast,
          paths.systemd.entrySubsHttp,
          paths.systemd.entrySubsSync,
          paths.systemd.entrySubsSyncTimer,
          paths.systemd.entryRelayFw,
        ]
      : [
          paths.systemd.exitRelay,
          paths.systemd.exitFast,
          ...(skipRuexit ? [] : [paths.systemd.exitRuexitFw]),
          paths.systemd.sidecarHy2,
          paths.systemd.sidecarHy2b,
          paths.systemd.sidecarTuic,
          paths.systemd.sidecarVision,
          paths.systemd.sidecarSelfsteal,
          paths.systemd.sidecarXrayExit,
          ...(cdnUnit ? [cdnUnit] : []),
        ];

  const backboneUnits =
    side === "entry"
      ? [
          paths.systemd.backbone,
          paths.systemd.backboneUdpBridge,
          paths.systemd.backboneWatchdog,
          paths.systemd.backboneWatch,
          paths.systemd.backboneWatchTimer,
        ]
      : [paths.systemd.backboneUdpExit, paths.systemd.backboneXrayExit];

  const units = scope.includeSharedBackbone ? [...pairUnits, ...backboneUnits] : [...pairUnits];

  const roleEntry = pairRoleNamespace(scope.pairId, "entry");
  const roleExit = pairRoleNamespace(scope.pairId, "exit");
  const pathList =
    side === "entry"
      ? [
          paths.configDir,
          paths.subscriptionsDir,
          `/usr/local/sbin/vpn-relay-fw-${roleEntry}.sh`,
          `/usr/local/sbin/vpn-relay-install-sidecars-${pairNs}.sh`,
          `/usr/local/sbin/vpn-relay-reload-sidecars-${pairNs}.sh`,
          `/usr/local/bin/vpn-nginx-subs-apply-${pairNs}.sh`,
          ...(scope.includeSharedBackbone
            ? [`/usr/local/sbin/vpn-backbone-tier2-cert-${bbNs}.sh`]
            : []),
        ]
      : [
          paths.configDir,
          paths.exitSidecarsDir,
          `/root/vpn-subs/${pairNs}`,
          ...(skipRuexit
            ? []
            : [
                `/usr/local/sbin/vpn-ruexit-fw-${roleExit}.sh`,
                `${paths.configDir}/ruexit-awg.nft`,
              ]),
          `/usr/local/sbin/vpn-relay-install-sidecars-${pairNs}.sh`,
          `/usr/local/sbin/vpn-relay-reload-sidecars-${pairNs}.sh`,
          ...(config && tieredIsolatedSkipsRuexit(config)
            ? [`/usr/local/sbin/vpn-relay-fw-${roleExit}.sh`]
            : []),
          ...(scope.includeSharedBackbone
            ? [`/usr/local/sbin/vpn-backbone-tier2-cert-${bbNs}.sh`]
            : []),
        ];

  if (scope.includeSharedBackbone) {
    pathList.push(paths.backboneConfigDir);
    if (side === "entry") pathList.push(paths.backboneStateDir);
  }
  if (side === "exit" && cdnUnit) {
    const cdn = activeCdnFallback(config ?? {});
    if (cdn && !cdn.skipXrayService && config?.cdnFallback?.serviceName) {
      pathList.push(xrayCdnConfigPath(config.cdnFallback.serviceName));
    }
  }

  const nginxPaths = [paths.nginxSubsSnippet, paths.nginxCdnSnippet];
  if (scope.includeSharedBackbone && side === "exit") {
    nginxPaths.push(
      paths.nginxBackboneTier2Conf,
      `/etc/nginx/conf.d/vpn-manager-acme-${bbNs}.conf`,
    );
    pathList.push(`/etc/letsencrypt/renewal-hooks/deploy/vpn-manager-${bbNs}.sh`);
  }
  if (scope.includeSharedBackbone && side === "entry") {
    nginxPaths.push(`/etc/nginx/conf.d/vpn-manager-acme-${bbNs}.conf`);
    pathList.push(`/etc/letsencrypt/renewal-hooks/deploy/vpn-manager-${bbNs}.sh`);
  }

  const isolatedPorts =
    side === "entry"
      ? collectIsolatedAllocatedPorts(config, "entry", sshPort, scope.includeSharedBackbone)
      : collectIsolatedAllocatedPorts(config, "exit", sshPort, scope.includeSharedBackbone);
  const firewallActions =
    side === "entry"
      ? [
          `Flush isolated iptables chain ${paths.iptablesChain} (pair ${pairNs} only)`,
          `Remove UFW rules tagged ${paths.ufwCommentTag}`,
          ...(scope.includeSharedBackbone ? ["Remove backbone-related entry firewall when last shared peer"] : []),
          ...(isolatedPorts.length > 0
            ? [`Close pair allocated entry ports: ${isolatedPorts.map((p) => `${p.port}/${p.proto}`).join(", ")}`]
            : []),
        ]
      : [
          `Remove nft table ip ruexit_awg_${pairNs} for this pair only`,
          `Remove UFW rules tagged ${paths.ufwCommentTag}`,
          ...(scope.includeSharedBackbone
            ? [
                `Remove UFW rules tagged ${backboneUfwCommentTag(bbNs, "exit")}`,
                `Remove UFW rules tagged ${isolatedAcmeUfwTag(bbNs)}`,
              ]
            : []),
          ...(isolatedPorts.length > 0
            ? [`Close allocated exit ports: ${isolatedPorts.map((p) => `${p.port}/${p.proto}`).join(", ")}`]
            : []),
        ];

  return {
    side,
    units,
    dynamicUnitPatterns: [],
    paths: pathList,
    nginxPaths,
    firewallActions,
    protectedUnits: [...PROTECTED_UNITS],
    notes: [
      scope.includeSharedBackbone
        ? `Removes pair ${pairNs} and shared backbone ${bbNs} resources on ${side}.`
        : `Removes only pair ${pairNs} resources; shared backbone ${bbNs} preserved for other pairs.`,
      "Never touches nginx.service, vpn-manager.service, SSH, or another pair's p* units.",
    ],
  };
}

function legacyPlanForSide(
  config: RelayPairConfig | null | undefined,
  side: TeardownSide,
  sshPort: number,
): TeardownPlan {
  if (side === "entry") {
    const ports = collectChainEntryPorts(config, sshPort);
    const firewallActions = [
      "Remove vpn-relay-fw.sh iptables rules for backbone ports (never touching SSH)",
      "Remove vpn-manager-commented UFW rules (never touching SSH)",
      ...(ports.length > 0
        ? [`Close pair entry ports if present in iptables/UFW: ${ports.map((p) => `${p.port}/${p.proto}`).join(", ")}`]
        : []),
    ];
    return {
      side: "entry",
      units: [...ENTRY_MANAGED_UNITS],
      dynamicUnitPatterns: [],
      paths: [...ENTRY_MANAGED_PATHS],
      nginxPaths: [...MANAGED_NGINX_GLOBS],
      firewallActions,
      protectedUnits: [...PROTECTED_UNITS],
      notes: [
        "Only vpn-manager Entry relay services, configs, and firewall rules are removed.",
        "System nginx.service, vpn-manager.service, and SSH access are preserved.",
      ],
    };
  }

  const cdnUnit = resolvePairCdnUnit(config);
  const units = [...EXIT_MANAGED_UNITS, ...(cdnUnit ? [cdnUnit] : [])];
  const nginxPaths: string[] = [];
  const cdnNginxName = config?.cdnFallback?.nginxConfName?.trim();
  if (cdnNginxName && /^vpn-manager-[a-zA-Z0-9_.-]+\.conf$/.test(cdnNginxName)) {
    nginxPaths.push(`/etc/nginx/conf.d/${cdnNginxName}`);
  } else {
    nginxPaths.push("/etc/nginx/conf.d/vpn-manager-*.conf", "/etc/nginx/snippets/vpn-manager-*.conf");
  }

  return {
    side: "exit",
    units,
    dynamicUnitPatterns: [],
    paths: [...EXIT_MANAGED_PATHS],
    nginxPaths,
    firewallActions: [
      "Delete nftables tables ip ruexit_awg / inet ruexit_awg / inet vpn_ruexit if present",
      "Remove vpn-fast-nat.sh / vpn-ruexit-fw.sh iptables rules (fast0, 10.67.67.0/24, 10882)",
      "Remove vpn-manager-commented UFW rules (never touching SSH)",
    ],
    protectedUnits: [...PROTECTED_UNITS],
    notes: [
      "Only this chain's Exit services and sidecars are removed.",
      "Unrelated manual xray-cdn.service, cdn-quota-guard.timer, system nginx.service, and SSH are never touched.",
    ],
  };
}

/**
 * Builds the structured teardown plan for one side (Entry or Exit) of a chain / relay pair.
 */
export function buildChainTeardownPlan(
  config: RelayPairConfig | null | undefined,
  side: TeardownSide,
  sshPort = 22,
  scope?: PairTeardownScope,
): TeardownPlan {
  if (scope && config && isIsolatedRelayPair(config)) {
    return isolatedPlanForSide(config, side, sshPort, scope);
  }
  return legacyPlanForSide(config, side, sshPort);
}

/**
 * Builds the structured preview plan for full Clear server on a host.
 */
export function buildClearServerPlan(profile: {
  id: number;
  label: string;
  host: string;
  sshPort?: number;
}): ClearServerPlan {
  return {
    profileId: profile.id,
    label: profile.label,
    host: profile.host,
    units: [...ALL_MANAGED_STATIC_UNITS],
    dynamicUnitPatterns: [
      "xray-cdn-*.service (only units whose Description= contains vpn-manager; bare xray-cdn.service is never touched)",
    ],
    paths: [...ALL_MANAGED_PATHS],
    nginxPaths: [...MANAGED_NGINX_GLOBS],
    firewallActions: [
      "Delete nftables tables ip ruexit_awg, inet ruexit_awg, inet vpn_ruexit if present",
      "Remove vpn-manager iptables rules (fast0, 10.67.67.0/24, 10882, default backbone ports 24680/tcp & 24681/udp)",
      "Remove vpn-manager-commented UFW rules (never touching SSH port)",
    ],
    protectedUnits: [...PROTECTED_UNITS],
    notes: [
      "Removes all vpn-manager-managed relay units, test-* sidecars, configs, scripts, managed nginx snippets, and managed firewall rules.",
      "Never touches vpn-manager.service, system nginx.service, manual xray-cdn.service, cdn-quota-guard.timer, or SSH access.",
    ],
  };
}

function buildStaticUnitsShell(units: string[], opts?: { isolated?: boolean }): string {
  const safeUnits = units.map(sanitizeUnitName).filter((u): u is string => u !== null);
  const quoted = safeUnits.map((u) => `'${u}'`).join(" ");
  const activeCheck = opts?.isolated
    ? ` || systemctl is-active --quiet "$unit" 2>/dev/null`
    : "";
  return `for unit in ${quoted}; do
  unit_file="/etc/systemd/system/$unit"
  if systemctl list-unit-files "$unit" --no-legend 2>/dev/null | grep -q . || [ -e "$unit_file" ]${activeCheck}; then
    systemctl stop "$unit" 2>/dev/null || true
    systemctl disable "$unit" 2>/dev/null || true
    if [ -e "$unit_file" ]; then
      rm -f "$unit_file"
    fi
    echo "STOPPED_UNIT:$unit"
  fi
done`;
}

function buildDynamicCdnUnitsShell(): string {
  return `shopt -s nullglob
for unit_file in /etc/systemd/system/xray-cdn-*.service; do
  unit="$(basename "$unit_file")"
  if [ "$unit" = "xray-cdn.service" ]; then
    continue
  fi
  if grep -qiE '^Description=.*vpn-manager' "$unit_file" 2>/dev/null; then
    systemctl stop "$unit" 2>/dev/null || true
    systemctl disable "$unit" 2>/dev/null || true
    rm -f "$unit_file"
    echo "STOPPED_UNIT:$unit"
  fi
done
shopt -u nullglob`;
}

function buildPathsShell(paths: string[]): string {
  const lines: string[] = ["shopt -s nullglob"];
  for (const p of paths) {
    // Safety guard: never allow removing /opt/vpn-manager itself or root paths
    if (p === "/" || p === "/opt/vpn-manager" || p === "/etc" || p === "/etc/nginx") {
      continue;
    }
    if (p.includes("*")) {
      lines.push(`for target in ${p}; do
  if [ -e "$target" ] || [ -L "$target" ]; then
    rm -rf "$target"
    echo "REMOVED_PATH:$target"
  fi
done`);
    } else {
      lines.push(`if [ -e '${p}' ] || [ -L '${p}' ]; then
  rm -rf '${p}'
  echo "REMOVED_PATH:${p}"
fi`);
    }
  }
  lines.push("shopt -u nullglob");
  return lines.join("\n");
}

function buildNginxCleanupShell(nginxPaths: string[], transactional = false): string {
  const concrete = nginxPaths.filter((p) => p.startsWith("/etc/nginx/") && !p.includes("*"));
  if (transactional && concrete.length > 0) {
    return [
      "teardown_nginx_failed=0",
      ...concrete.map(
        (p) =>
          `( set -euo pipefail
${renderTransactionalNginxSnippetRemoveScript({ snippetPath: p }).replace(/^set -euo pipefail\n/, "")}
) || teardown_nginx_failed=1`,
      ),
      `# nginx failure reported before TEARDOWN_DONE`,
    ].join("\n");
  }

  const lines: string[] = ["nginx_removed=0", "shopt -s nullglob"];
  for (const p of nginxPaths) {
    if (!p.startsWith("/etc/nginx/")) continue;
    if (p.includes("*")) {
      lines.push(`for target in ${p}; do
  if [ -f "$target" ] || [ -L "$target" ]; then
    rm -f "$target"
    echo "REMOVED_PATH:$target"
    nginx_removed=1
  fi
done`);
    } else {
      lines.push(`if [ -f '${p}' ] || [ -L '${p}' ]; then
  rm -f '${p}'
  echo "REMOVED_PATH:${p}"
  nginx_removed=1
fi`);
    }
  }
  lines.push("shopt -u nullglob");
  lines.push(`if [ "$nginx_removed" -eq 1 ] && systemctl is-active --quiet nginx 2>/dev/null; then
  if nginx -t >/dev/null 2>&1; then
    systemctl reload nginx 2>/dev/null || echo "WARNING:nginx reload failed"
  else
    echo "WARNING:nginx config test failed after removing vpn-manager snippets; skipped reload"
  fi
fi`);
  return lines.join("\n");
}

function buildIsolatedFirewallCleanupShell(opts: {
  side: TeardownSide;
  scope: PairTeardownScope;
  config: RelayPairConfig | null | undefined;
  sshPort: number;
  includeSharedBackbone: boolean;
}): string {
  const shareBackbone = opts.config?.shareBackbone ?? true;
  const bbNs = backboneNamespace({
    pairId: opts.scope.pairId,
    entryProfileId: opts.scope.entryProfileId,
    exitProfileId: opts.scope.exitProfileId,
    shareBackbone,
  });
  const paths = resolveIsolatedPaths(opts.scope.pairId, opts.side, bbNs);
  const chain = paths.iptablesChain;
  const lines: string[] = [];
  const pairNs = pairNamespace(opts.scope.pairId);
  const includeBb = opts.includeSharedBackbone;
  const ufwTags = [paths.ufwCommentTag];
  if (includeBb) {
    const bbTag = backboneUfwCommentTag(bbNs, opts.side);
    if (bbTag !== paths.ufwCommentTag) ufwTags.push(bbTag);
    if (opts.side === "exit") ufwTags.push(isolatedAcmeUfwTag(bbNs));
  }

  if (opts.side === "exit") {
    lines.push(`if command -v nft >/dev/null 2>&1; then
  if nft list table ip ruexit_awg_${pairNs} >/dev/null 2>&1; then
    nft delete table ip ruexit_awg_${pairNs} 2>/dev/null && echo "CLOSED_FW:nft delete table ip ruexit_awg_${pairNs}" || echo "WARNING:failed to delete nft table ruexit_awg_${pairNs}"
  fi
fi`);
  }

  const allocPorts =
    opts.side === "entry"
      ? collectIsolatedAllocatedPorts(opts.config, "entry", opts.sshPort, includeBb)
      : collectIsolatedAllocatedPorts(opts.config, "exit", opts.sshPort, includeBb);

  lines.push(
    buildFirewallCleanupShell({
      includeEntryRules: true,
      includeExitRules: false,
      entryPorts: allocPorts,
      sshPort: opts.sshPort,
      iptablesChainsToFlush: [chain],
      skipDefaultBackbonePorts: true,
      skipUfwCleanup: true,
    }),
  );
  for (const tag of ufwTags) {
    lines.push(renderIsolatedUfwDeleteByExactTagShell(tag));
  }
  return lines.join("\n");
}

function buildFirewallCleanupShell(opts: {
  includeEntryRules: boolean;
  includeExitRules: boolean;
  entryPorts: Array<{ port: number; proto: "tcp" | "udp" }>;
  sshPort: number;
  ufwCommentFilter?: string;
  iptablesChainsToFlush?: string[];
  skipDefaultBackbonePorts?: boolean;
  skipUfwCleanup?: boolean;
}): string {
  const protectedPorts = new Set<number>([22, opts.sshPort]);
  const lines: string[] = [];

  if (opts.includeExitRules) {
    lines.push(`if command -v nft >/dev/null 2>&1; then
  for tbl in "ip ruexit_awg" "inet ruexit_awg" "inet vpn_ruexit"; do
    if nft list table $tbl >/dev/null 2>&1; then
      nft delete table $tbl 2>/dev/null && echo "CLOSED_FW:nft delete table $tbl" || echo "WARNING:failed to delete nft table $tbl"
    fi
  done
fi`);

    lines.push(`if command -v iptables >/dev/null 2>&1; then
  while iptables -D FORWARD -i fast0 -j ACCEPT 2>/dev/null; do
    echo "CLOSED_FW:iptables FORWARD fast0"
  done
  while iptables -D FORWARD -o fast0 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT 2>/dev/null; do
    echo "CLOSED_FW:iptables FORWARD fast0 established"
  done
  while iptables -t nat -S POSTROUTING 2>/dev/null | grep -q -- "-s 10.67.67.0/24 .* -j MASQUERADE"; do
    rule="$(iptables -t nat -S POSTROUTING 2>/dev/null | grep -- "-s 10.67.67.0/24 .* -j MASQUERADE" | head -n 1 | sed 's/^-A /-D /')"
    [ -n "$rule" ] || break
    iptables -t nat $rule 2>/dev/null && echo "CLOSED_FW:iptables nat 10.67.67.0/24" || break
  done
  while iptables -S INPUT 2>/dev/null | grep -q -- "--dport 10882 .* -j DROP"; do
    rule="$(iptables -S INPUT 2>/dev/null | grep -- "--dport 10882 .* -j DROP" | head -n 1 | sed 's/^-A /-D /')"
    [ -n "$rule" ] || break
    iptables $rule 2>/dev/null && echo "CLOSED_FW:iptables INPUT 10882/tcp" || break
  done
fi`);
  }

  if (opts.includeEntryRules) {
    const safePorts = opts.entryPorts.filter((p) => !protectedPorts.has(p.port));
    const defaultBackbone: Array<{ port: number; proto: "tcp" | "udp" }> =
      safePorts.length > 0
        ? safePorts
        : opts.skipDefaultBackbonePorts
          ? []
          : [
              { port: 24680, proto: "tcp" },
              { port: 24681, proto: "udp" },
            ].filter((p) => !protectedPorts.has(p.port));

    if (defaultBackbone.length > 0) {
      const portLoop = defaultBackbone.map((p) => `"${p.port}:${p.proto}"`).join(" ");
      lines.push(`if command -v iptables >/dev/null 2>&1; then
  for spec in ${portLoop}; do
    port="\${spec%%:*}"
    proto="\${spec##*:}"
    if [ "$port" = "22" ] || [ "$port" = "${opts.sshPort}" ]; then
      continue
    fi
    while iptables -S INPUT 2>/dev/null | grep -qE -- "-p $proto .*--dport $port "; do
      rule="$(iptables -S INPUT 2>/dev/null | grep -E -- "-p $proto .*--dport $port " | head -n 1 | sed 's/^-A /-D /')"
      [ -n "$rule" ] || break
      iptables $rule 2>/dev/null && echo "CLOSED_FW:iptables INPUT \${port}/\${proto}" || break
    done
  done
fi`);
    }
  }

  if (!opts.skipUfwCleanup) {
    const ufwGrep = opts.ufwCommentFilter?.trim()
      ? `grep -i '${opts.ufwCommentFilter.replace(/'/g, `'\\''`)}'`
      : "grep -i 'vpn-manager'";
    lines.push(`if command -v ufw >/dev/null 2>&1; then
  ufw_nums="$(ufw status numbered 2>/dev/null | ${ufwGrep} | grep -viE '(^|[[:space:]])(22|${opts.sshPort})/tcp|OpenSSH' | sed -n 's/^\[ *\([0-9][0-9]*\)\].*/\\1/p' | sort -rn)"
  for num in $ufw_nums; do
    yes | ufw delete "$num" >/dev/null 2>&1 && echo "CLOSED_FW:ufw rule #$num" || true
  done
fi`);
  }

  if (opts.iptablesChainsToFlush && opts.iptablesChainsToFlush.length > 0) {
    for (const ch of opts.iptablesChainsToFlush) {
      const chainQ = ch.replace(/'/g, `'\\''`);
      lines.push(`if command -v iptables >/dev/null 2>&1; then
  while iptables -S INPUT 2>/dev/null | grep -qE -- "-j ${chainQ}"; do
    rule="$(iptables -S INPUT 2>/dev/null | grep -E -- "-j ${chainQ}" | head -n 1 | sed 's/^-A /-D /')"
    [ -n "$rule" ] || break
    iptables $rule 2>/dev/null && echo "CLOSED_FW:iptables INPUT jump ${chainQ}" || break
  done
  iptables -F '${chainQ}' 2>/dev/null && echo "CLOSED_FW:iptables -F ${chainQ}" || true
  iptables -X '${chainQ}' 2>/dev/null && echo "CLOSED_FW:iptables -X ${chainQ}" || true
fi
if command -v ip6tables >/dev/null 2>&1; then
  while ip6tables -S INPUT 2>/dev/null | grep -qE -- "-j ${chainQ}"; do
    rule="$(ip6tables -S INPUT 2>/dev/null | grep -E -- "-j ${chainQ}" | head -n 1 | sed 's/^-A /-D /')"
    [ -n "$rule" ] || break
    ip6tables $rule 2>/dev/null && echo "CLOSED_FW:ip6tables INPUT jump ${chainQ}" || break
  done
  ip6tables -F '${chainQ}' 2>/dev/null || true
  ip6tables -X '${chainQ}' 2>/dev/null || true
fi`);
    }
  }

  return lines.join("\n");
}

export type ChainTeardownScriptExtras = {
  /** Inserted on exit side before nginx cleanup (e.g. managed CDN nginx rewrite). */
  exitAppendShell?: string;
  /** Nginx conf paths handled by exitAppendShell — omit from generic nginx cleanup. */
  skipNginxPaths?: string[];
};

/**
 * Generates an idempotent bash script to tear down ONLY one chain's Entry or Exit artifacts.
 */
export type ChainTeardownScriptExtras = {
  /** Inserted on exit side before nginx cleanup (e.g. managed CDN nginx rewrite). */
  exitAppendShell?: string;
  /** Nginx conf paths handled by exitAppendShell — omit from generic nginx cleanup. */
  skipNginxPaths?: string[];
};

export function buildChainTeardownScript(
  config: RelayPairConfig | null | undefined,
  side: TeardownSide,
  sshPort = 22,
  scope?: PairTeardownScope,
  extras?: ChainTeardownScriptExtras,
): string {
  const plan = buildChainTeardownPlan(config, side, sshPort, scope);
  const entryPorts = side === "entry" ? collectChainEntryPorts(config, sshPort) : [];
  const isolated = Boolean(scope && config && isIsolatedRelayPair(config));
  const firewall = isolated
    ? buildIsolatedFirewallCleanupShell({
        side,
        scope: scope!,
        config,
        sshPort,
        includeSharedBackbone: scope!.includeSharedBackbone,
      })
    : buildFirewallCleanupShell({
        includeEntryRules: side === "entry",
        includeExitRules: side === "exit",
        entryPorts,
        sshPort,
      });

  const exitCdn =
    side === "exit" && extras?.exitAppendShell?.trim() ? extras.exitAppendShell.trim() : "";
  const skipNginx = new Set(extras?.skipNginxPaths ?? []);
  const nginxPaths =
    skipNginx.size > 0 ? plan.nginxPaths.filter((p) => !skipNginx.has(p)) : plan.nginxPaths;

  const nginxBlock = buildNginxCleanupShell(nginxPaths, isolated);
  const nginxFailedCheck = isolated
    ? `if [ "\${teardown_nginx_failed:-0}" -ne 0 ]; then
  echo "WARNING:nginx snippet removal failed" >&2
  exit 1
fi`
    : "";

  const body = isolated
    ? [
        buildStaticUnitsShell(plan.units, { isolated: true }),
        nginxBlock,
        buildPathsShell(plan.paths),
        exitCdn,
        firewall,
      ]
    : [
        buildStaticUnitsShell(plan.units),
        buildPathsShell(plan.paths),
        exitCdn,
        nginxBlock,
        firewall,
      ];

  const tail = [
    "systemctl daemon-reload 2>/dev/null || true",
    "systemctl reset-failed 2>/dev/null || true",
    ...(nginxFailedCheck ? [nginxFailedCheck] : []),
    "echo 'TEARDOWN_DONE'",
  ];
  return [
    "#!/usr/bin/env bash",
    isolated ? "set -euo pipefail" : "set -u",
    "export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    `# vpn-manager chain teardown (${side})${isolated ? ` pair p${scope!.pairId}` : ""}`,
    ...body,
    ...tail,
  ].join("\n\n");
}

/**
 * Generates an idempotent bash script for Clear server: removes ALL vpn-manager-managed
 * artifacts on the host while never touching vpn-manager.service, nginx.service,
 * manual xray-cdn.service, cdn-quota-guard.timer, or SSH.
 */
export function buildClearServerScript(opts?: { sshPort?: number }): string {
  const sshPort = opts?.sshPort ?? 22;
  const plan = buildClearServerPlan({ id: 0, label: "", host: "", sshPort });

  return [
    "#!/usr/bin/env bash",
    "set -u",
    "export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    "# vpn-manager clear-server teardown",
    buildStaticUnitsShell(plan.units),
    buildDynamicCdnUnitsShell(),
    buildPathsShell(plan.paths),
    buildNginxCleanupShell(plan.nginxPaths),
    buildFirewallCleanupShell({
      includeEntryRules: true,
      includeExitRules: true,
      entryPorts: [],
      sshPort,
    }),
    "systemctl daemon-reload 2>/dev/null || true",
    "systemctl reset-failed 2>/dev/null || true",
    "echo 'TEARDOWN_DONE'",
  ].join("\n\n");
}

/**
 * Parses machine-readable output lines emitted by teardown / Clear server scripts.
 */
export function parseTeardownOutput(stdout: string, stderr: string): TeardownSummary {
  const stoppedUnits: string[] = [];
  const removedPaths: string[] = [];
  const closedFirewall: string[] = [];
  const warnings: string[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("STOPPED_UNIT:")) {
      const val = line.slice("STOPPED_UNIT:".length).trim();
      if (val && !stoppedUnits.includes(val)) stoppedUnits.push(val);
    } else if (line.startsWith("REMOVED_PATH:")) {
      const val = line.slice("REMOVED_PATH:".length).trim();
      if (val && !removedPaths.includes(val)) removedPaths.push(val);
    } else if (line.startsWith("CLOSED_FW:")) {
      const val = line.slice("CLOSED_FW:".length).trim();
      if (val && !closedFirewall.includes(val)) closedFirewall.push(val);
    } else if (line.startsWith("WARNING:")) {
      const val = line.slice("WARNING:".length).trim();
      if (val && !warnings.includes(val)) warnings.push(val);
    }
  }

  const trimmedErr = stderr.trim();
  if (trimmedErr) {
    warnings.push(trimmedErr.slice(0, 500));
  }

  return { stoppedUnits, removedPaths, closedFirewall, warnings };
}

/**
 * Executes a teardown script on a target host over SSH and returns a structured summary.
 */
export async function runHostTeardown(args: {
  profile: { id: number; label: string; host: string; sshPort: number; sshUser: string };
  password: string;
  script: string;
  side?: TeardownSide;
  sshExec: SshExecFn;
  knownHostsFile?: string;
  timeoutMs?: number;
}): Promise<TeardownHostResult> {
  try {
    const res = await args.sshExec({
      host: args.profile.host,
      port: args.profile.sshPort,
      user: args.profile.sshUser,
      password: args.password,
      remoteScript: args.script,
      timeoutMs: args.timeoutMs ?? 60_000,
      ...(args.knownHostsFile ? { knownHostsFile: args.knownHostsFile } : {}),
    });
    const parsed = parseTeardownOutput(res.stdout, res.stderr);
    if (res.code !== 0) {
      return {
        profileId: args.profile.id,
        label: args.profile.label,
        host: args.profile.host,
        ...(args.side ? { side: args.side } : {}),
        ok: false,
        ...parsed,
        error: `Remote teardown exited with code ${res.code}`,
      };
    }
    return {
      profileId: args.profile.id,
      label: args.profile.label,
      host: args.profile.host,
      ...(args.side ? { side: args.side } : {}),
      ok: true,
      ...parsed,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      profileId: args.profile.id,
      label: args.profile.label,
      host: args.profile.host,
      ...(args.side ? { side: args.side } : {}),
      ok: false,
      stoppedUnits: [],
      removedPaths: [],
      closedFirewall: [],
      warnings: [message],
      error: message,
    };
  }
}
