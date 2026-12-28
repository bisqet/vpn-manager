import { activeCdnFallback } from "./cdnFallback/schema";
import { backboneLayout } from "./relayBackboneLayout";
import type { RelayRenderContext } from "./relayRenderContext";
import type { RelayPairConfig } from "./types";
import { getPurposeSpec } from "./portAllocator";
import {
  ipv4TcpPortRules,
  ipv6TcpPortRules,
} from "./entryRelayFirewall";

function shellShQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
import type { BackboneTierId } from "./xrayTieredBackbone/tiers";
import { backboneTlsLadderOpts } from "./xrayTieredBackbone/isolatedBackboneTls";
import { buildBackboneLadderForMode } from "./xrayTieredBackbone/ladder";
import type { EffectiveBackboneNetworkMode } from "../vpn/networkEnvironment";

const TIER_PUBLIC_BB_PURPOSE: Record<BackboneTierId, { purpose: string; side: "entry" | "exit" }> = {
  "tier1-reality": { purpose: "bb_tier1_reality", side: "exit" },
  "tier2-xhttp-tls": { purpose: "bb_tier2_xhttp_tls", side: "exit" },
  "tier3-hy2": { purpose: "bb_tier3_hy2", side: "exit" },
  "tier4-tuic": { purpose: "bb_tier4_tuic", side: "exit" },
  "tier5-reverse": { purpose: "bb_tier5_reverse", side: "entry" },
  "tier6-cdn": { purpose: "bb_tier6_cdn", side: "exit" },
  "free1-ss2022": { purpose: "bb_free1_ss2022", side: "exit" },
  "free2-vless-tls": { purpose: "bb_free2_vless_tls", side: "exit" },
  "free3-hy2": { purpose: "bb_tier3_hy2", side: "exit" },
  "free4-tuic": { purpose: "bb_tier4_tuic", side: "exit" },
  "free5-vless-grpc": { purpose: "bb_free5_vless_grpc", side: "exit" },
};

/** UFW comment for isolated backbone TLS ACME (HTTP-01) on the exit. */
export function isolatedAcmeUfwTag(bbNs: string): string {
  return `vpn-manager-acme-${bbNs}`;
}

export function backboneUfwCommentTag(bbNs: string, side: "entry" | "exit"): string {
  return `vpn-manager-${bbNs}-${side}`;
}

function resolveFirewallLadderMode(config: RelayPairConfig): EffectiveBackboneNetworkMode {
  const m = config.backboneNetworkMode;
  if (m === "free" || m === "censored" || m === "auto") return m;
  return "censored";
}

export function ladderHasTier(ladder: BackboneTierId[], tier: BackboneTierId): boolean {
  return ladder.includes(tier);
}

function portRefForPurpose(
  ctx: RelayRenderContext,
  purpose: string,
  side: "entry" | "exit",
): { port: number; proto: "tcp" | "udp" } | undefined {
  const bucket = side === "entry" ? ctx.allocatedPorts.entry : ctx.allocatedPorts.exit;
  const ref = bucket[purpose];
  if (!ref?.port) return undefined;
  const spec = getPurposeSpec(purpose);
  if (spec?.bindScope === "loopback" || ref.bindScope === "loopback") return undefined;
  const proto = ref.protocol === "udp" || spec?.protocol === "udp" ? "udp" : "tcp";
  return { port: ref.port, proto };
}

export function collectEntryPublicClientPorts(ctx: RelayRenderContext): Array<{ port: number; proto: "tcp" | "udp" }> {
  const out: Array<{ port: number; proto: "tcp" | "udp" }> = [];
  const seen = new Set<string>();
  for (const [purpose, ref] of Object.entries(ctx.allocatedPorts.entry)) {
    const spec = getPurposeSpec(purpose);
    if (spec?.category !== "client") continue;
    if (spec.bindScope === "loopback" || ref.bindScope === "loopback") continue;
    if (!ref.port) continue;
    const proto = ref.protocol === "udp" ? "udp" : "tcp";
    const key = `${ref.port}/${proto}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ port: ref.port, proto });
  }
  return out;
}

export function collectExitPublicBackbonePorts(
  ctx: RelayRenderContext,
  config: RelayPairConfig,
  effectiveBackboneMode?: EffectiveBackboneNetworkMode,
): Array<{ port: number; proto: "tcp" | "udp" }> {
  const mode = effectiveBackboneMode ?? resolveFirewallLadderMode(config);
  const ladderOpts = backboneTlsLadderOpts(config);
  const ladder = buildBackboneLadderForMode(config, mode, {
    ...ladderOpts,
    cdnEnabled: Boolean(activeCdnFallback(config)),
  });
  const out: Array<{ port: number; proto: "tcp" | "udp" }> = [];
  const seen = new Set<string>();
  for (const tier of ladder) {
    const mapped = TIER_PUBLIC_BB_PURPOSE[tier];
    if (mapped.side !== "exit") continue;
    const p = portRefForPurpose(ctx, mapped.purpose, "exit");
    if (!p) continue;
    const key = `${p.port}/${p.proto}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
    if (tier === "free1-ss2022") {
      const udpKey = `${p.port}/udp`;
      if (!seen.has(udpKey)) {
        seen.add(udpKey);
        out.push({ port: p.port, proto: "udp" });
      }
    }
  }
  return out;
}

