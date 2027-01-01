import { ensureVisionRealityMaterial, generateRelayPairSecrets } from "../keys";
import { withDefaultRelayConfig } from "../defaults";
import { legacyDirectRealitySni } from "./resolveSni";
import type { Sni443TcpProtocol } from "./constants";
import { relayPairConfigSchema } from "../types";
import {
  renderExitXraySidecarConfig,
  renderVlessVisionSingboxConfig,
} from "../relaySidecarAuth";
import type { RelayPairSecrets } from "../types";

export const SNI443_PROBE_TOKEN = "11111111-2222-4333-8444-555555555555";

export type Sni443ProbeBackendListen = {
  listenPort: number;
  sni: string;
  purpose: Sni443TcpProtocol;
};

async function probeSecretsAndConfig(): Promise<{
  secrets: RelayPairSecrets;
  config: ReturnType<typeof relayPairConfigSchema.parse>;
}> {
  const base = withDefaultRelayConfig({
    name: "lab",
    entryAddresses: { ipv4: "203.0.113.10" },
    exitAddresses: { ipv4: "203.0.113.20", tlsName: "exit.sslip.test" },
  });
  const config = relayPairConfigSchema.parse({
    ...base,
    sni443: {
      enabled: true,
      allocated: {
        vision: "probe-vision-sni443.example.test",
        yahoo: "probe-tcp-sni443.example.test",
        xreality: "probe-xreality-sni443.example.test",
        selfsteal: "probe-selfsteal-sni443.example.test",
      },
    },
  });
  let secrets = await generateRelayPairSecrets();
  secrets = await ensureVisionRealityMaterial(secrets);
  return { secrets, config };
}

function mergeSingboxInbounds(jsonTexts: string[]): string {
  const docs = jsonTexts.map((t) => JSON.parse(t) as { inbounds: unknown[]; outbounds?: unknown[]; route?: unknown });
  const inbounds: unknown[] = [];
  for (const d of docs) inbounds.push(...d.inbounds);
  const base = docs[0]!;
  return JSON.stringify({
    inbounds,
    outbounds: base.outbounds,
    route: base.route,
  });
}

function singboxListenJson(
  config: ReturnType<typeof relayPairConfigSchema.parse>,
  secrets: RelayPairSecrets,
  row: Sni443ProbeBackendListen,
): string {
  const purpose = row.purpose;
  const legacy = legacyDirectRealitySni(config, purpose === "yahoo" ? "yahoo" : purpose);
  const vision = secrets.panelRealityByTag!["relay-vision"]!;
  const tcpRel = secrets.panelRealityByTag!["relay-tcp-reality"]!;
  const material =
    purpose === "yahoo"
      ? tcpRel
      : vision;
  return renderVlessVisionSingboxConfig({
    listenPort: row.listenPort,
    serverName: row.sni,
    handshakeServer: legacy,
    privateKeyB64: material.privateKeyB64,
    shortIds: material.shortIds,
    subscribers: [{ token: SNI443_PROBE_TOKEN, disabled: false }],
    lockSeed: secrets.subscriptionSyncKey,
  });
}

function xrayProbeConfig(
  config: ReturnType<typeof relayPairConfigSchema.parse>,
  secrets: RelayPairSecrets,
  listens: Sni443ProbeBackendListen[],
): string {
  const full = JSON.parse(
    renderExitXraySidecarConfig({
      config,
      secrets,
      certPath: "/tmp/sni443-probe-cert.pem",
      keyPath: "/tmp/sni443-probe-key.pem",
      tlsName: config.exitAddresses.tlsName!,
      subscribers: [{ token: SNI443_PROBE_TOKEN, disabled: false }],
      lockSeed: secrets.subscriptionSyncKey,
    }),
  ) as {
    inbounds: {
      tag?: string;
      port?: number;
      listen?: string;
      streamSettings?: { network?: string };
    }[];
    outbounds: unknown[];
    routing: unknown;
  };

  const templateSelfsteal = full.inbounds.find((i) => i.tag === "xhttp-selfsteal-in");
  const templateXhttp = full.inbounds.find((i) => i.tag === "xhttp-reality-in");
  const inbounds: unknown[] = [];
  for (const row of listens) {
    const legacy = legacyDirectRealitySni(config, row.purpose);
    const tpl = row.purpose === "selfsteal" ? templateSelfsteal : templateXhttp;
    if (!tpl) continue;
    const copy = JSON.parse(JSON.stringify(tpl)) as typeof tpl & {
      settings?: { decryption?: string; clients?: unknown[] };
    };
    copy.listen = "127.0.0.1";
    copy.port = row.listenPort;
    if (typeof (copy as { tag?: string }).tag === "string") {
      (copy as { tag: string }).tag = `${(copy as { tag: string }).tag}-probe-${row.listenPort}`;
    }
    if (copy.settings) {
      copy.settings.decryption = "none";
    }
    const ss = (copy as { streamSettings?: { realitySettings?: { serverNames?: string[]; dest?: string } } })
      .streamSettings;
    if (ss?.realitySettings) {
      ss.realitySettings.serverNames = [row.sni];
      ss.realitySettings.dest = `${legacy}:443`;
    }
    inbounds.push(copy);
  }
  return JSON.stringify({ inbounds, outbounds: full.outbounds, routing: full.routing });
}

