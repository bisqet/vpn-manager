# VPN Manager public internet hardening

This document describes how to expose VPN Manager behind HTTPS with a **secret base path** (similar to 3x-ui), rate-limited login, optional IP allowlisting, and TOTP two-factor authentication.

## Core controls

| Control | Configuration |
|--------|----------------|
| Secret base path | `WEB_BASE_PATH` env or **Settings → Security** (`web_base_path` in SQLite). Use `WEB_BASE_PATH=auto` to generate on first boot. |
| Login rate limiting | Automatic per-IP and per-username (5 failures / 15 minutes → 15 minute lockout, HTTP 429 + `Retry-After`). |
| Session cookies | `HttpOnly`, `SameSite=Strict`, `Secure` in `NODE_ENV=production`, when `VPN_MANAGER_COOKIE_SECURE=1`, or when `TRUST_PROXY=true` and `X-Forwarded-Proto: https`. Cookie `Path` matches the secret prefix. |
| CSRF | State-changing API calls validate `Origin` / `Referer` against `Host` in production. |
| IP allowlist | `IP_ALLOWLIST` env or Settings; non-matching clients receive a silent `404 Not Found`. |
| TOTP 2FA | Settings → Security; RFC 6238 codes required at login when enabled. |

Requests outside the configured base path (`/`, `/api`, `/login`, static assets, etc.) receive a **plain-text `404 Not Found`** with no VPN Manager branding.

## Example Nginx reverse proxy

Replace placeholders with your values. This example uses RFC 5737 documentation addresses only.

```nginx
# Redirect HTTP → HTTPS
server {
    listen 80;
    listen [::]:80;
    server_name panel.example.test;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name panel.example.test;

    ssl_certificate     /etc/letsencrypt/live/panel.example.test/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/panel.example.test/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers on;

    # Drop fingerprinting at the edge; VPN Manager also sends security headers.
    server_tokens off;

  location = / {
        return 404 "Not Found\n";
        default_type text/plain;
    }

    location = /api {
        return 404 "Not Found\n";
        default_type text/plain;
    }

    location /api/ {
        return 404 "Not Found\n";
        default_type text/plain;
    }

    # Forward only the secret prefix (matches WEB_BASE_PATH / Settings value).
    location /a9f3k2m8x1p7q4z6/ {
        proxy_pass http://127.0.0.1:3000/a9f3k2m8x1p7q4z6/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
    }
}

map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}
```

On the VPN Manager host:

```bash
export NODE_ENV=production
export TRUST_PROXY=true
export WEB_BASE_PATH=a9f3k2m8x1p7q4z6
export VPN_MANAGER_MASTER_KEY="<base64-32-bytes>"
export STATIC_DIR=/opt/vpn-manager/apps/web/dist
```

Browse only `https://panel.example.test/a9f3k2m8x1p7q4z6/` (include trailing slash after the segment).

## Operational notes

- Regenerating the base path in Settings invalidates old bookmarks and cookie scope until users sign in again at the new URL.
- When `WEB_BASE_PATH` is set in the environment, it overrides the database value until the variable is removed.
- Keep `VPN_MANAGER_MASTER_KEY` secret; it encrypts panel credentials and TOTP secrets at rest.
- Prefer narrow `IP_ALLOWLIST` entries (single IPs or small CIDRs) for administrative access in addition to the secret path.