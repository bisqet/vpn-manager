/** TCP keepalive / timeout sockopt for multiplexed backbone outbounds (RFC 5737-safe in tests only). */
export function backboneTcpSockopt(): Record<string, unknown> {
  return {
    tcpKeepAliveIdle: 25,
    tcpKeepAliveInterval: 10,
    tcpUserTimeout: 5000,
    tcpNoDelay: true,
  };
}

export function withTcpSockopt(streamSettings: Record<string, unknown>): Record<string, unknown> {
  const sockopt = { ...((streamSettings.sockopt as Record<string, unknown>) ?? {}), ...backboneTcpSockopt() };
  return { ...streamSettings, sockopt };
}