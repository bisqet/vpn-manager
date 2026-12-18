# CDN fallback (RU whitelist / БС mode)

CDN fallback is **optional** and **off by default**. Pairs without `cdnFallback.enabled` keep identical render, apply, and subscription behavior.

## What VPN Manager provisions on the exit host

When enabled, apply renders and manages:

| Component | Purpose |
|-----------|---------|
| `xray-cdn` (`/etc/vpn-relay/xray-cdn.json`) | Local VLESS + XHTTP (`packet-up`, GET/header) origin with `vlessenc` server decryption |
| `cdn-hc-delay` | Healthcheck-oriented delay helper (config + optional Python listener on `127.0.0.1:1089`) |
| Nginx `vpn-manager-cdn-origin.conf` | HTTPS delivery domain, ACME HTTP-01 on :80, `X-Edge-Token` map (`$edge_ok` 0/1 only in logs), `prep` vs `enforced` lockdown |
| `vpn-cdn-probe.sh` | Operator probe for HTTPS + edge token (and bare 404 checks in enforced mode) |

Subscribers receive an additional `vless://` profile in `sub.txt` / Xray JSON (TLS to the **CDN delivery domain**, XHTTP GET/header, `vlessenc` when enabled). Client auto-failover prefers fast entry relay paths when reachable and uses CDN when relays are blocked.

## API

- `PATCH /api/relay-pairs/:id/cdn-fallback` — enable/configure; auto-generates `cdnEdgeTokenHex` and `vlessenc` material on first enable.
- `GET /api/relay-pairs/:id/cdn-fallback/instructions?revealSecrets=1` — DNS + CDN console checklist with copy values.
- `POST /api/relay-pairs/:id/cdn-fallback/probe` — deployment hint (full SSH probe runs on host via `vpn-cdn-probe.sh`).

## External setup (summary)

1. **DNS:** `CNAME` from your delivery hostname to the CDN provider GSLB target (see instructions API).
2. **CDN resource:** Origin = exit public HTTPS, SNI/Host = delivery domain, static request header `X-Edge-Token: <generated>`, caching and gzip **off**.
3. **TLS:** Let's Encrypt on origin (paths under `/etc/letsencrypt/live/<deliveryDomain>/`) or upload certs into the CDN console (Yandex Certificate Manager, etc.).
4. **Rollout:** Start in `prep` lockdown (XHTTP on HTTP+HTTPS without rejecting missing token), verify probes, then switch to `enforced` (HTTPS-only XHTTP with valid token, decoy `200` on `/`).

## Client compatibility

CDN profiles need **Xray-core 25.8+ / 26.x** (`vlessenc` + XHTTP GET/header): recent Throne, v2rayN, Happ, Hiddify, etc. Clash/Mihomo/Stash subscriptions keep relay outbounds only; the CDN link remains in base64 `sub.txt` for capable clients.

## Privacy and cost

Treat CDN paths as **fallback** under strict mobile whitelists. CDN providers see tunneled metadata and bytes; expect extra latency versus direct relay.

See also [`OPERATOR-RELAY.md`](./OPERATOR-RELAY.md).