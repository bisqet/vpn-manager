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

Goal: **import captures live state** so the first **dry-run diff is empty** (no unintended secret rotation, no spurious “added” files) and **apply** is safe.

1. Create VPN profiles and a relay pair (entry/exit addresses from live `ip -4` / `ip -6`).
2. **`POST /api/relay-pairs/:id/import`** with `{ "importSubscribers": true }` when exit has `/root/vpn-subs/subs-users.json` (supports **top-level array** or `{ "users": [...] }`). Import over SSH also pulls:
   - Rathole Noise token/keys, WireGuard keys **and PSK**, SS ruexit password, subscription sync key
   - Entry `fast.json` hy2-fast inbound (per-user passwords), RU geo rule lists, route `final`, `default_domain_resolver`
   - Exit hy2 salamander obfs passwords, TUIC TLS paths, AWG nft prefix set and iface name
   - Existing nginx subs vhost path (`vpn-subs.conf` vs `vpn-manager-subs.conf`), docker sidecars on standard ports (marked **adopted** — conflicting systemd units are not rendered)
   - 3x-ui inbound rows via on-host `sqlite3` (port/tag → catalog adoption mapping)
   - Rathole **service block order** from live server toml
3. **`GET /api/relay-pairs/:id/diff`** compares **every rendered path** to on-disk content (unified, redacted preview per changed file).
4. When diff is clean, apply **exit** then **entry** during a maintenance window if you still need to hand ownership to VPN Manager units.
5. Confirm health: exit probes use the same **TCP control-port probes** as `vpn-backbone-watch` for `V4_OK` / `V6_OK`.
6. Subscribers keep the same tokens; entry `vpn-subs-sync` reads `/etc/vpn-subs/synckey` and promotes bundles via atomic `releases/` + `current` symlink.

Lab test: `bun test apps/server/src/relay/relayAdoptExistingPair.test.ts`. Docker fixtures: `bun scripts/relay-e2e/import-noop-check.ts` after `bun scripts/relay-e2e/render-fixtures.ts`.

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

## CDN fallback (optional)

For strict mobile IPv4 whitelists (БС mode), see [`CDN-FALLBACK.md`](./CDN-FALLBACK.md) and the **CDN fallback** panel on the relay pair page (`PATCH /api/relay-pairs/:id/cdn-fallback`). Disabled by default; does not change behavior until enabled and applied.

## Known limits

- Docker e2e proves hy2 auth through the entry rathole and VLESS port reachability; full REALITY handshake is not exercised in CI.
- Panel TLS for 3x-ui remains operator-supplied (FQDN or public IP with port).