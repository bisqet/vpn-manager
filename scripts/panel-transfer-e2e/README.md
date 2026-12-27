# Panel transfer SSH end-to-end harness

Optional lab test for **panel transfer** and **hot-standby mirror** (fix-spec-3). It exercises real **systemd** inside privileged Docker containers (`/sbin/init`), real SSH from the source panel to TEST-NET targets, nginx TLS, subscription vhosts, standby/sync/transfer/switch/promote flows, and **HTTP API job polling** on the source panel.

CI runs on pull requests that touch panel transfer code (see `.github/workflows/panel-transfer-e2e.yml`).

## Safety / test-only credentials

| Item | Value |
|------|--------|
| Container root SSH password | `panel-e2e-test` |
| Admin user (in synced SQLite) | `panel-e2e-admin` / `panel-e2e-admin-pass` |
| Lab IPs | `203.0.113.10` (source), `203.0.113.11`, `203.0.113.12` (RFC 5737 TEST-NET-3) |
| Panel hostnames | `panel-source.example.test`, `panel-standby.example.test`, `panel-transfer.example.test` |
| Web base path slug | `e2epanel` |
| Subscription base | `https://sub.example.test` |

Do not reuse these passwords outside an isolated lab network.

## Prerequisites (host)

- **Docker** with a running daemon (`docker info` succeeds)
- **docker compose** v2
- **Bun** (repo root `bun install` completed)
- **`curl`** on `PATH` (HTTPS probes to published nginx ports)

No host `sudo`, no host `/etc/vpn-manager` writes, and no `sshpass` on the host — SSH is initiated **from the source container** by the panel service.

## What runs

1. `docker compose` starts **three** Ubuntu-based containers (`source-panel`, `standby-target`, `transfer-target`) on `203.0.113.0/24` with **real systemd** as PID 1.
2. **Source** runs `vpn-manager` + nginx via systemd (`WEB_BASE_PATH=e2epanel`, `PUBLIC_SUBSCRIPTION_BASE_URL=https://sub.example.test`).
3. **Targets** boot with an **empty** `/opt/vpn-manager` (deps preinstalled in the image; code arrives via `stage_code`).
4. The Bun driver logs into the **source** panel API and drives standby configure, sync, transfer jobs, promote, switch-primary, epoch/role checks, subscription vhost probes, and standby mutating-route fence checks.

Published ports (localhost only):

| Service | SSH | HTTPS (nginx) |
|---------|-----|----------------|
| source-panel | `127.0.0.1:22210` | `127.0.0.1:12443` (container nginx `:443`) |
| standby-target | `127.0.0.1:22211` | `127.0.0.1:12453` |
| transfer-target | `127.0.0.1:22212` | `127.0.0.1:12454` |

## Run

From the **repository root**:

```bash
export PATH="$HOME/.bun/bin:$PATH"
bun scripts/panel-transfer-e2e/run-panel-transfer-e2e.ts
```

By default the driver runs the **full suite 3 times** in a row and prints pass/fail per run. Override with:

```bash
PANEL_E2E_RUNS=1 bun scripts/panel-transfer-e2e/run-panel-transfer-e2e.ts
```

First run builds images and may take several minutes per target (`stage_code` runs on each transfer).

### Environment

- `VPN_MANAGER_PANEL_TRANSFER_DISABLE_ACME=1` is set by the driver so targets use self-signed panel TLS (no real ACME).

## Files

| Path | Role |
|------|------|
| `docker-compose.yml` | Source + two targets on `203.0.113.0/24` |
| `docker/Dockerfile` | Ubuntu + systemd + sshd + baked repo at `/opt/vpn-manager` |
| `docker/bootstrap-e2e.sh` | One-shot role-specific bootstrap under systemd |
| `docker/init-source-db.ts` | Source SQLite migrate + admin + subscription fixture user |
| `fixtures/host-etc/` | Production-shaped `/etc/vpn-manager` templates |
| `panelApiClient.ts` | Source panel HTTPS API + job polling |
| `run-panel-transfer-e2e.ts` | Orchestration (3-run summary by default) |

## Troubleshooting

- **`docker: command not found`** — install Docker and ensure the daemon is running.
- **`permission denied` on `/var/run/docker.sock`** — the driver retries with `sudo docker`.
- **Port already in use** — stop services on `22210`–`22212` or `12443`–`12454`, or edit `docker-compose.yml`.
- **Transfer step `stage_code` slow** — expected; targets clone/bundle from the source repo on each provision.