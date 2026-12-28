/**
 * Idempotent iptables/ip6tables rules locking backbone ports to exit addresses only.
 * Matches ru-entry/usr/local/sbin/vpn-relay-fw.sh semantics.
 */

function shellShQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function ipv4TcpPortRules(
  table: "iptables" | "ip6tables",
  chain: string,
  port: number,
  exitAddr: string,
  comment?: string,
): string {
  const commentOpt = comment ? ` -m comment --comment ${shellShQuote(comment)}` : "";
  const acceptMatch = `${table} -C ${chain} -p tcp --dport ${port} -s ${exitAddr}${commentOpt} -j ACCEPT`;
  const acceptAdd = `${table} -A ${chain} -p tcp --dport ${port} -s ${exitAddr}${commentOpt} -j ACCEPT`;
  const dropMatch = `${table} -C ${chain} -p tcp --dport ${port}${commentOpt} -j DROP`;
  const dropAdd = `${table} -A ${chain} -p tcp --dport ${port}${commentOpt} -j DROP`;
  return `${acceptMatch} 2>/dev/null || ${acceptAdd}
${dropMatch} 2>/dev/null || ${dropAdd}
`;
}

export function ipv4UdpPortRules(
  table: "iptables" | "ip6tables",
  chain: string,
  port: number,
  exitAddr: string,
  comment?: string,
): string {
  const commentOpt = comment ? ` -m comment --comment ${shellShQuote(comment)}` : "";
  const acceptMatch = `${table} -C ${chain} -p udp --dport ${port} -s ${exitAddr}${commentOpt} -j ACCEPT`;
  const acceptAdd = `${table} -A ${chain} -p udp --dport ${port} -s ${exitAddr}${commentOpt} -j ACCEPT`;
  const dropMatch = `${table} -C ${chain} -p udp --dport ${port}${commentOpt} -j DROP`;
  const dropAdd = `${table} -A ${chain} -p udp --dport ${port}${commentOpt} -j DROP`;
  return `${acceptMatch} 2>/dev/null || ${acceptAdd}
${dropMatch} 2>/dev/null || ${dropAdd}
`;
}

export function ipv6TcpPortRules(
  table: "ip6tables",
  chain: string,
  port: number,
  exitAddrVar: string,
  comment?: string,
): string {
  const commentOpt = comment ? ` -m comment --comment ${shellShQuote(comment)}` : "";
  const acceptMatch = `${table} -C ${chain} -p tcp --dport ${port} -s ${exitAddrVar}${commentOpt} -j ACCEPT`;
  const acceptAdd = `${table} -A ${chain} -p tcp --dport ${port} -s ${exitAddrVar}${commentOpt} -j ACCEPT`;
  const dropMatch = `${table} -C ${chain} -p tcp --dport ${port}${commentOpt} -j DROP`;
  const dropAdd = `${table} -A ${chain} -p tcp --dport ${port}${commentOpt} -j DROP`;
  return `${acceptMatch} 2>/dev/null || ${acceptAdd}
${dropMatch} 2>/dev/null || ${dropAdd}
`;
}

export function ipv6UdpPortRules(
  table: "ip6tables",
  chain: string,
  port: number,
  exitAddrVar: string,
  comment?: string,
): string {
  const commentOpt = comment ? ` -m comment --comment ${shellShQuote(comment)}` : "";
  const acceptMatch = `${table} -C ${chain} -p udp --dport ${port} -s ${exitAddrVar}${commentOpt} -j ACCEPT`;
  const acceptAdd = `${table} -A ${chain} -p udp --dport ${port} -s ${exitAddrVar}${commentOpt} -j ACCEPT`;
  const dropMatch = `${table} -C ${chain} -p udp --dport ${port}${commentOpt} -j DROP`;
  const dropAdd = `${table} -A ${chain} -p udp --dport ${port}${commentOpt} -j DROP`;
  return `${acceptMatch} 2>/dev/null || ${acceptAdd}
${dropMatch} 2>/dev/null || ${dropAdd}
`;
}

