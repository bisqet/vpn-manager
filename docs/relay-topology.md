# RU entry → exit relay topology

VPN Manager can provision a **reproducible** RU entry relay + Frankfurt (or any) exit pair: rathole reverse tunnel, sing-box WireGuard backbone with **IPv6/IPv4 failover**, server-side RU-exit, and per-user subscriptions with client-side RU-direct routing.

The behavior is specified in the repository reference bundle under `reference/vpn-manager-ref/ARCHITECTURE.md` (not committed to public releases with secrets). This document describes how to use the **app** APIs.

## Concepts

| Concept | Meaning |
|--------|---------|
| **Entry profile** | `vpn_profiles` row for the RU (or public-facing) host. Must not use TCP 80/443 for relay binds if reserved for other sites. |
| **Exit profile** | Host running 3x-ui/Xray and sidecars (hy2, TUIC, AWG, etc.). |
| **Relay pair** | Linked entry + exit with generated Noise/rathole + WireGuard secrets (encrypted at rest). |
| **Subscriber** | Per-user subscription token and template JSON; bundle builder applies `routing_patch` semantics. |

## Create a pair

1. Add two VPN profiles (SSH credentials only; panel optional on entry).
2. `POST /api/relay-pairs` with JSON:

```json
{
  "name": "Production RU→FRA",
  "entryProfileId": 1,
  "exitProfileId": 2,
  "config": {
    "entryAddresses": { "ipv4": "203.0.113.10", "ipv6": "2001:db8::10", "wanInterface": "venet0" },
    "exitAddresses": { "ipv4": "203.0.113.20", "ipv6": "2001:db8::20", "wanInterface": "ens3", "tlsName": "example.com" },
    "entryUserspaceWireguard": true,
    "reserved": { "entryReservedTcp": [80, 443], "subscriptionHttpsPort": 8443 }
  }
}
```

Secrets are generated automatically. Preview file paths: `GET /api/relay-pairs/:id/render?side=entry|exit`.

## Apply and teardown

- `POST /api/relay-pairs/:id/apply-plan` — ordered phases (backup → configs → firewall → systemd).
- `POST /api/relay-pairs/:id/apply` — uploads rendered files over SSH and runs phases. **Backs up** under `/var/backups/vpn-manager-relay/<timestamp>/` first.
- `POST /api/relay-pairs/:id/teardown` — stops `vpn-relay`, `vpn-fast`, `vpn-backbone-watch` units only; does **not** remove nginx, 3x-ui, or unrelated firewall rules.

Exit nodes receive `vpn-backbone-watch` with the same thresholds as production (3s interval, 2-of-3 probes, 2 failed rounds to switch, 10 good v6 rounds to fail back).

Entry nodes get iptables/ip6tables restricting **24680/tcp** and **24681/udp** to the exit’s IPv4 and IPv6 only.

## Subscriptions

- `POST /api/relay-pairs/:id/subscribers` — create user (`displayName` like `De-frankfurt-ALICE`).
- `GET /api/relay-pairs/:id/subscribers/:subId/bundle` — format from `User-Agent` (Throne/Hiddify → b64; v2rayN/Happ → JSON; sing-box apps → singbox; Clash/mihomo → clash).

On the live entry host, sync bundles over rathole `subs` and serve via nginx `:8443` (see reference). The app API serves the same patched bundle for testing and internal builds.

**Hiddify:** routing rules cannot be pushed via subscription; users must set Region=Russia and add the 29-domain direct list (`client-routing/hiddify-direct-domains.txt` in the reference bundle).

## Adopt existing hand-built servers (no downtime)

1. **Inventory** — Create VPN profiles pointing at SSH; fill `config.entryAddresses` / `exitAddresses` from live `ip -4 addr` / `ip -6 addr`.
2. **Import secrets** — On first apply, either:
   - Let the app generate **new** rathole/WG/SS keys and roll during a maintenance window, **or**
   - (Future) import existing keys via API; today, copy generated configs side-by-side and diff against `/etc/vpn-relay` before `systemctl restart`.
3. **Phase exit** — Apply exit first: deploy `rathole-client.{v4,v6}.toml`, `fast.{v4,v6}.json`, enable `vpn-backbone-watch` while keeping the current `backbone.active` value.
4. **Phase entry** — Deploy server toml + entry `fast.json` + firewall; restart `vpn-fast` with bind-check drop-in.
5. **Xray RU-exit** — Use `patchXrayServerRuexit()` output against the 3x-ui template; align SS2022 password with entry `ss-ruexit` inbound.
6. **Subscriptions** — Register subscribers in the app; point nginx `location /sub/` at the synced tree when ready to cut over URLs.
7. **Verify** — `GET /api/relay-pairs/:id` health; run `scripts/relay-e2e/netns-failover-demo.sh` on a lab host to validate watcher thresholds.

## Deferred / manual

- Installing hy2, TUIC, AWG, Caddy, and 3x-ui Docker stacks remains aligned with existing profile **install.sh** flows; relay apply does not replace those services.
- Refreshing inlined RU geo lists on entry: update rule JSON under `/etc/vpn-relay/rules` and re-apply entry `fast.json`.
- WARP outbound for OpenAI: configure in Xray template on exit as today.

## Tests

```bash
bun test apps/server/src/relay
sudo bash scripts/relay-e2e/netns-failover-demo.sh
```