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

/** TCP keepalive for tier5 reverse portal / tunnel legs (reap half-open sockets quickly). */
export function tier5ReverseTcpSockopt(): Record<string, unknown> {
  return {
    tcpKeepAliveIdle: 10,
    tcpKeepAliveInterval: 3,
    tcpUserTimeout: 10000,
    tcpNoDelay: true,
  };
}

export function withTier5ReverseTcpSockopt(streamSettings: Record<string, unknown>): Record<string, unknown> {
  const sockopt = {
    ...((streamSettings.sockopt as Record<string, unknown>) ?? {}),
    ...tier5ReverseTcpSockopt(),
  };
  return { ...streamSettings, sockopt };
}