export function renderEntryRelayFirewallScript(opts: {
  exitIpv4: string;
  exitIpv6?: string;
  ratholeControlPort: number;
  /** Legacy fast-path WireGuard UDP; omitted when Hysteria2 Fast is retired. */
  wireguardPort?: number;
  /** Per-pair custom chain (e.g. VPNMGR_P1_IN); omit for legacy INPUT rules. */
  iptablesChain?: string;
  /** UFW / comment tag (e.g. vpn-manager-p1-entry). */
  ufwCommentTag?: string;
}): string {
  const { exitIpv4, exitIpv6, ratholeControlPort, wireguardPort, iptablesChain, ufwCommentTag } = opts;
  const comment = ufwCommentTag?.trim() || undefined;

  if (!iptablesChain?.trim()) {
    const wgBlock =
      wireguardPort != null
        ? `
iptables -C INPUT -p udp --dport ${wireguardPort} -s ${exitIpv4} -j ACCEPT 2>/dev/null || iptables -I INPUT 1 -p udp --dport ${wireguardPort} -s ${exitIpv4} -j ACCEPT
iptables -C INPUT -p udp --dport ${wireguardPort} -j DROP 2>/dev/null || iptables -I INPUT 2 -p udp --dport ${wireguardPort} -j DROP
`
        : "";
    const v6Block =
      exitIpv6 != null && exitIpv6.length > 0
        ? `
FRA6=${exitIpv6}
ip6tables -C INPUT -p tcp --dport ${ratholeControlPort} -s $FRA6 -j ACCEPT 2>/dev/null || ip6tables -I INPUT 1 -p tcp --dport ${ratholeControlPort} -s $FRA6 -j ACCEPT
ip6tables -C INPUT -p tcp --dport ${ratholeControlPort} -j DROP 2>/dev/null || ip6tables -I INPUT 2 -p tcp --dport ${ratholeControlPort} -j DROP
${
  wireguardPort != null
    ? `ip6tables -C INPUT -p udp --dport ${wireguardPort} -s $FRA6 -j ACCEPT 2>/dev/null || ip6tables -I INPUT 1 -p udp --dport ${wireguardPort} -s $FRA6 -j ACCEPT
ip6tables -C INPUT -p udp --dport ${wireguardPort} -j DROP 2>/dev/null || ip6tables -I INPUT 2 -p udp --dport ${wireguardPort} -j DROP
`
    : ""
}
`
        : "";
    return `#!/bin/sh
set -e
# vpn-manager: idempotent backbone firewall on entry relay
iptables -C INPUT -p tcp --dport ${ratholeControlPort} -s ${exitIpv4} -j ACCEPT 2>/dev/null || iptables -I INPUT 1 -p tcp --dport ${ratholeControlPort} -s ${exitIpv4} -j ACCEPT
iptables -C INPUT -p tcp --dport ${ratholeControlPort} -j DROP 2>/dev/null || iptables -I INPUT 2 -p tcp --dport ${ratholeControlPort} -j DROP
${wgBlock}${v6Block}`.trimEnd() + "\n";
  }

  const chainQ = shellShQuote(iptablesChain);
  let body = `#!/bin/sh
set -e
# vpn-manager: idempotent backbone firewall on entry relay (isolated chain)
CHAIN=${chainQ}
iptables -N "$CHAIN" 2>/dev/null || true
${ipv4TcpPortRules("iptables", '"$CHAIN"', ratholeControlPort, exitIpv4, comment)}`;
  if (wireguardPort != null) {
    body += ipv4UdpPortRules("iptables", '"$CHAIN"', wireguardPort, exitIpv4, comment);
  }
  body += `iptables -C INPUT -p tcp --dport ${ratholeControlPort} -j "$CHAIN" 2>/dev/null || \\
  iptables -I INPUT 1 -p tcp --dport ${ratholeControlPort} -j "$CHAIN"
`;
  if (wireguardPort != null) {
    body += `iptables -C INPUT -p udp --dport ${wireguardPort} -j "$CHAIN" 2>/dev/null || \\
  iptables -I INPUT 1 -p udp --dport ${wireguardPort} -j "$CHAIN"
`;
  }

  if (exitIpv6 != null && exitIpv6.length > 0) {
    body += `FRA6=${shellShQuote(exitIpv6)}
ip6tables -N "$CHAIN" 2>/dev/null || true
${ipv6TcpPortRules("ip6tables", '"$CHAIN"', ratholeControlPort, "$FRA6", comment)}`;
    if (wireguardPort != null) {
      body += ipv6UdpPortRules("ip6tables", '"$CHAIN"', wireguardPort, "$FRA6", comment);
    }
    body += `ip6tables -C INPUT -p tcp --dport ${ratholeControlPort} -j "$CHAIN" 2>/dev/null || \\
  ip6tables -I INPUT 1 -p tcp --dport ${ratholeControlPort} -j "$CHAIN"
`;
    if (wireguardPort != null) {
      body += `ip6tables -C INPUT -p udp --dport ${wireguardPort} -j "$CHAIN" 2>/dev/null || \\
  ip6tables -I INPUT 1 -p udp --dport ${wireguardPort} -j "$CHAIN"
`;
    }
  }

  return body.trimEnd() + "\n";
}