/** Remove INPUT jumps and flush the pair chain before re-applying rules. */
export function renderFlushIsolatedChainShell(chain: string): string {
  const chainQ = chain.replace(/'/g, `'\\''`);
  return `CHAIN=${shellShQuote(chain)}
if command -v iptables >/dev/null 2>&1; then
  while iptables -S INPUT 2>/dev/null | grep -qE -- "-j ${chainQ}"; do
    rule="$(iptables -S INPUT 2>/dev/null | grep -E -- "-j ${chainQ}" | head -n 1 | sed 's/^-A /-D /')"
    [ -n "$rule" ] || break
    iptables $rule 2>/dev/null || break
  done
  iptables -F "$CHAIN" 2>/dev/null || true
fi
if command -v ip6tables >/dev/null 2>&1; then
  while ip6tables -S INPUT 2>/dev/null | grep -qE -- "-j ${chainQ}"; do
    rule="$(ip6tables -S INPUT 2>/dev/null | grep -E -- "-j ${chainQ}" | head -n 1 | sed 's/^-A /-D /')"
    [ -n "$rule" ] || break
    ip6tables $rule 2>/dev/null || break
  done
  ip6tables -F "$CHAIN" 2>/dev/null || true
fi`;
}

/** Shell function: exit 0 when plain `ufw status` shows an untagged ALLOW/LIMIT from Anywhere for port/proto (ipv4). */
export function renderShellUfwUntaggedAllowPresentFunction(): string {
  return `ufw_untagged_allow_present() {
  local port="$1" proto="$2"
  ufw status 2>/dev/null | awk -v port="$port" -v proto="$proto" '
    function trim_comment(line) {
      sub(/[[:space:]]+#.*$/, "", line)
      return line
    }
    BEGIN { found = 0 }
    {
      line = trim_comment($0)
      if (line ~ /\\(v6\\)/) next
      n = split(line, f, /[[:space:]]+/)
      if (n < 3) next
      spec = f[1]
      if (spec != port "/" proto) next
      act = f[2]
      if (act != "ALLOW" && act != "LIMIT") next
      if (f[3] == "OUT" || f[3] == "FWD") next
      if (f[3] == "IN") fromi = 4
      else fromi = 3
      if (fromi > n || f[fromi] != "Anywhere") next
      found = 1
      exit 0
    }
    END { exit !found }
  '
}`;
}

/** Sync UFW allow rules with an exact comment tag; untagged allows on the same port are left alone. */
export function renderUfwSyncTaggedAllowsShell(
  tag: string,
  rules: Array<{ port: number; proto: "tcp" | "udp" }>,
): string {
  const tagQ = tag.replace(/'/g, `'\\''`);
  const desiredList = rules.map((r) => `${r.proto}/${r.port}`).join(" ");
  return `if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qi '^Status: active'; then
${renderShellUfwUntaggedAllowPresentFunction()}
  UFW_TAG='${tagQ}'
  DESIRED="${desiredList}"
  while :; do
    stale_num="$(ufw status numbered 2>/dev/null | awk -v tag="$UFW_TAG" -v desired=" $DESIRED " '
      /\\[/ && $0 ~ ("# " tag "$") {
        n = $0
        sub(/^[^[]*\\[ */, "", n)
        sub(/\\].*/, "", n)
        if (match($0, /[0-9]+\\/(tcp|udp)/)) {
          spec = substr($0, RSTART, RLENGTH)
          split(spec, a, "/")
          spec = a[2] "/" a[1]
          if (index(desired, " " spec " ") == 0) {
            print n
            exit
          }
        }
      }
    ')"
    [ -n "$stale_num" ] || break
    removed_spec="$(ufw status numbered 2>/dev/null | awk -v num="$stale_num" -v tag="$UFW_TAG" '
      $0 ~ ("^[[ ]*" num "]") && $0 ~ ("# " tag "$") {
        if (match($0, /[0-9]+\\/(tcp|udp)/)) {
          spec = substr($0, RSTART, RLENGTH)
          split(spec, a, "/")
          print a[2] "/" a[1]
          exit
        }
      }
    ')"
    if ufw --force delete "$stale_num" >/dev/null 2>&1; then
      echo "UFW_SYNC:removed \${removed_spec:-unknown} tag=$UFW_TAG"
    else
      break
    fi
  done
  for spec in $DESIRED; do
    [ -n "$spec" ] || continue
    proto="\${spec%%/*}"
    port="\${spec##*/}"
    if ufw_untagged_allow_present "$port" "$proto"; then
      continue
    fi
    if ufw status numbered 2>/dev/null | grep -qE "[[:space:]]\${port}/\${proto}[[:space:]].*# $UFW_TAG\$"; then
      continue
    fi
    ufw allow "\${port}/\${proto}" comment "$UFW_TAG" >/dev/null 2>&1 && echo "UFW_SYNC:allow $spec tag=$UFW_TAG" || true
  done
fi`;
}

export function renderIsolatedEntryFirewallScript(opts: {
  config: RelayPairConfig;
  ctx: RelayRenderContext;
  effectiveBackboneMode?: EffectiveBackboneNetworkMode;
}): string {
  const { config, ctx } = opts;
  const layout = backboneLayout(ctx);
  const mode = opts.effectiveBackboneMode ?? resolveFirewallLadderMode(config);
  const ladder = buildBackboneLadderForMode(config, mode, {
    ...backboneTlsLadderOpts(config),
    cdnEnabled: Boolean(activeCdnFallback(config)),
  });
  const tier5Port = layout.tier5ReversePort;
  const tier5Enabled = ladderHasTier(ladder, "tier5-reverse");
  const chain = ctx.entry.iptablesChain;
  const pairTag = ctx.entry.ufwCommentTag;
  const bbTag = backboneUfwCommentTag(ctx.bbNs, "entry");
  const exitIpv4 = config.exitAddresses.ipv4;
  const exitIpv6 = config.exitAddresses.ipv6;
  const clientPorts = collectEntryPublicClientPorts(ctx);
  const tier5Rules = tier5Enabled ? [{ port: tier5Port, proto: "tcp" as const }] : [];

  let body = `#!/usr/bin/env bash
set -e
# vpn-manager: isolated entry firewall (${ctx.pairNs})
${renderFlushIsolatedChainShell(chain)}
`;

  if (tier5Enabled) {
    body += `CHAIN=${shellShQuote(chain)}
iptables -N "$CHAIN" 2>/dev/null || true
${ipv4TcpPortRules("iptables", '"$CHAIN"', tier5Port, exitIpv4, pairTag)}
iptables -C INPUT -p tcp --dport ${tier5Port} -j "$CHAIN" 2>/dev/null || \\
  iptables -I INPUT 1 -p tcp --dport ${tier5Port} -j "$CHAIN"
`;
    if (exitIpv6 != null && exitIpv6.length > 0) {
      body += `FRA6=${shellShQuote(exitIpv6)}
ip6tables -N "$CHAIN" 2>/dev/null || true
${ipv6TcpPortRules("ip6tables", '"$CHAIN"', tier5Port, "$FRA6", pairTag)}
ip6tables -C INPUT -p tcp --dport ${tier5Port} -j "$CHAIN" 2>/dev/null || \\
  ip6tables -I INPUT 1 -p tcp --dport ${tier5Port} -j "$CHAIN"
`;
    }
  }

  body += renderUfwSyncTaggedAllowsShell(pairTag, clientPorts);
  body += `\n${renderUfwSyncTaggedAllowsShell(bbTag, tier5Rules)}`;
  return `${body.trimEnd()}\n`;
}

export function renderIsolatedExitFirewallScript(opts: {
  config: RelayPairConfig;
  ctx: RelayRenderContext;
  effectiveBackboneMode?: EffectiveBackboneNetworkMode;
}): string {
  const { config, ctx } = opts;
  const bbTag = backboneUfwCommentTag(ctx.bbNs, "exit");
  const backbonePorts = collectExitPublicBackbonePorts(ctx, config, opts.effectiveBackboneMode);
  return `#!/usr/bin/env bash
set -e
# vpn-manager: isolated exit backbone UFW (${ctx.bbNs})
${renderUfwSyncTaggedAllowsShell(bbTag, backbonePorts)}
`;
}

/** Tear down chain + tagged UFW rules (first-apply rollback). */
export function renderIsolatedFwRollbackCleanupShell(opts: {
  chain: string;
  ufwTags: string[];
}): string {
  const chainQ = opts.chain.replace(/'/g, `'\\''`);
  const tagDeletes = opts.ufwTags.map((tag) => renderIsolatedUfwDeleteByExactTagShell(tag)).join("\n");
  return `${renderFlushIsolatedChainShell(opts.chain)}
if command -v iptables >/dev/null 2>&1; then
  iptables -X '${chainQ}' 2>/dev/null || true
fi
if command -v ip6tables >/dev/null 2>&1; then
  ip6tables -X '${chainQ}' 2>/dev/null || true
fi
${tagDeletes}`;
}

export function renderIsolatedUfwDeleteByExactTagShell(tag: string): string {
  const tagQ = tag.replace(/'/g, `'\\''`);
  return `if command -v ufw >/dev/null 2>&1; then
  while :; do
    num="$(ufw status numbered 2>/dev/null | awk -v tag='${tagQ}' '
      /\\[/ {
        n = $0
        sub(/^[^[]*\\[ */, "", n)
        sub(/\\].*/, "", n)
        if ($0 ~ ("# " tag "$")) { print n; exit }
      }
    ')"
    [ -n "$num" ] || break
    ufw --force delete "$num" >/dev/null 2>&1 && echo "CLOSED_FW:ufw tag ${tagQ} #$num" || break
  done
fi`;
}