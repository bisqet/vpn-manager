# Discord stability monitoring

VPN Manager can monitor all managed VPN profiles, relay entry/exit hosts, and CDN fallback delivery domains, then send alerts and scheduled summaries to Discord — similar to configuring a Telegram bot in 3x-ui.

## Quick setup (webhook only)

1. In Discord, open your server → **Server Settings** → **Integrations** → **Webhooks** → **New Webhook**.
2. Choose a channel and copy the **Webhook URL**.
3. In VPN Manager, open **Settings** → **Discord monitoring**.
4. Enable monitoring, paste the webhook URL, set probe interval (default 20s) and alert threshold (default 2 consecutive failures).
5. Click **Save**, then **Send test message** to confirm delivery.

No bot application is required for alerts and scheduled reports.

## Bot setup (commands + rich posts)

Use a bot when you want interactive commands in a channel:

| Command   | Description                          |
|-----------|--------------------------------------|
| `/status` | Latest probe result per target       |
| `/servers`| Hosts with uptime %                  |
| `/drops`  | Outage counts and last duration      |

1. Go to [Discord Developer Portal](https://discord.com/developers/applications) → **New Application**.
2. **Bot** → **Add Bot** → copy the **Token**.
3. Under **Privileged Gateway Intents**, enable **Message Content Intent** (required for command polling).
4. **OAuth2** → URL Generator: scopes `bot`, permissions `Send Messages`, `Read Message History`.
5. Invite the bot to your server; right-click the target channel → **Copy Channel ID**.
6. In VPN Manager, paste **Bot token** and **Channel ID** (webhook optional).
7. Save and send a test message. Type `/status` in the channel after a probe cycle.

## Settings reference

| Setting | Default | Notes |
|---------|---------|-------|
| Probe interval | 20s | TCP reachability to SSH port; CDN uses HTTPS HEAD |
| Alert threshold | 2 | Consecutive failures before a down alert |
| Alert cooldown | 300s | Reduces repeated down notifications |
| Summary interval | 24h | Rolling UTC hours between summary embeds |
| Latency degrade | 500ms p95 | Optional backbone / latency warning |

Event toggles: down/recovery, latency degradation, CDN failure, high resource usage (when SSH metrics are available), scheduled summary.

## API

Authenticated routes (same session cookie as the rest of the panel):

- `GET /api/monitoring/discord` — config (secrets masked)
- `PUT /api/monitoring/discord` — update; omit `webhookUrl` / `botToken` to keep existing values
- `POST /api/monitoring/discord/test` — send test embed
- `GET /api/monitoring/status` — live per-target stats
- `POST /api/monitoring/report-now` — push summary immediately

## Data retention

Probe samples are appended to `monitoring/probe-history.jsonl` next to your SQLite database. Files are rotated automatically when they grow past about 5 MB to keep disk usage low.

## Environment

Set `VPN_MANAGER_MONITORING_DISABLED=1` on the API server process to disable the background monitor (useful in some test environments).

## Example placeholders only

Use RFC 5737 documentation addresses (e.g. `203.0.113.10`) and dummy tokens in tests and docs — never commit real infrastructure secrets to this public repository.