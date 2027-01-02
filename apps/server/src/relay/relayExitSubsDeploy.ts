import type { Database } from "bun:sqlite";
import {
  ensureAwgServerKeys,
  generateAwgClientMaterial,
  renderAmneziaWgClientConf,
} from "./relayAmneziaWg";
import { buildRelaySubscriberArtifacts } from "./relayExitSubscriptionBuild";
import { enrichRelaySubscriberArtifacts } from "./relaySubscriberRealityEnrich";
import { buildUserSubscriptionBundle, encodeSubTxtBody } from "./subscriptionBuild";
import {
  listRelaySubscriberDetailRows,
  RELAY_SUBSCRIBER_AMNEZIA_FIELD,
  RELAY_SUBSCRIBER_CLASH_FIELD,
  RELAY_SUBSCRIBER_LINKS_FIELD,
  RELAY_SUBSCRIBER_SINGBOX_FIELD,
  RELAY_SUBSCRIBER_XRAY_FIELD,
  updateRelaySubscriberArtifactsByPairAndToken,
} from "../db/relaySubscriberSecrets";
import { loadChainRoutingForRelayPair } from "./chainRoutingCompile";
import { renderExitSidecarAuthFiles } from "./relaySidecarAuth";
import { listRelaySubscribers } from "./relaySubscriberDb";
import { renderExitSubsUsersJson } from "./relaySubsExitSync";
import { relayApplyPreferActualContent } from "./fileDiff";
import { isIsolatedRelayPair } from "./isolatedRelay";
import { clientEntryPort } from "./relayProfilePorts";
import type { RelayRenderContext } from "./relayRenderContext";
import { buildRelayRenderContext } from "./relayRenderContext";
import { ensureExitXrayMaterials, ensureVisionRealityMaterial } from "./keys";
import { clashConfigLooksLegacy, resolveSidecarTls, shareLinksLackNames, type ResolvedSidecarTls } from "./relayProfileNames";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

type SubRow = {
  display_name: string;
  token: string;
  disabled: number;
  linksB64: string;
  xrayJson: string;
  singboxJson: string;
  clashJson: string | null;
  amneziawgConfig: string | null;
  traffic_upload: number;
  traffic_download: number;
  traffic_total: number;
  traffic_expire: number;
};

function decodeLinksB64(lines: string | null): string {
  if (!lines) return "";
  return Buffer.from(lines, "base64").toString("utf8");
}

function singboxOutboundNeedsRebuild(outbounds: unknown, expectedTls?: ResolvedSidecarTls): boolean {
  if (!Array.isArray(outbounds) || outbounds.length === 0) return true;
  for (const item of outbounds) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const tls = o.tls as Record<string, unknown> | undefined;
    if (o.type === "hysteria2") {
      const obfs = o.obfs as Record<string, unknown> | undefined;
      if (tls?.enabled !== true || typeof o.password !== "string" || !o.password || typeof obfs?.password !== "string" || !obfs.password) {
        return true;
      }
      if (expectedTls && (tls?.insecure !== !expectedTls.verified || tls?.server_name !== expectedTls.hy2Sni)) {
        return true;
      }
    }
    if (o.type === "tuic") {
      if (tls?.enabled !== true || typeof o.uuid !== "string" || !o.uuid || typeof o.password !== "string" || !o.password) {
        return true;
      }
      if (expectedTls && (tls?.insecure !== !expectedTls.verified || tls?.server_name !== expectedTls.tuicSni)) {
        return true;
      }
    }
    if (o.type === "urltest") {
      if (o.interval === "30s" || o.interrupt_exist_connections !== false || typeof o.tolerance !== "number") {
        return true;
      }
    }
  }
  if (!outbounds.some((item) => item && typeof item === "object" && (item as Record<string, unknown>).type === "selector")) {
    return true;
  }
  return false;
}

