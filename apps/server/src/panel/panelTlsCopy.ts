import { readFile, realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { PanelTransferDeps } from "./panelTransfer";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import { execSshWithMgmtTunnelFallback } from "../vpn/mgmtTunnelTransport";
import { renderInstallCopiedTlsScript } from "./panelTransferScripts";

async function remoteExec(
  deps: Pick<PanelTransferDeps, "sshExec">,
  ssh: ProfileSshTarget,
  remoteScript: string,
  timeoutMs = 120_000,
) {
  const res = await execSshWithMgmtTunnelFallback(deps.sshExec, ssh, { remoteScript, timeoutMs });
  return { exitCode: res.code, stdout: res.stdout, stderr: res.stderr };
}

/** Read valid Let's Encrypt PEMs for hostname on the panel host (source). */
export async function readLocalLetsEncryptPems(
  hostname: string,
): Promise<{ certPem: string; keyPem: string; renewalWarning?: string } | null> {
  const liveDir = join("/etc/letsencrypt/live", hostname);
  if (!existsSync(liveDir)) return null;
  try {
    const certPath = await realpath(join(liveDir, "fullchain.pem"));
    const keyPath = await realpath(join(liveDir, "privkey.pem"));
    if (!certPath.startsWith("/etc/letsencrypt/") || !keyPath.startsWith("/etc/letsencrypt/")) {
      return null;
    }
    const [certPem, keyPem] = await Promise.all([
      readFile(certPath, "utf8"),
      readFile(keyPath, "utf8"),
    ]);
    if (!certPem.includes("BEGIN CERTIFICATE") || !keyPem.includes("BEGIN")) return null;
    const expiryProbe = await import("node:child_process").then(({ spawnSync }) => {
      const p = spawnSync("openssl", ["x509", "-checkend", "0", "-noout"], {
        input: certPem,
        encoding: "utf8",
      });
      return p.status === 0;
    });
    if (!expiryProbe) {
      return null;
    }
    let renewalWarning: string | undefined;
    const renewalConf = join("/etc/letsencrypt/renewal", `${hostname}.conf`);
    if (!existsSync(renewalConf)) {
      renewalWarning = `No certbot renewal config for ${hostname}; copied cert may not renew on target until DNS points here.`;
    }
    return { certPem, keyPem, renewalWarning };
  } catch {
    return null;
  }
}

export async function installCopiedSubscriptionTlsOnTarget(
  deps: PanelTransferDeps,
  ssh: ProfileSshTarget,
  hostname: string,
  pem: { certPem: string; keyPem: string },
): Promise<{ ok: boolean; certPath?: string; keyPath?: string; trusted: boolean; detail: string }> {
  const script = renderInstallCopiedTlsScript({
    hostname,
    certBodyB64: Buffer.from(pem.certPem, "utf8").toString("base64"),
    keyBodyB64: Buffer.from(pem.keyPem, "utf8").toString("base64"),
  });
  const installRes = await remoteExec(deps, ssh, script, 180_000);
  if (installRes.exitCode !== 0) {
    return {
      ok: false,
      trusted: false,
      detail: installRes.stderr || installRes.stdout || "TLS install failed",
    };
  }
  const kv = Object.fromEntries(
    installRes.stdout
      .split("\n")
      .map((l) => {
        const i = l.indexOf("=");
        return i > 0 ? ([l.slice(0, i), l.slice(i + 1)] as const) : null;
      })
      .filter(Boolean) as [string, string][],
  );
  const hookScript = `set -e
if command -v certbot >/dev/null 2>&1; then
  systemctl enable certbot.timer 2>/dev/null || true
  HOOK=/etc/letsencrypt/renewal-hooks/deploy/vpn-manager-nginx.sh
  mkdir -p "$(dirname "$HOOK")"
  cat > "$HOOK" <<'EOF'
#!/bin/sh
nginx -t 2>/dev/null && systemctl reload nginx 2>/dev/null || true
EOF
  chmod +x "$HOOK"
fi
echo CERTBOT_HOOK_OK`;
  await remoteExec(deps, ssh, hookScript, 60_000);
  return {
    ok: true,
    certPath: kv.SSL_CERT,
    keyPath: kv.SSL_KEY,
    trusted: kv.SSL_SELF_SIGNED !== "1",
    detail: "Copied Let's Encrypt certificate to target",
  };
}