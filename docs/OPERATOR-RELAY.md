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
- **Disable / enable** — updates DB and, when the pair is **applied** and SSH is configured, pushes hy2/TUIC user lists, subs tree, and 3x-ui clients without a full apply.
- **Rotate token** — new UUID; subscription artifacts are regenerated and synced to exit when applied.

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

Docker-based **strict e2e** runs on GitHub Actions (`ubuntu-latest`):

1. API harness creates a pair, subscriber, **apply + sync**, and pulls subscriptions from entry **nginx :8443** (UA → Xray/sing-box/Clash/b64) with parse checks.
2. Real **hysteria**, **sing-box TUIC**, and **xray** clients use fetched configs through the entry rathole map; **foreign** and **RU-classified** HTTP stubs assert exit vs entry paths. Failed handshakes fail CI (no UDP/TCP “soft pass”).
3. **Disable subscriber** must reject prior hy2 credentials; failover scenarios still run in `docker/e2e-test.sh`.

**AmneziaWG** peer connectivity is not asserted inside the relay Docker image (sidecar install expects host Docker + kernel module). Server/client conf files are still generated on apply/sync; use a host with AWG for manual peer checks.

Local runs without Docker execute relay unit tests and fixture render only (`SKIP_DOCKER_E2E=1`).

## Rollback semantics

Backups are taken at the start of each **apply** on each host. Rollback restores the backed-up tree and restarts `vpn-relay`, `vpn-fast`, and watcher/NAT helpers. It does **not** remove binaries or nginx/3x-ui installed outside relay paths.

## Panel and sidecars (live parity)

Apply and subscriber sync reconcile the full exit catalog:

| Inbound tag | Role |
|-------------|------|
| `relay-vision` | VLESS + REALITY + vision (default entry path) |
| `relay-xreality` | Alternate REALITY SNI/profile |
| `relay-yahoo` | Decoy REALITY front |
| `relay-selfsteal` | Self-steal REALITY |
| `relay-xhttp` | VLESS XHTTP |
| `relay-h3` | VLESS HTTP/3 |

Stream settings (REALITY keys, shortIds, SNI, security) are compared idempotently; existing panel clients are merged by `vpnmgr-sub-*` email. hy2 (ports **443** and **16443**) and **TUIC** use per-subscriber `token:token` (hy2) or uuid/password (TUIC) in rendered configs; `/usr/local/sbin/vpn-relay-reload-sidecars.sh` restarts units after changes.

### TUIC TLS on exit

Install script creates a **self-signed** cert under `/opt/vpn-manager/test-tuic/` (`openssl req`, CN = exit `tlsName`). For ACME, replace `tuic.crt` / `tuic.key` with your certificate (same paths referenced in `secrets.tuicTlsCertPath` / `tuicTlsKeyPath` after apply) and restart `test-tuic.service`. No certificate private keys are stored in the VPN Manager database.

### AmneziaWG

Image **`amneziavpn/amnezia-wg`** is pinned by digest in apply install scripts. Server keys live in encrypted pair secrets; each subscriber gets a generated `amneziawg.conf` (API **GET** `.../subscribers/:id/amneziawg`).

## Known limits

- Docker e2e proves hy2 auth through the entry rathole and VLESS port reachability; full REALITY handshake is not exercised in CI.
- Panel TLS for 3x-ui remains operator-supplied (FQDN or public IP with port).