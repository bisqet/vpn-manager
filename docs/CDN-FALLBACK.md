# CDN fallback (RU whitelist / БС mode)

CDN fallback is **optional** and **off by default**. Pairs without `cdnFallback.enabled` keep identical render, apply, and subscription behavior.

## What VPN Manager provisions on the exit host

When enabled, apply renders and manages:

| Component | Purpose |
|-----------|---------|
| `xray-cdn` (`/etc/vpn-relay/xray-cdn.json`) | Local VLESS + XHTTP (`packet-up`, GET/header) origin with `vlessenc` server decryption |
| `cdn-hc-delay` | Healthcheck-oriented delay helper (config + optional Python listener on `127.0.0.1:1089`) |
| Nginx origin vhost | One merged file per delivery domain (`vpn-manager-cdn-origin.conf` or `vpn-manager-cdn-<slug>-<hash>.conf`), written at apply time from DB state. Stale `vpn-manager-cdn*.conf` files with the managed header are removed when unreferenced |
| `vpn-cdn-probe.sh` or scoped `vpn-cdn-probe-<service>.sh` | Operator probe (`bash <path>` via API). Scoped pairs use per-service probe/quota scripts and loopback traffic accounting |
| Persisted `cdnTier6VlessUuid` | When sharing a delivery domain, tier-6 VLESS UUID is stored so entry outbound and exit inbound stay aligned across apply and subscriber updates |

Subscribers receive an additional `vless://` profile in `sub.txt` / Xray JSON (TLS to the **CDN delivery domain**, XHTTP GET/header, `vlessenc` when enabled). Client auto-failover prefers fast entry relay paths when reachable and uses CDN when relays are blocked.

## API

- `POST /api/chains/:id/relay` and `PATCH /api/relay-pairs/:id/cdn-fallback` — merge partial `cdnFallback` updates, validate delivery domain and XHTTP path, generate secrets when enabled, and enforce shared-domain conflict rules (409 on clash).
- `GET /api/cdn-domains?exitProfileId=&entryProfileId=` — delivery domains on the exit, suggested paths, shareability, unused `cdn_endpoints` rows, and domains on other origins (no secrets).
- `GET /api/relay-pairs/:id/cdn-fallback/instructions?revealSecrets=1` — DNS + CDN console checklist with copy values.
- `POST /api/relay-pairs/:id/cdn-fallback/probe` — runs `bash` on the pair’s probe script path (global or per-service).

## Chains UI

On the Chains editor, **Whitelist / CDN bypass** uses a shared provider setup guide (also in **CDN bypass endpoints**), domain reuse banners from `GET /api/cdn-domains` (no auto-fill of shareable domains), **Use this domain**, optional attach to an unused `cdn_endpoint`, edge-token copy, and an 8-hex default XHTTP path. Chain delete / relay teardown rewrites shared nginx when another pair remains on the same domain. The Profiles page lists each chain’s effective CDN delivery domain and provider next to the whitelist bypass profile.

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