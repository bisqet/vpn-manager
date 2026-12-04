# Operator guide: RU entry → exit relay pairs

This guide is for running **production-style** RU entry + remote exit topology from VPN Manager: rathole control plane, sing-box WireGuard backbone with IPv6/IPv4 failover, entry subscription HTTPS on a **non-80/443** port, and per-user subscription bundles with RU-direct routing patches.

For API field reference see also [`relay-topology.md`](./relay-topology.md).

## Prerequisites

| Side | Requirements |
|------|----------------|
| **Both** | SSH as root (or sudo-capable user configured on the profile). `rathole` and `sing-box` binaries on `PATH` (install before first apply). |
| **Entry** | Public IPv4 (and IPv6 if used). Ports **24680/tcp** and **24681/udp** must reach the exit addresses only (firewall applied by apply). nginx for `:8443` subscriptions (configs rendered by app). |
| **Exit** | 3x-ui/Xray and sidecars (Hysteria2, TUIC, AWG, etc.) per your existing install flow; relay apply renders units and configs but does not download those binaries. |
| **VPN Manager** | `VPN_SSH_ENABLED=true` (or inject `sshExec` in tests) so apply, import, diff, health, and rollback can reach hosts. |

## UI workflow

Open **Entry → exit relays** in the web app (or use the REST API under `/api/relay-pairs`).

1. Create VPN profiles for entry and exit SSH.
2. Create a relay pair with **entry/exit profile IDs** and **public IPv4** values (add IPv6 and `wanInterface` in config via API if needed).
3. **Import live** (optional, for adoption): pulls rathole/WG/sync secrets and optionally subscribers from fixed paths on the servers. No restart.
4. **Dry-run diff**: compares rendered config files to what is on disk over SSH. Use before apply to confirm drift.
5. **Apply**: SFTP atomic upload + phased systemd/firewall. Records backup stamp in DB and on hosts under `/var/backups/vpn-manager-relay/<stamp>/`.
6. **Health probe**: SSH checks `systemctl` status and exit `backbone.active`; stores snapshot on the pair.
7. **Rollback**: pick a stamp from the backup list; restores `/etc/vpn-relay` and helper scripts from that stamp on entry and/or exit.

### Subscribers

- **Add user** — creates token and default Xray/sing-box routing templates.
- **Copy sub URL** — `https://<entry-ipv4>:<subscriptionHttpsPort>/sub/<token>` (default port 8443).
- **Disable / enable** — marks subscriber disabled in DB (sync to exit bundle tree on next subs publish is operator-dependent).
- **Rotate token** — invalidates old subscription path.

Subscription format negotiation matches production nginx `server.py` (`User-Agent` rules); use `GET .../bundle` for raw testing.

## Adoption checklist (existing hand-built pair)

1. Create pair; run **Import live** with `importSubscribers: true` if `/root/vpn-subs/subs-users.json` exists on exit.
2. **Dry-run diff** — expect drift on paths you have not yet rendered from the app.
3. Apply **exit** during low traffic if diff is large; confirm `vpn-backbone-watch` and current `backbone.active`.
4. Apply **entry**; confirm firewall allows 24680/24681 only from exit IPs.
5. Align Xray RU-exit template with `ssRuexitPassword` from imported/generated secrets.
6. Point users at new subscription URLs only after `vpn-subs-sync` timer has populated `/var/lib/vpn-subs/current/`.

## CI and lab validation

```bash
bun test apps/server
bash scripts/relay-e2e/run.sh
```

Docker-based failover simulation runs on GitHub Actions (`ubuntu-latest`); local runs execute relay unit tests and fixture render without Docker when the daemon is unavailable.

## Rollback semantics

Backups are taken at the start of each **apply** on each host. Rollback restores the backed-up tree and restarts `vpn-relay`, `vpn-fast`, and watcher/NAT helpers. It does **not** remove binaries or nginx/3x-ui installed outside relay paths.

## Known limits

- Panel apply adds the reference **subset** of TCP inbounds (`relay-vision`, `relay-xreality`, `relay-yahoo`, `relay-selfsteal`) and patches the Xray template for RU-exit; additional reference inbounds may require a follow-up catalog extension.
- Exit subscription build uses auto-failover templates in TypeScript (replaces `build.py`); regenerate exit bundle trees with `/usr/local/bin/vpn-subs-build-exit` after subscriber changes until fully wired to apply hooks.
- AmneziaWG pulls `ghcr.io/amnezia-vpn/amnezia-wg:latest` when Docker is present on exit; pin digest in production if your policy requires it.
- Panel TLS for 3x-ui remains operator-supplied (FQDN or public IP with port).
- Deferred: live traffic proof in Docker beyond unit/harness tests; import with zero-drift first apply requires matching rendered files to live state.