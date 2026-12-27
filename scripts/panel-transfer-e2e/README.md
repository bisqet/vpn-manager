# Panel transfer SSH end-to-end harness

Optional lab test for **panel transfer** and **hot-standby mirror** (design section 10). It exercises real SSH (`sshpass` + OpenSSH), `configureStandbyMirror`, `syncStandbySnapshotOnce` / `pushDbSnapshotToTarget`, `executePanelTransfer`, nginx TLS on targets, and HTTPS login with a matching `Origin` header.

This harness is **not** wired into CI by default.

## Safety / test-only credentials

| Item | Value |
|------|--------|
| Container root SSH password | `panel-e2e-test` |
| Admin user (in synced SQLite) | `panel-e2e-admin` / `panel-e2e-admin-pass` |
| Lab IPs | `203.0.113.11`, `203.0.113.12` (RFC 5737 TEST-NET-3) |
| Panel hostnames | `panel-standby.example.test`, `panel-transfer.example.test` |

Do not reuse these passwords outside an isolated lab network.

Targets must run the panel with a `start.ts` that **re-exports** the server default export (see `fixtures/host-etc/vpn-manager/start.ts`). Importing `apps/server/src/index.ts` alone does not open Bun’s HTTP listener.

## Prerequisites (host)

- **Docker** with a running daemon (`docker info` succeeds)
- **docker compose** v2 (plugin or standalone)
- **Bun** (repo root `bun install` completed)
- **`sshpass`** on `PATH` (password SSH from the harness host)
- **`sudo`** to copy fixtures into `/etc/vpn-manager/` and install the systemd unit file (same paths production transfer uses)

Full **systemd inside Docker** is intentionally avoided: targets use **OpenSSH** plus a small **`systemctl` shim** (`docker/systemctl-shim.sh`) that starts `vpn-manager.service` via `vpn-manager-run.sh`.

## What runs

1. `docker compose` starts two Ubuntu-based targets (`standby-target`, `transfer-target`).
2. The Bun driver stages host panel files, creates a local primary SQLite DB + admin user, and registers VPN profiles pointing at `127.0.0.1:22211` / `:22212`.
3. **`configureStandbyMirror`** provisions the first target (code stage, nginx, DB push, health).
4. **`syncStandbySnapshotOnce`** runs **`pushDbSnapshotToTarget`** again (incoming DB swap).
5. **HTTPS login** is checked through published nginx ports `12053` / `12054` with `Origin` matching the panel URL.
6. **`executePanelTransfer`** provisions the second target with `retireSource: false`.

The driver copies the repository twice (standby + transfer trees), runs `bun install` and `apps/web build` on the host, and bind-mounts each copy to `/opt/vpn-manager` so `stage_code` does not depend on npm egress from inside the container.

Published ports (localhost only):

| Service | SSH | HTTPS (nginx → app) |
|---------|-----|---------------------|
| standby-target | `127.0.0.1:22211` | `127.0.0.1:12053` |
| transfer-target | `127.0.0.1:22212` | `127.0.0.1:12054` |

## Run

From the **repository root**:

```bash
export PATH="$HOME/.bun/bin:$PATH"
bun scripts/panel-transfer-e2e/run-panel-transfer-e2e.ts
```

First run builds two images (tools only). Each transfer still runs `stage_code` on the target (`git bundle`, `bun install`, `apps/web` build) and may take several minutes per target.

### Environment

- `VPN_MANAGER_PANEL_TRANSFER_DISABLE_ACME=1` is set by the driver so targets use self-signed panel TLS (no real ACME).

## Files

| Path | Role |
|------|------|
| `docker-compose.yml` | Two targets on `203.0.113.0/24` |
| `docker/Dockerfile` | Ubuntu + sshd + deps + prebuilt repo tree |
| `docker/systemctl-shim.sh` | `systemctl` stand-in for `vpn-manager.service` |
| `fixtures/host-etc/` | Templates copied to `/etc/vpn-manager` on the harness host |
| `sshpassExec.ts` | `sshpass` SSH + SCP helpers |
| `run-panel-transfer-e2e.ts` | Orchestration |

## Troubleshooting

- **`docker: command not found`** — install Docker and ensure the daemon is running.
- **`permission denied` on `/var/run/docker.sock`** — the driver retries with `sudo docker`; add your user to the `docker` group if you want rootless compose.
- **`sshpass is required`** — install the `sshpass` package on the host running the harness.
- **Port already in use** — stop other services on `22211`, `22212`, `12053`, or `12054`, or edit `docker-compose.yml`.
- **Transfer step `stage_code` slow** — expected; the target still runs `git bundle` from your current `HEAD` even though the image contains a baked tree.