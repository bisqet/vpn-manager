# Panel transfer SSH lab image (RFC 5737 TEST-NET only — not for production).
FROM ubuntu:24.04

ARG E2E_ROOT_PASSWORD=panel-e2e-test

ENV DEBIAN_FRONTEND=noninteractive
ENV E2E_ROOT_PASSWORD=${E2E_ROOT_PASSWORD}

RUN apt-get update -y \
  && apt-get install -y --no-install-recommends \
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
  && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL https://bun.sh/install < /dev/null | bash \
  && ln -sf /root/.bun/bin/bun /usr/local/bin/bun

# Warm Bun package cache so panel code staging can finish without registry timeouts in the lab.
COPY package.json bun.lock ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN export PATH="/root/.bun/bin:/usr/local/bin:$PATH" \
  && bun install --frozen-lockfile < /dev/null

COPY scripts/panel-transfer-e2e/docker/systemctl-shim.sh /usr/local/sbin/vpn-manager-systemctl-shim.sh
COPY scripts/panel-transfer-e2e/docker/vpn-manager-run.sh /usr/local/sbin/vpn-manager-run.sh
COPY scripts/panel-transfer-e2e/docker/sshd_config_snippet /etc/ssh/sshd_config.d/99-panel-e2e.conf
COPY scripts/panel-transfer-e2e/docker/entrypoint.sh /entrypoint.sh

RUN chmod +x /entrypoint.sh /usr/local/sbin/vpn-manager-systemctl-shim.sh /usr/local/sbin/vpn-manager-run.sh \
  && rm -rf /opt/vpn-manager \
  && mkdir -p /var/run/sshd /var/lib/vpn-manager /etc/vpn-manager \
  && echo "root:${E2E_ROOT_PASSWORD}" | chpasswd \
  && ssh-keygen -A

EXPOSE 22 2053

ENTRYPOINT ["/entrypoint.sh"]