/** Shell fragment: start sing-box + xray REALITY listeners for docker sni443-check (not openssl). */
export async function renderSni443ProbeBackendShell(input: {
  streamListens: Sni443ProbeBackendListen[];
  highPortListens: Sni443ProbeBackendListen[];
}): Promise<string> {
  const { secrets, config } = await probeSecretsAndConfig();
  const singboxRows = [...input.streamListens, ...input.highPortListens].filter(
    (r) => r.purpose === "vision" || r.purpose === "yahoo",
  );
  const xrayRows = [...input.streamListens, ...input.highPortListens].filter(
    (r) => r.purpose === "xreality" || r.purpose === "selfsteal",
  );

  const lines: string[] = [
    "command -v sing-box >/dev/null",
    "command -v xray >/dev/null",
    "openssl req -x509 -nodes -newkey rsa:2048 -keyout /tmp/sni443-probe-key.pem -out /tmp/sni443-probe-cert.pem -days 1 -subj '/CN=probe' 2>/dev/null",
  ];

  if (singboxRows.length > 0) {
    const merged = mergeSingboxInbounds(singboxRows.map((r) => singboxListenJson(config, secrets, r)));
    const b64 = Buffer.from(merged).toString("base64");
    lines.push(
      `echo ${JSON.stringify(b64)} | base64 -d > /tmp/sni443-probe-singbox.json`,
      "sing-box check -c /tmp/sni443-probe-singbox.json",
      "if [ -f /tmp/sni443-probe-singbox.pid ]; then kill \"$(cat /tmp/sni443-probe-singbox.pid)\" 2>/dev/null || true; fi",
      "sing-box run -c /tmp/sni443-probe-singbox.json >/tmp/sni443-probe-singbox.log 2>&1 &",
      "echo $! > /tmp/sni443-probe-singbox.pid",
    );
  }

  if (xrayRows.length > 0) {
    const xrayJson = xrayProbeConfig(config, secrets, xrayRows);
    const b64 = Buffer.from(xrayJson).toString("base64");
    lines.push(
      `echo ${JSON.stringify(b64)} | base64 -d > /tmp/sni443-probe-xray.json`,
      "xray run -test -c /tmp/sni443-probe-xray.json",
      "if [ -f /tmp/sni443-probe-xray.pid ]; then kill \"$(cat /tmp/sni443-probe-xray.pid)\" 2>/dev/null || true; fi",
      "xray run -c /tmp/sni443-probe-xray.json >/tmp/sni443-probe-xray.log 2>&1 &",
      "echo $! > /tmp/sni443-probe-xray.pid",
    );
  }

  const waitPorts = [...input.streamListens, ...input.highPortListens].map((r) => r.listenPort);
  lines.push(
    `for _port in ${waitPorts.join(" ")}; do`,
    "  _ok=0",
    "  for _try in 1 2 3 4 5 6 7 8 9 10; do",
    '    if ss -ltn | grep -qE ":${_port}[[:space:]]"; then _ok=1; break; fi',
    "    sleep 0.2",
    "  done",
    '  if [ "$_ok" != "1" ]; then echo "probe backend not listening on $_port" >&2; exit 1; fi',
    "done",
  );
  return lines.join("\n");
}