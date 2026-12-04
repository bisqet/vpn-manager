# Relay topology test harness

Simulates an **entry** and **exit** relay pair without production hosts.

## Unit tests (default CI)

```bash
bun test apps/server/src/relay
```

Covers config generators, backbone watcher state machine, subscription UA selection, and routing patch idempotency.

## Network-namespace failover demo

Requires Linux `ip netns`, `iptables`, and `nc` (root).

```bash
sudo bash scripts/relay-e2e/netns-failover-demo.sh
```

The script:

1. Creates two netns (`relay-entry`, `relay-exit`) with v4 and ULA v6 addresses.
2. Starts a TCP listener on entry `:24680` (stand-in for rathole control).
3. Runs the same **2-of-3 probe / 2-fail switch / 10-good fail-back** logic as `vpn-backbone-watch.sh`.
4. **Blackholes** entry v4 TCP with `iptables DROP` while leaving ICMP and v6 path healthy, then restores v4.

Stdout shows switches `v6 → v4` and back when thresholds are met.

## Docker lab (optional)

```bash
docker compose -f scripts/relay-e2e/docker-compose.yml up --build --abort-on-container-exit
```

Builds minimal entry/exit images that install rendered configs from `bun test` fixtures (see `docker/entry.sh` and `docker/exit.sh`). This does not ship real VPN protocols; it validates packaging, firewall scripts, and sing-box JSON syntax via `sing-box check`.