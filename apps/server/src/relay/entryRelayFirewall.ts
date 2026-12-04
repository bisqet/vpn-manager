/**
 * Idempotent iptables/ip6tables rules locking backbone ports to exit addresses only.
 * Matches ru-entry/usr/local/sbin/vpn-relay-fw.sh semantics.
 */
export function renderEntryRelayFirewallScript(opts: {
  exitIpv4: string;
  exitIpv6?: string;
  ratholeControlPort: number;
  wireguardPort: number;
}): string {
  const { exitIpv4, exitIpv6, ratholeControlPort, wireguardPort } = opts;
  const v6Block =
    exitIpv6 != null && exitIpv6.length > 0
      ? `
FRA6=${exitIpv6}
ip6tables -C INPUT -p tcp --dport ${ratholeControlPort} -s $FRA6 -j ACCEPT 2>/dev/null || ip6tables -I INPUT 1 -p tcp --dport ${ratholeControlPort} -s $FRA6 -j ACCEPT
ip6tables -C INPUT -p tcp --dport ${ratholeControlPort} -j DROP 2>/dev/null || ip6tables -I INPUT 2 -p tcp --dport ${ratholeControlPort} -j DROP
ip6tables -C INPUT -p udp --dport ${wireguardPort} -s $FRA6 -j ACCEPT 2>/dev/null || ip6tables -I INPUT 1 -p udp --dport ${wireguardPort} -s $FRA6 -j ACCEPT
ip6tables -C INPUT -p udp --dport ${wireguardPort} -j DROP 2>/dev/null || ip6tables -I INPUT 2 -p udp --dport ${wireguardPort} -j DROP
`
      : "";
  return `#!/bin/sh
set -e
# vpn-manager: idempotent backbone firewall on entry relay
iptables -C INPUT -p tcp --dport ${ratholeControlPort} -s ${exitIpv4} -j ACCEPT 2>/dev/null || iptables -I INPUT 1 -p tcp --dport ${ratholeControlPort} -s ${exitIpv4} -j ACCEPT
iptables -C INPUT -p tcp --dport ${ratholeControlPort} -j DROP 2>/dev/null || iptables -I INPUT 2 -p tcp --dport ${ratholeControlPort} -j DROP
iptables -C INPUT -p udp --dport ${wireguardPort} -s ${exitIpv4} -j ACCEPT 2>/dev/null || iptables -I INPUT 1 -p udp --dport ${wireguardPort} -s ${exitIpv4} -j ACCEPT
iptables -C INPUT -p udp --dport ${wireguardPort} -j DROP 2>/dev/null || iptables -I INPUT 2 -p udp --dport ${wireguardPort} -j DROP
${v6Block}`.trimEnd() + "\n";
}