function subscriberArtifactNeedsRebuild(raw: string | null, kind: "xray" | "singbox", expectedTls?: ResolvedSidecarTls): boolean {
  if (!raw?.trim() || raw.trim() === "{}") return true;
  try {
    const doc = JSON.parse(raw) as Record<string, unknown>;
    if (kind === "singbox") {
      if (typeof doc.dns !== "object" || doc.dns === null || typeof doc.route !== "object" || doc.route === null) {
        return true;
      }
      const dnsServers = (doc.dns as { servers?: unknown[] }).servers;
      if (Array.isArray(dnsServers) && dnsServers.some((s) => typeof s === "object" && s !== null && "type" in s)) {
        return true;
      }
      return singboxOutboundNeedsRebuild(doc.outbounds, expectedTls);
    }
    const outbounds = doc.outbounds;
    return !Array.isArray(outbounds) || outbounds.length === 0;
  } catch {
    return true;
  }
}

function trafficFromHostMeta(
  onHostFiles: Record<string, string> | undefined,
  userBase: string,
): { upload: number; download: number; total: number; expire: number } | null {
  const raw = onHostFiles?.[`${userBase}/meta.json`];
  if (!raw?.trim()) return null;
  try {
    const m = JSON.parse(raw) as {
      upload?: number;
      download?: number;
      total?: number;
      expire?: number;
    };
    return {
      upload: Number(m.upload ?? 0) || 0,
      download: Number(m.download ?? 0) || 0,
      total: Number(m.total ?? 0) || 0,
      expire: Number(m.expire ?? 0) || 0,
    };
  } catch {
    return null;
  }
}

/** Exit SFTP bundle: subs tree, sidecar auth configs, AWG client files. */
export async function buildExitDeploySftpFiles(input: {
  db: Database;
  relayPairId: number;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  /** When DB subscriber artifacts are empty, reuse on-host files for idempotent apply. */
  onHostFiles?: Record<string, string>;
  skipVisionSidecar?: boolean;
  renderCtx?: RelayRenderContext;
  entryProfileId?: number;
  exitProfileId?: number;
}): Promise<{ files: Record<string, string>; secrets: RelayPairSecrets }> {
  let secrets = { ...input.secrets };
  if (!input.config.adoption) {
    secrets = await ensureVisionRealityMaterial(secrets);
    if (process.env.RELAY_E2E_LOCAL_XRAY !== "1" && input.config.relayE2eDockerMode !== true) {
      secrets = await ensureExitXrayMaterials(secrets);
    }
  }
  const awgKeys = await ensureAwgServerKeys(secrets);
  secrets = {
    ...secrets,
    awgServerPrivateKeyB64: awgKeys.serverPrivateKeyB64,
    awgServerPublicKeyB64: awgKeys.serverPublicKeyB64,
  };
  const renderCtx =
    input.renderCtx ??
    (input.config.allocatedPorts
      ? buildRelayRenderContext({
          pairId: input.relayPairId,
          entryProfileId: input.entryProfileId ?? 0,
          exitProfileId: input.exitProfileId ?? 0,
          config: input.config,
        })
      : undefined);
  const subsList = listRelaySubscribers(input.db, input.relayPairId);
  const sidecarSubs = subsList.map((s) => ({ token: s.token, disabled: s.disabled === 1 }));
  const chainRouting = loadChainRoutingForRelayPair(input.db, input.relayPairId);
  const files = renderExitSidecarAuthFiles({
    config: input.config,
    secrets,
    subscribers: sidecarSubs,
    skipVisionSidecar: input.skipVisionSidecar,
    ctx: renderCtx,
    entryRouting: chainRouting.entry,
    exitRouting: chainRouting.exit,
  });
  const subsTree = await buildExitSubsSftpFiles({ ...input, secrets, onHostFiles: input.onHostFiles, renderCtx });
  const deploySubsTree =
    !isIsolatedRelayPair(input.config) || Boolean(input.config.relayE2eDockerMode);
  if (deploySubsTree) {
    Object.assign(files, subsTree);
  }
  const onHost = input.onHostFiles ?? {};
  const isolated = isIsolatedRelayPair(input.config);
  for (const [p, content] of Object.entries(files)) {
    if (isolated) {
      files[p] = content;
    } else {
      files[p] = relayApplyPreferActualContent(p, content, onHost[p]);
    }
  }
  return { files, secrets };
}

