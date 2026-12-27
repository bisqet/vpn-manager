# Panel transfer E2E lab (RFC 5737 TEST-NET only — not for production).
# Real systemd as PID 1; OpenSSH; deps preinstalled; full repo baked at /opt/vpn-manager.
FROM ubuntu:24.04

ARG E2E_ROOT_PASSWORD=panel-e2e-test
# Test-only master key (32 zero bytes, base64) — not a production secret.
ARG E2E_MASTER_KEY_B64="AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" # pragma: allowlist secret

ENV DEBIAN_FRONTEND=noninteractive \
    container=docker \
    E2E_ROOT_PASSWORD=${E2E_ROOT_PASSWORD} \
    E2E_MASTER_KEY_B64=${E2E_MASTER_KEY_B64}

RUN apt-get update -y \
  && apt-get install -y --no-install-recommends \
    systemd \
    systemd-sysv \
    dbus \
    openssh-server \
    nginx \
    sqlite3 \
    git \
    curl \
    unzip \
    openssl \
    ca-certificates \
    python3 \
    procps \
    iproute2 \
    coreutils \
  && rm -rf /var/lib/apt/lists/* \
  && ln -sf /lib/systemd/systemd /sbin/init

RUN curl -fsSL https://bun.sh/install < /dev/null | bash \
  && ln -sf /root/.bun/bin/bun /usr/local/bin/bun

WORKDIR /opt/vpn-manager

# Warm Bun package cache so stage_code on targets can finish without flaky registry access.
COPY package.json bun.lock ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN export PATH="/root/.bun/bin:/usr/local/bin:$PATH" \
  && bun install --frozen-lockfile < /dev/null

COPY . .
RUN export PATH="/root/.bun/bin:/usr/local/bin:$PATH" \
  && bun install --frozen-lockfile < /dev/null \
  && bun --cwd apps/web build \
  && bun run download-xray \
  && install -m 755 tools/xray/xray /usr/local/bin/xray

COPY scripts/panel-transfer-e2e/docker/bootstrap-e2e.sh /usr/local/sbin/panel-e2e-bootstrap.sh
COPY scripts/panel-transfer-e2e/docker/panel-e2e-bootstrap.service /etc/systemd/system/panel-e2e-bootstrap.service
COPY scripts/panel-transfer-e2e/docker/sshd_config_snippet /etc/ssh/sshd_config.d/99-panel-e2e.conf
COPY scripts/panel-transfer-e2e/fixtures/host-etc/vpn-manager/vpn-manager.service /etc/systemd/system/vpn-manager.service
COPY scripts/panel-transfer-e2e/fixtures/host-etc/vpn-manager/start.ts /etc/vpn-manager/start.ts
COPY scripts/panel-transfer-e2e/fixtures/host-etc/vpn-manager/env /etc/vpn-manager/env.template
COPY scripts/panel-transfer-e2e/docker/entrypoint.sh /entrypoint.sh

RUN chmod +x /entrypoint.sh /usr/local/sbin/panel-e2e-bootstrap.sh \
  && sed -i "s|__E2E_MASTER_KEY_B64__|${E2E_MASTER_KEY_B64}|g" /etc/vpn-manager/env.template \
  && sed -i 's/#Storage=auto/Storage=persistent/' /etc/systemd/journald.conf \
  && mkdir -p /var/log/journal /var/run/sshd /var/lib/vpn-manager /etc/vpn-manager \
  && echo "root:${E2E_ROOT_PASSWORD}" | chpasswd \
  && ssh-keygen -A \
  && rm -f /etc/systemd/system/getty.target.wants/* \
  && ln -sf /etc/systemd/system/panel-e2e-bootstrap.service /etc/systemd/system/multi-user.target.wants/panel-e2e-bootstrap.service \
  && ln -sf /lib/systemd/system/ssh.service /etc/systemd/system/multi-user.target.wants/ssh.service \
  && rm -rf /opt/vpn-manager/.git/hooks/* 2>/dev/null || true

STOPSIGNAL SIGRTMIN+3

EXPOSE 22 443

ENTRYPOINT ["/entrypoint.sh"]