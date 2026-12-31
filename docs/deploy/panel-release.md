# Panel release deploy (opt-in)

The in-repo helper `scripts/deploy/panel-release.sh` implements **blue/green** panel updates using two loopback ports (`3000` primary, `3001` standby) and an atomic symlink under `/opt/vpn-manager-releases`. It does **not** migrate existing directory installs automatically — run it only after opting in.

## Layout

| Path | Purpose |
|------|---------|
| `/opt/vpn-manager-releases/<sha>/` | Immutable built checkouts |
| `/opt/vpn-manager` | Symlink to the active release (after opt-in) |
| `/etc/vpn-manager/release-marker` | Active release id |
| `/var/lib/vpn-manager/releases/` | Activate/rollback state (previous release path, DB backup pointer) |

Runtime data (SQLite DB, relay sidecars, subscription cache) stays outside release directories.

## Commands

```bash
sudo scripts/deploy/panel-release.sh stage abc1234
sudo scripts/deploy/panel-release.sh activate abc1234
sudo scripts/deploy/panel-release.sh rollback
sudo scripts/deploy/panel-release.sh prune
```

`activate`:

1. Backs up the SQLite database and records `PRAGMA user_version`.
2. Starts the new release read-only on `VPN_MANAGER_STANDBY_PORT` (default `3001`) via `scripts/deploy/panel-health-serve.ts`.
3. Health-checks `/api/auth/me` (honouring `WEB_BASE_PATH` when set) and optionally `/sub/<token>` when `VPN_MANAGER_HEALTH_SUB_TOKEN` is set.
4. Atomically repoints `/opt/vpn-manager`, restarts `vpn-manager.service`, and re-checks health.
5. On failure: restores the previous symlink, restarts systemd, and restores the DB backup when `user_version` changed.

Systemd **nginx** must only be reloaded (never restarted). Subscription traffic uses the static cache on `127.0.0.1:3010` as nginx `backup` upstream (see `renderSubscriptionNginxVhost`).

## Subscription cache

Install `scripts/deploy/systemd/vpn-manager-subcache.service` and `/usr/local/lib/vpn-manager/subcache-server.py` (rendered from `renderPanelSubscriptionCacheServerPy`). The panel refreshes `/var/lib/vpn-manager/subcache` on subscription changes and startup.

Environment:

- `VPN_MANAGER_SUBSCRIPTION_CACHE_DIR` — default `/var/lib/vpn-manager/subcache`
- `VPN_MANAGER_SUBSCRIPTION_CACHE_PORT` — default `3010`
- `VPN_MANAGER_SUBSCRIPTION_CACHE_DISABLED=1` — skip cache writes (tests)