/** SFTP paths under /root/vpn-subs for exit apply. */
export async function buildExitSubsSftpFiles(input: {
  db: Database;
  relayPairId: number;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  onHostFiles?: Record<string, string>;
  renderCtx?: RelayRenderContext;
  /** When false, render files only — do not write relay_subscribers artifact columns. Default true. */
  persistSubscriberArtifacts?: boolean;
}): Promise<Record<string, string>> {
  const rows: SubRow[] = listRelaySubscriberDetailRows(input.db, input.relayPairId).map((row) => ({
    display_name: row.display_name,
    token: row.token,
    disabled: row.disabled,
    linksB64: row[RELAY_SUBSCRIBER_LINKS_FIELD],
    xrayJson: row[RELAY_SUBSCRIBER_XRAY_FIELD],
    singboxJson: row[RELAY_SUBSCRIBER_SINGBOX_FIELD],
    clashJson: row[RELAY_SUBSCRIBER_CLASH_FIELD],
    amneziawgConfig: row[RELAY_SUBSCRIBER_AMNEZIA_FIELD],
    traffic_upload: row.traffic_upload,
    traffic_download: row.traffic_download,
    traffic_total: row.traffic_total,
    traffic_expire: row.traffic_expire,
  }));

  const chainRouting = loadChainRoutingForRelayPair(input.db, input.relayPairId);
  const awgKeys = await ensureAwgServerKeys({
    serverPrivateKeyB64: input.secrets.awgServerPrivateKeyB64,
    serverPublicKeyB64: input.secrets.awgServerPublicKeyB64,
  });
  const awgPort = clientEntryPort(input.config, "awg", 14723);
  const awgEndpoint = `${input.config.entryAddresses.ipv4}:${awgPort}`;
  const forceRebuildDbArtifacts = isIsolatedRelayPair(input.config);

  const files: Record<string, string> = {};
  const users: { displayName: string; token: string }[] = [];

  for (const row of rows) {
    if (row.disabled) continue;
    users.push({ displayName: row.display_name, token: row.token });
    const base = `/root/vpn-subs/users/${row.token}`;
    let links = row.linksB64?.trim() ? decodeLinksB64(row.linksB64) : "";
    let xrayText = row.xrayJson ?? "";
    let singText = row.singboxJson ?? "";
    let clashText = row.clashJson ?? "";
    const awgOnHost = forceRebuildDbArtifacts ? undefined : input.onHostFiles?.[`${base}/amneziawg.conf`];
    let awg = awgOnHost?.trim() || row.amneziawgConfig || undefined;
    if (forceRebuildDbArtifacts) {
      links = "";
      xrayText = "";
      singText = "";
      clashText = "";
    }

    if (xrayText && input.secrets.panelRealityByTag) {
      try {
        const x = JSON.parse(xrayText) as {
          outbounds?: {
            tag?: string;
            streamSettings?: { network?: string; realitySettings?: { publicKey?: string } };
          }[];
        };
        const vision = x.outbounds?.find((o) => o.tag === "vision");
        const hasVisionReality = Boolean(vision?.streamSettings?.realitySettings?.publicKey);
        const xhttp = x.outbounds?.find(
          (o) => o.tag === "xhttp" || o.streamSettings?.network === "xhttp",
        );
        const hasXhttpReality = Boolean(xhttp?.streamSettings?.realitySettings?.publicKey);
        const materials = input.secrets.panelRealityByTag;
        const wantsXhttp = Boolean(materials["relay-xhttp"] ?? materials["relay-yahoo_slitok"]);
        if (!hasVisionReality || (wantsXhttp && !hasXhttpReality)) xrayText = "";
      } catch {
        xrayText = "";
      }
    }

    const visionMat = input.secrets.panelRealityByTag?.["relay-vision"];
    const tcpRelMat = input.secrets.panelRealityByTag?.["relay-tcp-reality"];
    const missingLinksReality =
      (Boolean(visionMat?.publicKeyB64) &&
        (!links || !links.includes(`pbk=${encodeURIComponent(visionMat!.publicKeyB64)}`))) ||
      (!input.config.adoption &&
        process.env.RELAY_E2E_LOCAL_XRAY !== "1" &&
        input.config.relayE2eDockerMode !== true &&
        Boolean(tcpRelMat?.publicKeyB64) &&
        (!links || !links.includes(`pbk=${encodeURIComponent(tcpRelMat!.publicKeyB64)}`)));
    let missingSingboxReality = false;
    if (visionMat?.publicKeyB64 && singText) {
      try {
        const sb = JSON.parse(singText) as {
          outbounds?: { tag?: string; tls?: { reality?: { public_key?: string } } }[];
        };
        const sv = sb.outbounds?.find((o) => o.tag === "vision");
        if (sv?.tls?.reality?.public_key !== visionMat.publicKeyB64) {
          missingSingboxReality = true;
        }
      } catch {
        missingSingboxReality = true;
      }
    }
    let missingClashReality = false;
    if (visionMat?.publicKeyB64 && clashText) {
      try {
        const cd = JSON.parse(clashText) as {
          proxies?: { type?: string; "reality-opts"?: { "public-key"?: string } }[];
        };
        const cv = cd.proxies?.find((p) => p.type === "vless");
        if (cv?.["reality-opts"]?.["public-key"] !== visionMat.publicKeyB64) {
          missingClashReality = true;
        }
      } catch {
        missingClashReality = true;
      }
    }

    const expectedTls = resolveSidecarTls(input.config);
    const needsXray = subscriberArtifactNeedsRebuild(xrayText, "xray");
    const needsSingbox = subscriberArtifactNeedsRebuild(singText, "singbox", expectedTls) || missingSingboxReality;
    const tlsFlagMismatch =
      !input.config.adoption &&
      Boolean(links) &&
      (expectedTls.verified
        ? links.includes("insecure=1") ||
          links.includes("allow_insecure=1") ||
          (links.includes("hysteria2://") && !links.includes(`sni=${encodeURIComponent(expectedTls.hy2Sni)}`)) ||
          (links.includes("tuic://") && !links.includes(`sni=${encodeURIComponent(expectedTls.tuicSni)}`))
        : (links.includes("hysteria2://") && !links.includes("insecure=1")) ||
          (links.includes("tuic://") && !links.includes("allow_insecure=1")));
    // Legacy rows (pre profile naming, pre Reality key backfill, or mismatched TLS flags): rebuild and persist.
    const legacyLinks = (Boolean(links) && shareLinksLackNames(links)) || missingLinksReality || tlsFlagMismatch;
    const legacyClash = clashConfigLooksLegacy(clashText, !expectedTls.verified) || missingClashReality;
    let rebuiltLinksB64: string | null = null;
    if (!links || needsXray || needsSingbox || legacyLinks || legacyClash) {
      const built = enrichRelaySubscriberArtifacts(
        input.config,
        input.secrets,
        { displayName: row.display_name, token: row.token },
        buildRelaySubscriberArtifacts(input.config, input.secrets, {
          displayName: row.display_name,
          token: row.token,
          amneziawgConfig: awg ?? undefined,
          entryRouting: chainRouting.entry,
        }),
        { db: input.db, pairId: input.relayPairId },
      );
      if (!links || legacyLinks) {
        links = decodeLinksB64(built.linksB64Lines);
        rebuiltLinksB64 = built.linksB64Lines;
      }
      if (needsXray) xrayText = JSON.stringify(built.xray, null, 2);
      if (needsSingbox) singText = JSON.stringify(built.singbox, null, 2);
      if ((!clashText || legacyClash) && built.clash) clashText = JSON.stringify(built.clash, null, 2);
      if (
        input.persistSubscriberArtifacts !== false &&
        (legacyLinks || legacyClash || needsXray || needsSingbox)
      ) {
        updateRelaySubscriberArtifactsByPairAndToken(input.db, input.relayPairId, row.token, {
          linksB64Lines: rebuiltLinksB64 ?? row.linksB64 ?? built.linksB64Lines,
          xrayJson: xrayText || "{}",
          singboxJson: singText || "{}",
          clashJson: clashText || null,
        });
      }
      if (!awg && built.amneziawgConfig) awg = built.amneziawgConfig;
    }
    const skipAdoptedSubsTree = input.config.adoption?.skipExitSubsPipeline === true;
    const liveMeta = skipAdoptedSubsTree
      ? null
      : trafficFromHostMeta(input.onHostFiles, base);
    const bundle = buildUserSubscriptionBundle(
      {
        name: row.display_name,
        token: row.token,
        upload: liveMeta?.upload ?? row.traffic_upload ?? 0,
        download: liveMeta?.download ?? row.traffic_download ?? 0,
        total: liveMeta?.total ?? row.traffic_total ?? 0,
        expire: liveMeta?.expire ?? row.traffic_expire ?? 0,
        subTxtBody: rebuiltLinksB64 ?? row.linksB64 ?? encodeSubTxtBody(links),
        xray: JSON.parse(xrayText || "{}") as Record<string, unknown>,
        singbox: JSON.parse(singText || "{}") as Record<string, unknown>,
        clash: clashText ? (JSON.parse(clashText) as Record<string, unknown>) : undefined,
      },
      { entryRouting: chainRouting.entry },
    );
    files[`${base}/sub.txt`] = bundle["sub.txt"] + "\n";
    files[`${base}/meta.json`] = bundle["meta.json"] + "\n";
    files[`${base}/singbox.json`] = bundle["singbox.json"] + "\n";
    if (bundle["clash.yaml"]) files[`${base}/clash.yaml`] = bundle["clash.yaml"] + "\n";
    if (!awg) {
      const client = await generateAwgClientMaterial();
      const clientIp = `10.8.0.${Math.min(200, 2 + users.length)}`;
      awg = renderAmneziaWgClientConf({
        clientPrivateKeyB64: client.clientPrivateKeyB64,
        serverPublicKeyB64: awgKeys.serverPublicKeyB64,
        clientAddressCidr: `${clientIp}/32`,
        dns: "1.1.1.1",
        serverEndpoint: awgEndpoint,
      });
    }

    files[`${base}/links.txt`] = links.endsWith("\n") ? links : links + (links ? "\n" : "");
    const xrayDoc = JSON.parse(xrayText || "{}") as Record<string, unknown>;
    files[`${base}/xray.json`] = `${JSON.stringify([xrayDoc], null, 2)}\n`;
    files[`${base}/sing-box.json`] = singText + (singText.endsWith("\n") ? "" : "\n");
    if (clashText) files[`${base}/clash.yaml`] = clashText + (clashText.endsWith("\n") ? "" : "\n");
    if (awg) files[`${base}/amneziawg.conf`] = awg + (awg.endsWith("\n") ? "" : "\n");
  }

  const subsUsersJson = renderExitSubsUsersJson(input.config, users);
  files["/root/vpn-subs/subs-users.json"] = subsUsersJson;
  if (input.renderCtx) {
    files[`/root/vpn-subs/${input.renderCtx.pairNs}/subs-users.json`] = subsUsersJson;
  }
  return files;
}