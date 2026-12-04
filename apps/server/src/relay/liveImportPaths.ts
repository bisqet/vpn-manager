export const ENTRY_IMPORT_PATHS = [
  "/etc/vpn-relay/rathole-server.toml",
  "/etc/vpn-relay/fast.json",
  "/etc/vpn-subs/synckey",
] as const;

export const EXIT_IMPORT_PATHS = [
  "/etc/vpn-relay/rathole-client.toml",
  "/etc/vpn-relay/fast.v6.json",
  "/etc/vpn-relay/fast.v4.json",
  "/etc/vpn-relay/backbone.active",
  "/root/vpn-subs/subs-users.json",
  "/root/vpn-subs/synckey",
] as const;