# Legacy relay operator tools

Small, idempotent installers for **operator-managed** legacy relay hosts (not managed by the VPN Manager panel). They do not change panel runtime behavior or relay apply in this repository.

All host-specific values are **CLI arguments**; nothing in this tree embeds real hosts, tokens, or keys.

## 1. CDN origin TCP passthrough

Forwards raw TCP from a reachable relay to the real CDN origin (TLS stays end-to-end between CDN and origin).

```bash
sudo bash scripts/legacy-relay/install-cdn-origin-passthrough.sh \
  <listen-port> <upstream-host> <upstream-port> [unit-name]
```

- Default unit name: `vpn-cdn-origin-passthrough`
- Preview units: `bash scripts/legacy-relay/install-cdn-origin-passthrough.sh --render …`
- Remove: `sudo bash scripts/legacy-relay/install-cdn-origin-passthrough.sh --uninstall [unit-name]`

Uses `systemd-socket-proxyd` with IPv4 listen `0.0.0.0:<port>`.

## 2. Nginx `/sub/` path on an existing site

Serves the legacy subscription path through a shared nginx snippet that other deploys may overwrite.

```bash
sudo bash scripts/legacy-relay/install-nginx-subs-alt.sh \
  <shared-snippet-path> <allowed-hostname> [upstream-host:port]
```

- Default upstream: `127.0.0.1:8790`
- Preview location block: `bash scripts/legacy-relay/install-nginx-subs-alt.sh --render-location …`
- Ensure hook (also installed to `/usr/local/bin`): `scripts/legacy-relay/ensure-vpn-subs-alt-include.sh`
- Remove units/snippet: `sudo bash scripts/legacy-relay/install-nginx-subs-alt.sh --uninstall`

Install runs the ensure script once, enables a systemd path unit on the snippet directory, and a 2-minute timer fallback.

## 3. Standalone CDN Xray JSON profile

Adds a second, manually selectable Xray JSON profile next to the legacy auto-failover config.

```bash
sudo bash scripts/legacy-relay/install-cdn-xray-profile.sh <dir-with-build.py>
```

- Copies `cdn_xray_profile.py` beside `build.py`
- Patches the `xray.json` `add()` line to append the CDN profile using existing `cdn_link(u)` (remarks from the `#` fragment)
- On CDN build errors, logs and falls back to `[px]` only
- Dry-run patch check: `bash scripts/legacy-relay/install-cdn-xray-profile.sh --dry-run <dir>`
- Undo: `bash scripts/legacy-relay/install-cdn-xray-profile.sh --uninstall <dir>`

## Tests

From the repository root:

```bash
bun test scripts/legacy-relay
```

CI runs these in the main `test` job alongside `bun test apps/server`.