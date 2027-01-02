import { createHash } from "crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  DEFAULT_TEST_MASTER_KEY,
  prepareProtectedDb,
  seedRelaySubscriber,
} from "../testHelpers/protectedSeed";
import { attachFieldCodec } from "../db/fieldCodec";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import {
  buildConversionDryRun,
  commitConversion,
  rollbackConversion,
  stageConversionApply,
  switchConversionSubscription,
  runConversionCleanup,
  type ConversionRow,
} from "./legacyConversion/service";
import {
  expandNginxIncludesForParse,
  parseLegacyTier2NginxForReuse,
  sampleLegacyTier2NginxConf,
} from "./legacyConversion/legacyTier2VhostParse";
import {
  backboneTlsLadderOpts,
  shouldSkipIsolatedBackboneTlsProvision,
} from "./xrayTieredBackbone/isolatedBackboneTls";
import { mergeConfigAfterStageApply as mergeAfterStage } from "./legacyConversion/conversionConfig";
import { legacyTieredDefaultBusyKeys } from "./legacyConversion/busyPorts";
import { planPortsForPair } from "./portAllocator";
import { assertScopedCleanupUnitsSafe, LEGACY_CONVERSION_EXIT_UNITS } from "./legacyConversion/scopedCleanup";
import { buildExitRelayApplyPhases } from "./applyPhases";
import { buildRelayRenderContext } from "./relayRenderContext";
import { renderXrayTieredExitFiles } from "./xrayTieredBackbone/renderBundle";
import { pairStaysLegacyOnApply } from "./isolatedRelay";
import { HY2_PORT, HY2B_PORT, TUIC_PORT, VISION_PORT, XHTTP_REALITY_PORT } from "./relayProfilePorts";
import { buildRelayRollbackScript } from "./relayRollback";
import { needsSidecarCertPin, renderSidecarCertPinScript } from "./sidecarCertPin";
import { renderIsolatedBackboneTlsProvisionScript } from "./xrayTieredBackbone/isolatedBackboneTls";
import { resolveTier2TlsPlan } from "./xrayTieredBackbone/tier2Domain";
import { resolvePairEffectiveBackboneMode } from "./resolvePairBackboneMode";
import { usesXrayTieredBackbone } from "./xrayTieredBackbone/transport";
import { renderReenableLegacyUnitsShell, renderStopIsolatedConversionStackShell } from "./legacyConversion/scopedCleanup";
import { backboneNamespace, pairNamespace } from "./isolation";
import {
  TIER2_XHTTP_INTERNAL_PORT,
  TIER2_XHTTP_TLS_PORT,
} from "./xrayTieredBackbone/constants";
import {
  LEGACY_EXIT_XRAY_UNIT,
  legacyExitXrayBackupPath,
  renderFinalizeTier2HandoverBackupScript,
  STALE_LEGACY_EXIT_XRAY_DECOY_PATH,
  stripTier2InboundFromLegacyExitXrayJson,
  tier2NginxProbeLooksLikeNginxErrorPage,
} from "./legacyConversion/tier2PortHandover";
import {
  deadLegacyListenerPortsAfterSwitch,
  diffSubscriptionLinkLines,
} from "./legacyConversion/subscriptionLinkDiff";
import {
  applyLegacyTier2PortPins,
  conversionStageScriptsTouchNginx,
  conversionTier2LadderEnabled,
  persistLegacyTier2PortPinsInDb,
  remoteScriptTouchesNginx,
} from "./legacyConversion/tier2Reuse";
import { buildRelaySubscriberArtifacts } from "./relayExitSubscriptionBuild";
import { buildCdnVlessShareLink } from "./cdnFallback/subscription";
import { normalizeVlessUuid } from "./relayPanelClientMerge";
import { relayProfileName } from "./relayProfileNames";
import { enrichRelaySubscriberArtifacts } from "./relaySubscriberRealityEnrich";
import { loadChainRoutingForRelayPair } from "./chainRoutingCompile";
import { relayPairConfigSchema } from "./types";
import { writeRelayPairConfigOnly } from "./cdnFallback/routePersist";
import { buildRelayRenderedDesiredFiles } from "./relayDesiredState";
import { mockRemoteFetchStdout, mockSidecarReloadExecResponse } from "./relayRemoteMock";
import { refreshRelaySubscriberArtifactsInDb } from "./relaySubscriberSync";
import { backboneLinkKey, backboneNamespace } from "./isolation";
import { ensureRelayPairPortsOnApply, renderExitPortProbeScript } from "./relayPairPortsPreApply";
import { resolveIsolatedPaths } from "./isolation";
import { seedVpnUser } from "../testHelpers/protectedSeed";
import { renderUnifiedUserSubscription } from "../users/unifiedSubscription";
import { withIsolatedAllocationForApply } from "./legacyConversion/conversionConfig";
import type { PairAllocatedPorts } from "./pairAllocatedPortsSchema";
import {
  RELAY_SUBSCRIBER_AMNEZIA_FIELD,
  RELAY_SUBSCRIBER_CLASH_FIELD,
  RELAY_SUBSCRIBER_LINKS_FIELD,
  RELAY_SUBSCRIBER_SINGBOX_FIELD,
  RELAY_SUBSCRIBER_XRAY_FIELD,
  getRelaySubscriberRowById,
} from "../db/relaySubscriberSecrets";

function legacyPairFixture(): {
  db: Database;
  row: ConversionRow;
  masterKey: Uint8Array;
} {
  const db = new Database(":memory:");
  prepareProtectedDb(db);
  db.run(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, panel_hostname)
     VALUES ('entry-e2e', '203.0.113.10', 22, 'root', X'', X'', '203.0.113.10')`,
  );
  db.run(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, panel_hostname)
     VALUES ('exit-e2e', '203.0.113.11', 22, 'root', X'', X'', '203.0.113.11')`,
  );
  const entryId = db.query<{ id: number }, []>("SELECT id FROM vpn_profiles WHERE label = 'entry-e2e'").get()!
    .id;
  const exitId = db.query<{ id: number }, []>("SELECT id FROM vpn_profiles WHERE label = 'exit-e2e'").get()!.id;
  const config = withDefaultRelayConfig({
    name: "legacy-conv",
    entryAddresses: { ipv4: "203.0.113.10" },
    exitAddresses: { ipv4: "203.0.113.11", tlsName: "exit.example.test" },
    cdnFallback: {
      enabled: false,
    },
  });
  db.run(
    `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, last_apply_at)
     VALUES (1, 'legacy-conv', ?, ?, ?, '2020-01-01T00:00:00Z')`,
    [entryId, exitId, JSON.stringify(config)],
  );
  const masterKey = DEFAULT_TEST_MASTER_KEY;
  return {
    db,
    row: db
      .query<ConversionRow, [number]>(
        `SELECT id, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, last_apply_at
         FROM relay_pairs WHERE id = 1`,
      )
      .get(1)!,
    masterKey,
  };
}

async function seedProfileSsh(db: Database, masterKey: Uint8Array) {
  const sshEnc = await encryptVpnPassword(masterKey, "pw");
  db.run(
    `UPDATE vpn_profiles SET ssh_password_ciphertext = ?, ssh_password_nonce = ? WHERE label IN ('entry-e2e', 'exit-e2e')`,
    [sshEnc.ciphertext, sshEnc.nonce],
  );
}

async function seedSecrets(db: Database, masterKey: Uint8Array) {
  const secrets = await generateRelayPairSecrets();
  const enc = await encryptRelaySecrets(masterKey, secrets);
  db.run(`UPDATE relay_pairs SET secrets_ciphertext = ?, secrets_nonce = ? WHERE id = 1`, [
    enc.ciphertext,
    enc.nonce,
  ]);
  return secrets;
}

function unifiedSubscriptionFingerprint(
  db: Database,
  row: ConversionRow,
  config: ReturnType<typeof relayPairConfigSchema.parse>,
  secrets: Awaited<ReturnType<typeof generateRelayPairSecrets>>,
): string {
  const entryRouting = loadChainRoutingForRelayPair(db, row.id).entry;
  const subs = db
    .query<{ id: number; display_name: string; token: string }, [number]>(
      `SELECT id, display_name, token FROM relay_subscribers WHERE relay_pair_id = ? ORDER BY id`,
    )
    .all(row.id);
  const parts: string[] = [];
  for (const sub of subs) {
    const built = enrichRelaySubscriberArtifacts(
      config,
      secrets,
      { displayName: sub.display_name, token: sub.token },
      buildRelaySubscriberArtifacts(config, secrets, {
        displayName: sub.display_name,
        token: sub.token,
        entryRouting,
      }),
    );
    parts.push(JSON.stringify(built.bundle));
  }
  return parts.join("\n---\n");
}

function tier2NginxFetchStdout(body: string, path = "/etc/vpn-relay/tier2-nginx.conf"): string {
  const bytes = Buffer.byteLength(body, "utf8");
  return `___FILE___${path}___\n___BYTES___${bytes}___\n${body}\n___END___\n___FETCH_DONE___\n`;
}

function sampleLegacyExitXrayJson(): string {
  return `${JSON.stringify(
    {
      inbounds: [
        { tag: "tier2-xhttp-in", listen: "127.0.0.1", port: TIER2_XHTTP_INTERNAL_PORT },
        { tag: "tier1-in", listen: "0.0.0.0", port: 24789 },
      ],
    },
    null,
    2,
  )}\n`;
}

const LIVE_LEGACY_XRAY_CFG = "/etc/vpn-relay/backbone.json";

type HandoverSimState = {
  bbNs: string;
  legacyMainPid: number;
  isolatedMainPid: number;
  listenerPid: number;
  backupExists: boolean;
  liveJson: string;
  /** When set, record-mode nginx probe fails (curl/HTTP rejection). */
  nginxRecordHttpCode?: number;
  nginxRecordBodyB64?: string;
  nginxRecordHeaderLine?: string;
  /** When true, verify-mode nginx probe fails (baseline mismatch). */
  nginxVerifyFail?: boolean;
  subscriptionApplyScriptCount: number;
};

/** Healthy legacy xray XHTTP via nginx tier2 vhost (Pair-1 exit observation). */
const DEFAULT_NGINX_BASELINE = {
  httpCode: 404,
  bodyB64: "",
  headerLine: "",
} as const;

function createHandoverSim(bbNs = "bb-1-2"): HandoverSimState {
  return {
    bbNs,
    legacyMainPid: 912,
    isolatedMainPid: 0,
    listenerPid: 912,
    backupExists: false,
    liveJson: sampleLegacyExitXrayJson(),
    subscriptionApplyScriptCount: 0,
  };
}

function probeStdoutFromSim(sim: HandoverSimState): string {
  const pid = sim.listenerPid;
  const line =
    pid > 0
      ? `LISTEN 0 128 127.0.0.1:${TIER2_XHTTP_INTERNAL_PORT} users:(("xray",pid=${pid},fd=8))`
      : "";
  let owner: string = "free";
  if (pid > 0) {
    if (pid === sim.legacyMainPid) owner = "legacy";
    else if (sim.isolatedMainPid > 0 && pid === sim.isolatedMainPid) owner = "isolated";
    else owner = "foreign";
  }
  return [
    `TIER2_SS_LINE=${line}`,
    `TIER2_LISTENER_PID=${pid > 0 ? pid : ""}`,
    `TIER2_LEGACY_MAINPID=${sim.legacyMainPid}`,
    `TIER2_ISOLATED_MAINPIDS=${sim.isolatedMainPid > 0 ? ` ${sim.isolatedMainPid}` : ""}`,
    `TIER2_PORT_OWNER=${owner}`,
  ].join("\n");
}

function tryHandoverSshMock(script: string, sim: HandoverSimState): { code: number; stdout: string; stderr: string } | null {
  if (
    script.includes("legacy-exit-xray-pre-tier2-strip") &&
    script.includes("cat ") &&
    !script.includes("cat >") &&
    !script.includes("verify_legacy_tier_ports")
  ) {
    if (!sim.backupExists) {
      return { code: 1, stdout: "", stderr: "backup missing" };
    }
    return { code: 0, stdout: sampleLegacyExitXrayJson(), stderr: "" };
  }
  if (script.includes("XRAY_EXIT_CFG") && script.includes(".xray-tier2-strip")) {
    sim.liveJson = stripTier2InboundFromLegacyExitXrayJson(sim.liveJson);
    sim.listenerPid = 0;
    sim.backupExists = true;
    return { code: 0, stdout: "", stderr: "" };
  }
  if (
    script.includes("verify_legacy_tier_ports") &&
    script.includes("legacy-exit-xray-pre-tier2-strip")
  ) {
    if (!sim.backupExists) {
      return { code: 1, stdout: "", stderr: "legacy tier2 handover backup missing" };
    }
    sim.liveJson = sampleLegacyExitXrayJson();
    sim.isolatedMainPid = 0;
    sim.listenerPid = sim.legacyMainPid;
    return { code: 0, stdout: "", stderr: "" };
  }
  if (script.includes(".xray-tier2-restore")) {
    if (!sim.backupExists) {
      return { code: 1, stdout: "", stderr: "legacy tier2 handover backup missing" };
    }
    sim.liveJson = sampleLegacyExitXrayJson();
    sim.isolatedMainPid = 0;
    sim.listenerPid = sim.legacyMainPid;
    return { code: 0, stdout: "", stderr: "" };
  }
  if (
    script.includes("TIER2_PORT_OWNER=") ||
    (script.includes("ss -H") && script.includes(`${TIER2_XHTTP_INTERNAL_PORT}`) && !script.includes(".xray-tier2-restore"))
  ) {
    if (script.includes("RELAY_E2E_INJECT_FAIL_PHASE=")) {
      return { code: 1, stdout: "", stderr: "injected phase failure" };
    }
    return { code: 0, stdout: `${probeStdoutFromSim(sim)}\n`, stderr: "" };
  }
  if (script.includes("LEGACY_XRAY_CONFIG_PATH=$cfg") || script.includes("LEGACY_XRAY_CONFIG_ERR=")) {
    return { code: 0, stdout: `LEGACY_XRAY_CONFIG_PATH=${LIVE_LEGACY_XRAY_CFG}\n`, stderr: "" };
  }
  if (script.includes("systemctl show") && script.includes("MainPID")) {
    if (script.includes(`vpn-backbone-xray-exit-${sim.bbNs}`)) {
      return { code: 0, stdout: `${sim.isolatedMainPid || 0}\n`, stderr: "" };
    }
    if (script.includes(LEGACY_EXIT_XRAY_UNIT) && !script.includes(`-${sim.bbNs}`)) {
      return { code: 0, stdout: `${sim.legacyMainPid}\n`, stderr: "" };
    }
  }
  if (script.includes(LIVE_LEGACY_XRAY_CFG) && script.includes("cat ") && !script.includes("cat >")) {
    return { code: 0, stdout: sim.liveJson, stderr: "" };
  }
  if (script.includes(STALE_LEGACY_EXIT_XRAY_DECOY_PATH) && script.includes("cat ")) {
    return { code: 1, stdout: "", stderr: "decoy must not be read" };
  }
  if (script.includes("legacy tier2 handover backup missing")) {
    if (!sim.backupExists) {
      return { code: 1, stdout: "", stderr: "legacy tier2 handover backup missing" };
    }
    return { code: 0, stdout: "", stderr: "" };
  }
  if (script.includes("tier2 internal port") && script.includes("still in use after stopping isolated")) {
    return { code: 0, stdout: "", stderr: "" };
  }
  if (/vpn-backbone-xray-exit-bb-/.test(script) && script.includes("systemctl restart")) {
    sim.isolatedMainPid = 13001;
    sim.listenerPid = 13001;
  }
  if (
    script.includes("systemctl restart") &&
    script.includes(LEGACY_EXIT_XRAY_UNIT) &&
    !script.includes("vpn-backbone-xray-exit-bb-") &&
    !script.includes(".xray-tier2-strip") &&
    !script.includes(".xray-tier2-restore")
  ) {
    if (sim.liveJson.includes("tier2-xhttp-in")) {
      sim.listenerPid = sim.legacyMainPid;
    } else {
      sim.listenerPid = 0;
    }
    return { code: 0, stdout: "", stderr: "" };
  }
  if (script.includes("TIER2_PROBE_CODE") || (script.includes("curl -k") && script.includes(`${TIER2_XHTTP_TLS_PORT}`))) {
    const isVerify = script.includes("does not match baseline");
    if (isVerify) {
      if (sim.nginxVerifyFail) {
        return {
          code: 1,
          stdout: "",
          stderr: "tier2 nginx probe: response body prefix does not match baseline",
        };
      }
      const httpCode = script.match(/\[ "\$code" != "(\d+)" \]/)?.[1] ?? `${DEFAULT_NGINX_BASELINE.httpCode}`;
      const bodyB64 =
        script.match(/\[ "\$body_b64" != "([^"]*)" \]/)?.[1] ?? DEFAULT_NGINX_BASELINE.bodyB64;
      const headerLine =
        script.match(/\[ "\$hdr_line" != "([^"]*)" \]/)?.[1] ?? DEFAULT_NGINX_BASELINE.headerLine;
      return {
        code: 0,
        stdout: `TIER2_PROBE_PATH='/cdn-cgi/trace'\nTIER2_PROBE_CODE=${httpCode}\nTIER2_PROBE_BODY_B64=${bodyB64}\nTIER2_PROBE_HDR=${headerLine}\n`,
        stderr: "",
      };
    }
    const recCode = sim.nginxRecordHttpCode ?? DEFAULT_NGINX_BASELINE.httpCode;
    const recBody = sim.nginxRecordBodyB64 ?? DEFAULT_NGINX_BASELINE.bodyB64;
    const recHdr = sim.nginxRecordHeaderLine ?? DEFAULT_NGINX_BASELINE.headerLine;
    if (
      recCode === 0 ||
      recCode >= 500 ||
      tier2NginxProbeLooksLikeNginxErrorPage(recBody, recHdr)
    ) {
      return {
        code: 1,
        stdout: `TIER2_PROBE_CODE=${recCode}\n`,
        stderr: "tier2 nginx record probe rejected",
      };
    }
    return {
      code: 0,
      stdout: `TIER2_PROBE_PATH='/cdn-cgi/trace'\nTIER2_PROBE_CODE=${recCode}\nTIER2_PROBE_BODY_B64=${recBody}\nTIER2_PROBE_HDR=${recHdr}\n`,
      stderr: "",
    };
  }
  if (script.includes("legacy-exit-xray-pre-tier2-strip") && script.includes("rm -f")) {
    sim.backupExists = false;
    return { code: 0, stdout: "", stderr: "" };
  }
  if (sim.isolatedMainPid === 0 && /vpn-backbone-xray-exit-[^.\s]+\.service/.test(script) && script.includes("systemctl restart")) {
    sim.isolatedMainPid = 13001;
    sim.listenerPid = 13001;
  }
  return null;
}

function mockRelaySshStdout(script: string, tier2NginxBody: string): string {
  const fetchPaths = [...script.matchAll(/echo "___FILE___([^"]+)___"/g)].map((m) => m[1]!);
  const lines: string[] = [];
  for (const p of fetchPaths) {
    if (p === "/etc/vpn-relay/tier2-nginx.conf") {
      const bytes = Buffer.byteLength(tier2NginxBody, "utf8");
      lines.push(`___FILE___${p}___`, `___BYTES___${bytes}___`, tier2NginxBody, "___END___");
    } else {
      lines.push(`___FILE___${p}___`, "___BYTES___0___", "___END___");
    }
  }
  const checked = [
    ...script.matchAll(/if \[ -f '([^']+)' \]/g),
    ...script.matchAll(/if \[ ! -f ([^\s]+) \]/g),
  ]
    .map((m) => m[1]!.replace(/^'|'$/g, ""))
    .filter((p) => !fetchPaths.includes(p));
  for (const p of checked) {
    lines.push(`___MISSING___${p}___`);
  }
  lines.push("___FETCH_DONE___");
  return `${lines.join("\n")}\n`;
}

function buildConversionSshMock(opts: {
  domain: string;
  scripts?: string[];
  handoverSim?: HandoverSimState;
  useLocalXrayApply?: boolean;
}): import("../vpn/sshExec").SshExecFn {
  const nginx = sampleLegacyTier2NginxConf(opts.domain);
  const handoverSim = opts.handoverSim ?? createHandoverSim();
  const useLocalXray = opts.useLocalXrayApply === true;
  return async (a: unknown, b?: { remoteScript: string }) => {
    const args = b ?? (a as { remoteScript: string });
    const script = args.remoteScript ?? "";
    opts.scripts?.push(script);
    const handover = tryHandoverSshMock(script, handoverSim);
    if (handover) return handover;
    const sidecarReload = mockSidecarReloadExecResponse(script, conversionSidecarUploads);
    if (sidecarReload) return sidecarReload;
    if (script.includes("owner.json")) {
      return { code: 0, stdout: "{}", stderr: "" };
    }
    if (script.includes("___META___")) {
      return { code: 0, stdout: "", stderr: "" };
    }
    if (script.includes("SIDECAR_CERT_SHA256=")) {
      return { code: 0, stdout: "SIDECAR_CERT_SHA256=abcd1234\n", stderr: "" };
    }
    if (script.includes("___FETCH_DONE___") && script.includes("echo \"___FILE___")) {
      return {
        code: 0,
        stdout: mockRemoteFetchStdout(script, { "/etc/vpn-relay/tier2-nginx.conf": nginx }),
        stderr: "",
      };
    }
    if (script.includes("___FILE___/etc/vpn-relay/tier2-nginx.conf")) {
      return { code: 0, stdout: tier2NginxFetchStdout(nginx), stderr: "" };
    }
    if (script.includes("___FILE___/etc/nginx/sites-enabled/backbone-tls")) {
      return {
        code: 0,
        stdout: `___MISSING___/etc/nginx/sites-enabled/backbone-tls___\n___FETCH_DONE___\n`,
        stderr: "",
      };
    }
    if (script.includes("for f in ") && script.includes("tier2-nginx.conf")) {
      return { code: 0, stdout: nginx, stderr: "" };
    }
    if (useLocalXray) {
      if (script.includes("RELAY_E2E_INJECT_FAIL_PHASE=")) {
        return { code: 1, stdout: "", stderr: "injected phase failure" };
      }
      if (
        script.includes("vpn-backbone-xray-exit-bb-") &&
        (script.includes("___FILE___") || script.includes("systemctl restart"))
      ) {
        handoverSim.subscriptionApplyScriptCount += 1;
      }
      if (handoverSim.backupExists && /vpn-backbone-xray-exit-bb-/.test(script)) {
        handoverSim.isolatedMainPid = 13001;
        handoverSim.listenerPid = 13001;
      }
      return { code: 0, stdout: mockRelaySshStdout(script, nginx), stderr: "" };
    }
    if (script.includes("ss -H")) {
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
}

const conversionSidecarUploads: Record<string, string> = {};

const recordConversionSftpUpload = async (
  _conn: unknown,
  files: { remotePath: string; content: string }[],
) => {
  for (const f of files) {
    conversionSidecarUploads[f.remotePath] = f.content;
  }
};

async function withRelayE2eLocalXray<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.RELAY_E2E_LOCAL_XRAY;
  process.env.RELAY_E2E_LOCAL_XRAY = "1";
  for (const k of Object.keys(conversionSidecarUploads)) delete conversionSidecarUploads[k];
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.RELAY_E2E_LOCAL_XRAY;
    else process.env.RELAY_E2E_LOCAL_XRAY = prev;
  }
}

function reloadRow(db: Database): ConversionRow {
  return db
    .query<ConversionRow, [number]>(
      `SELECT id, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, last_apply_at FROM relay_pairs WHERE id = 1`,
    )
    .get(1)!;
}

function hashConversionDbSlice(db: Database, pairId: number): string {
  const pair = db.query<Record<string, unknown>, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(pairId);
  if (!pair) throw new Error("pair not found");
  const entryProfileId = Number(pair.entry_profile_id);
  const exitProfileId = Number(pair.exit_profile_id);
  const bbKey = backboneLinkKey(entryProfileId, exitProfileId);
  const bbNs = backboneNamespace({
    pairId,
    entryProfileId,
    exitProfileId,
    shareBackbone: true,
  });
  const allocs = db
    .query<Record<string, unknown>, [number, string, string]>(
      `SELECT * FROM host_port_allocations
       WHERE relay_pair_id = ?
          OR backbone_link_key IN (?, ?)
       ORDER BY backbone_link_key, purpose, rowid`,
    )
    .all(pairId, bbKey, bbNs);
  return createHash("sha256").update(JSON.stringify({ pair, allocs })).digest("hex");
}

function subscriberStoredArtifacts(db: Database, subId: number) {
  const row = getRelaySubscriberRowById(db, subId)!;
  return {
    linksB64Lines: row[RELAY_SUBSCRIBER_LINKS_FIELD],
    xrayJson: row[RELAY_SUBSCRIBER_XRAY_FIELD],
    singboxJson: row[RELAY_SUBSCRIBER_SINGBOX_FIELD],
    clashJson: row[RELAY_SUBSCRIBER_CLASH_FIELD],
    amneziawgConfig: row[RELAY_SUBSCRIBER_AMNEZIA_FIELD] ?? null,
  };
}

function expectArtifactsEqual(
  actual: ReturnType<typeof subscriberStoredArtifacts>,
  expected: ReturnType<typeof subscriberStoredArtifacts>,
) {
  expect(actual.linksB64Lines).toBe(expected.linksB64Lines);
  expect(actual.xrayJson).toBe(expected.xrayJson);
  expect(actual.singboxJson).toBe(expected.singboxJson);
  expect(actual.clashJson).toBe(expected.clashJson);
  expect(actual.amneziawgConfig).toBe(expected.amneziawgConfig);
}

function plannedClientPorts(allocated: PairAllocatedPorts, panelSubHttpsPort: number): Set<number> {
  const ports = new Set<number>([panelSubHttpsPort]);
  for (const rec of Object.values(allocated.entry)) {
    if (rec.bindScope === "public") ports.add(rec.port);
  }
  return ports;
}

function numericPortsInShareLink(link: string): number[] {
  const found: number[] = [];
  for (const m of link.matchAll(/:(\d{2,5})(?=[/?#]|$)/g)) {
    found.push(Number(m[1]));
  }
  return found;
}

const LEGACY_CLIENT_PORTS = [HY2_PORT, HY2B_PORT, TUIC_PORT, VISION_PORT, XHTTP_REALITY_PORT];

describe("legacy conversion", () => {
  test("dry-run planner writes nothing to DB and avoids legacy listener ports", () => {
    const { db, row } = legacyPairFixture();
    const allocBefore = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM host_port_allocations WHERE relay_pair_id = 1")
      .get()!.n;
    const busy = {
      entry: legacyTieredDefaultBusyKeys("entry"),
      exit: legacyTieredDefaultBusyKeys("exit"),
    };
    const plan = planPortsForPair(db, {
      pairId: row.id,
      entryProfileId: row.entry_profile_id,
      exitProfileId: row.exit_profile_id,
      shareBackbone: true,
      externallyBusy: busy,
      cdnFallbackEnabled: false,
    });
    const allocAfter = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM host_port_allocations WHERE relay_pair_id = 1")
      .get()!.n;
    expect(allocAfter).toBe(allocBefore);
    expect(plan.entry.hy2?.port).not.toBe(HY2_PORT);
    expect(busy.entry.has(`udp:${HY2_PORT}`)).toBe(true);
  });

  test("commit persists allocation without colliding on legacy port 25443", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    await seedSecrets(db, masterKey);
    const next = await commitConversion({ db, masterKey, row });
    expect(next.legacyConversion?.state).toBe("committed");
    expect(next.allocatedPorts).toBeUndefined();
    expect(next.legacyConversion?.pendingAllocatedPorts?.entry.hy2?.port).not.toBe(HY2_PORT);
    expect(pairStaysLegacyOnApply(withDefaultRelayConfig({ name: "other" }), "2020-01-01")).toBe(true);
    const rowAfter = reloadRow(db);
    await rollbackConversion({ db, masterKey, row: rowAfter });
    const restored = JSON.parse(
      db.query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = 1").get(1)!
        .config_json,
    );
    expect(restored.allocatedPorts).toBeUndefined();
    expect(restored.legacyConversion).toBeUndefined();
  });

  test("unified subscription is unchanged after commit and after stage metadata merge", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    const secrets = await seedSecrets(db, masterKey);
    seedRelaySubscriber(db, { relayPairId: 1, displayName: "alice", token: "tok-a" });
    const baselineConfig = relayPairConfigSchema.parse(JSON.parse(row.config_json));
    const before = unifiedSubscriptionFingerprint(db, row, baselineConfig, secrets);
    await commitConversion({ db, masterKey, row });
    const afterCommit = reloadRow(db);
    const committedCfg = relayPairConfigSchema.parse(JSON.parse(afterCommit.config_json));
    const afterCommitSub = unifiedSubscriptionFingerprint(db, afterCommit, committedCfg, secrets);
    expect(afterCommitSub).toBe(before);

    const withApplySideEffects = {
      ...committedCfg,
      backboneTls: {
        domain: "exit.example.test",
        available: true,
        checkedAt: new Date().toISOString(),
      },
      sidecarCertSha256: "a".repeat(64),
    };
    await writeRelayPairConfigOnly(db, 1, withApplySideEffects);
    const staged = mergeAfterStage(
      relayPairConfigSchema.parse(
        JSON.parse(
          db.query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = 1").get(1)!
            .config_json,
        ),
      ),
      { stagedAt: new Date().toISOString(), stageBackupStamp: "stamp-1" },
    );
    await writeRelayPairConfigOnly(db, 1, staged);
    const afterStageSub = unifiedSubscriptionFingerprint(db, reloadRow(db), staged, secrets);
    expect(afterStageSub).toBe(before);
  });

  test("tier2 port pins are stored in host_port_allocations on commit", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    await seedSecrets(db, masterKey);
    await commitConversion({ db, masterKey, row });
    const pins = db
      .query<{ purpose: string; port: number }, []>(
        `SELECT purpose, port FROM host_port_allocations WHERE purpose LIKE 'bb_tier2%' ORDER BY purpose`,
      )
      .all();
    expect(pins.find((p) => p.purpose === "bb_tier2_xhttp_tls")?.port).toBe(TIER2_XHTTP_TLS_PORT);
    expect(pins.find((p) => p.purpose === "bb_tier2_xhttp_internal")?.port).toBe(TIER2_XHTTP_INTERNAL_PORT);
  });

  test("merge after stage keeps backboneTls from apply and does not drop pending pins", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    await seedSecrets(db, masterKey);
    await commitConversion({ db, masterKey, row });
    const committed = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    const simulatedApplyRow = {
      ...committed,
      backboneTls: {
        domain: "exit.example.test",
        available: true,
        checkedAt: "2026-01-01T00:00:00.000Z",
      },
      sidecarCertSha256: "b".repeat(64),
      allocatedPorts: committed.legacyConversion?.pendingAllocatedPorts,
    };
    const merged = mergeAfterStage(simulatedApplyRow, {
      stagedAt: "2026-01-02T00:00:00.000Z",
      stageBackupStamp: "backup-1",
    });
    expect(merged.backboneTls?.available).toBe(true);
    expect(merged.sidecarCertSha256).toBe("b".repeat(64));
    expect(merged.allocatedPorts).toBeUndefined();
    expect(merged.legacyConversion?.state).toBe("staged");
    expect(merged.legacyConversion?.pendingAllocatedPorts?.entry.bb_tier2_xhttp_tls?.port).toBe(
      TIER2_XHTTP_TLS_PORT,
    );
    persistLegacyTier2PortPinsInDb(db, 1, row.entry_profile_id, row.exit_profile_id);
    const tier2 = db
      .query<{ port: number }, []>(
        `SELECT port FROM host_port_allocations WHERE purpose = 'bb_tier2_xhttp_tls' LIMIT 1`,
      )
      .get();
    expect(tier2?.port).toBe(TIER2_XHTTP_TLS_PORT);
  });

  test("dry-run subscription preview uses planned ports and leaves DB unchanged", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    const secrets = await seedSecrets(db, masterKey);
    const freshRow = reloadRow(db);
    seedRelaySubscriber(db, { relayPairId: 1, displayName: "dry-alice", token: "tok-dry" });
    const dbHashBefore = hashConversionDbSlice(db, 1);
    const baseline = relayPairConfigSchema.parse(JSON.parse(freshRow.config_json));
    const preview = await buildConversionDryRun({ db, masterKey, row: freshRow });
    expect(hashConversionDbSlice(db, 1)).toBe(dbHashBefore);
    expect(preview.unitsToStart.entry.length).toBeGreaterThan(0);
    expect(preview.unitsToStart.exit.length).toBeGreaterThan(0);
    const bbNs = backboneLinkKey(row.entry_profile_id, row.exit_profile_id);
    const allUnits = [...preview.unitsToStart.entry, ...preview.unitsToStart.exit];
    for (const unit of allUnits.filter((u) => u.includes("backbone"))) {
      expect(unit).toContain(bbNs);
      expect(unit).not.toContain("bb-0-0");
    }
    const renderConfig = withIsolatedAllocationForApply({
      ...baseline,
      shareBackbone: true,
      legacyConversion: {
        state: "committed",
        reuseLegacyTier2Vhost: true,
        committedAt: new Date().toISOString(),
        pendingAllocatedPorts: preview.allocatedPorts,
        legacySnapshot: structuredClone(baseline) as Record<string, unknown>,
      },
    });
    const rendered = await buildRelayRenderedDesiredFiles({
      db,
      relayPairId: row.id,
      config: renderConfig,
      secrets,
    });
    expect([...preview.paths.exitWouldWrite].sort()).toEqual(Object.keys(rendered.exitDesired).sort());
    expect([...preview.paths.entryWouldWrite].sort()).toEqual(Object.keys(rendered.entryDesired).sort());
    const panelSubPort = baseline.reserved?.subscriptionHttpsPort ?? 8443;
    const allowedPorts = plannedClientPorts(preview.allocatedPorts, panelSubPort);
    const allPreviewLinks = preview.subscriptionLinks.flatMap((s) => s.links);
    expect(allPreviewLinks.length).toBeGreaterThan(0);
    for (const link of allPreviewLinks) {
      for (const port of numericPortsInShareLink(link)) {
        expect(allowedPorts.has(port)).toBe(true);
        expect(LEGACY_CLIENT_PORTS.includes(port)).toBe(false);
      }
    }
    expect(allPreviewLinks.some((l) => l.includes(`:${preview.allocatedPorts.entry.hy2?.port}`))).toBe(true);
    expect(allPreviewLinks.some((l) => l.includes(`:${preview.allocatedPorts.entry.tuic?.port}`))).toBe(true);
  });

  test("converted pair exit stage scripts include TLS pin and rollback but touch no nginx", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    const secrets = await seedSecrets(db, masterKey);
    const dryBeforeCommit = await buildConversionDryRun({ db, masterKey, row: reloadRow(db) });
    expect(dryBeforeCommit.exitNginxWouldChange).toBe(false);
    await commitConversion({ db, masterKey, row });
    const cfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    const renderCfg = {
      ...cfg,
      shareBackbone: true,
      allocatedPorts: cfg.legacyConversion!.pendingAllocatedPorts!,
    };
    const renderCtx = buildRelayRenderContext({
      pairId: 1,
      entryProfileId: row.entry_profile_id,
      exitProfileId: row.exit_profile_id,
      config: renderCfg,
    });
    const exitFiles = renderXrayTieredExitFiles(renderCfg, secrets, renderCtx, { effectiveBackboneMode: "censored" });
    expect(Object.keys(exitFiles).some((p) => p.includes("nginx"))).toBe(false);
    const exitChanged = new Set(Object.keys(exitFiles));
    const phases = buildExitRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [],
      config: renderCfg,
      renderCtx,
      conversionParallelStage: true,
      xrayTieredBackbone: true,
      changedPaths: exitChanged,
      desiredPaths: exitChanged,
    });
    const scripts = phases.map((p) => p.script);
    const tier2Plan = resolveTier2TlsPlan(renderCfg, renderCtx);
    if (tier2Plan) {
      scripts.push(
        renderIsolatedBackboneTlsProvisionScript(tier2Plan, renderCfg, renderCtx, {
          effectiveBackboneMode: resolvePairEffectiveBackboneMode(
            db,
            row.entry_profile_id,
            row.exit_profile_id,
            renderCfg,
          ),
        }),
      );
    }
    if (needsSidecarCertPin(renderCfg)) {
      scripts.push(renderSidecarCertPinScript(renderCfg, renderCtx, secrets));
    }
    scripts.push(
      buildRelayRollbackScript("t", "exit", renderCfg, secrets, {
        changedPaths: exitChanged,
        xrayTieredBackbone: usesXrayTieredBackbone(renderCfg),
        renderCtx,
        conversionParallelStage: true,
      }),
    );
    expect(phases.some((p) => p.id === "nginx_validate_reload")).toBe(false);
    expect(conversionStageScriptsTouchNginx(scripts)).toBe(false);
  });

  test("illegal conversion transitions are rejected", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    await seedSecrets(db, masterKey);
    const fakeSsh = async () => ({ code: 0, stdout: "", stderr: "" });
    await expect(
      stageConversionApply({ db, masterKey, row, sshExec: fakeSsh as never }),
    ).rejects.toThrow(/stage apply not allowed/);
    await commitConversion({ db, masterKey, row });
    await expect(switchConversionSubscription({ db, masterKey, row: reloadRow(db) })).rejects.toThrow(
      /subscription switch not allowed/,
    );
  });

  test("rollback from committed releases DB allocation without SSH", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    await seedSecrets(db, masterKey);
    await commitConversion({ db, masterKey, row });
    expect(
      db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM host_port_allocations WHERE relay_pair_id = 1").get(1)!
        .n,
    ).toBeGreaterThan(0);
    await rollbackConversion({ db, masterKey, row: reloadRow(db) });
    expect(
      db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM host_port_allocations WHERE relay_pair_id = 1").get(1)!
        .n,
    ).toBe(0);
  });

  test("rollback from staged runs isolated stop scripts on both hosts", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    const secrets = await seedSecrets(db, masterKey);
    await seedProfileSsh(db, masterKey);
    const subId = seedRelaySubscriber(db, { relayPairId: 1, displayName: "staged-rollback", token: "tok-staged" });
    const preCfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    refreshRelaySubscriberArtifactsInDb({
      db,
      relayPairId: 1,
      subId,
      config: preCfg,
      secrets,
    });
    const preCommitLinks = getRelaySubscriberRowById(db, subId)![RELAY_SUBSCRIBER_LINKS_FIELD];
    await commitConversion({ db, masterKey, row: reloadRow(db) });
    const legacySnapshot = relayPairConfigSchema.parse(
      relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json)).legacyConversion!.legacySnapshot,
    );
    const staged = mergeAfterStage(relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json)), {
      stagedAt: new Date().toISOString(),
      stageBackupStamp: "s1",
    });
    await writeRelayPairConfigOnly(db, 1, staged);
    const scripts: string[] = [];
    const sshExec = async (args: { remoteScript: string }) => {
      scripts.push(args.remoteScript);
      return { code: 0, stdout: "", stderr: "" };
    };
    const bbNs = backboneNamespace({
      pairId: 1,
      entryProfileId: row.entry_profile_id,
      exitProfileId: row.exit_profile_id,
      shareBackbone: true,
    });
    const pairNs = pairNamespace(1);
    const expectedStop = renderStopIsolatedConversionStackShell(bbNs, pairNs);
    await rollbackConversion({ db, masterKey, row: reloadRow(db), sshExec: sshExec as never });
    expect(scripts.length).toBe(2);
    expect(scripts[0]).toBe(expectedStop);
    expect(scripts[1]).toBe(expectedStop);
    const restoredJson = db.query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = 1").get(1)!
      .config_json;
    expect(relayPairConfigSchema.parse(JSON.parse(restoredJson))).toEqual(legacySnapshot);
    expect(getRelaySubscriberRowById(db, subId)![RELAY_SUBSCRIBER_LINKS_FIELD]).toBe(preCommitLinks);
    const restored = relayPairConfigSchema.parse(JSON.parse(restoredJson));
    expect(restored.legacyConversion).toBeUndefined();
  });

  test("rollback from done re-enables legacy units and restores subscription", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    const secrets = await seedSecrets(db, masterKey);
    await seedProfileSsh(db, masterKey);
    const freshRow = reloadRow(db);
    const subId = seedRelaySubscriber(db, { relayPairId: 1, displayName: "done-bob", token: "tok-done" });
    const preCfg = relayPairConfigSchema.parse(JSON.parse(freshRow.config_json));
    refreshRelaySubscriberArtifactsInDb({ db, relayPairId: 1, subId, config: preCfg, secrets });
    await commitConversion({ db, masterKey, row: reloadRow(db) });
    let cfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    cfg = mergeAfterStage(cfg, { stagedAt: new Date().toISOString(), stageBackupStamp: "s-done" });
    cfg = {
      ...cfg,
      allocatedPorts: cfg.legacyConversion!.pendingAllocatedPorts,
      legacyConversion: { ...cfg.legacyConversion!, state: "staged" as const },
    };
    await writeRelayPairConfigOnly(db, 1, cfg);
    const preSwitchArtifacts = subscriberStoredArtifacts(db, subId);
    const handoverSim = createHandoverSim();
    const switchSsh = buildConversionSshMock({
      domain: "exit.example.test",
      handoverSim,
      useLocalXrayApply: true,
    });
    await withRelayE2eLocalXray(() =>
      switchConversionSubscription({
        db,
        masterKey,
        row: reloadRow(db),
        sshExec: switchSsh,
        sftpUpload: recordConversionSftpUpload,
      }),
    );
    cfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    const snap = cfg.legacyConversion!.subscriberSnapshots![String(subId)]!;
    expect(snap.linksB64Lines).toBe(preSwitchArtifacts.linksB64Lines);
    expect(snap.xrayJson).toBe(preSwitchArtifacts.xrayJson);
    expect(snap.singboxJson).toBe(preSwitchArtifacts.singboxJson);
    expect(JSON.parse(getRelaySubscriberRowById(db, subId)![RELAY_SUBSCRIBER_XRAY_FIELD] || "{}")).not.toEqual(
      JSON.parse(preSwitchArtifacts.xrayJson),
    );
    cfg = {
      ...cfg,
      legacyConversion: {
        ...cfg.legacyConversion!,
        state: "done",
        cleanedAt: new Date().toISOString(),
      },
    };
    await writeRelayPairConfigOnly(db, 1, cfg);
    expect(handoverSim.backupExists).toBe(true);
    const rollbackScripts: string[] = [];
    const rollbackSsh = buildConversionSshMock({
      domain: "exit.example.test",
      handoverSim,
      scripts: rollbackScripts,
    });
    await rollbackConversion({ db, masterKey, row: reloadRow(db), sshExec: rollbackSsh });
    const assertBackupIdx = rollbackScripts.findIndex(
      (s) => s.includes("legacy tier2 handover backup missing") && s.includes("legacy-exit-xray-pre-tier2-strip"),
    );
    const releaseRestoreIdx = rollbackScripts.findIndex((s) => s.includes(".xray-tier2-restore"));
    const stackStopIdx = rollbackScripts.findIndex((s) => s.includes(`test-hy2-${pairNamespace(1)}.service`));
    expect(assertBackupIdx).toBeGreaterThanOrEqual(0);
    expect(releaseRestoreIdx).toBeGreaterThanOrEqual(0);
    expect(stackStopIdx).toBeGreaterThan(releaseRestoreIdx);
    expect(handoverSim.backupExists).toBe(false);
    const finalizeScript = renderFinalizeTier2HandoverBackupScript(1);
    expect(rollbackScripts.some((s) => s.trim() === finalizeScript.trim())).toBe(true);
    const cleanupRoot = await import("node:fs/promises").then((fs) => fs.mkdtemp("/tmp/tier2-finalize-"));
    const cleanupBackup = `${cleanupRoot}/legacy-exit-xray-pre-tier2-strip.json`;
    await import("node:fs/promises").then((fs) => fs.writeFile(cleanupBackup, "backup-bytes"));
    const runFinalize = await import("node:child_process").then(({ spawnSync }) =>
      spawnSync("bash", ["-c", finalizeScript.replaceAll(legacyExitXrayBackupPath(1), cleanupBackup)], {
        encoding: "utf8",
      }),
    );
    expect(runFinalize.status).toBe(0);
    expect(await import("node:fs").then((fs) => fs.existsSync(cleanupBackup))).toBe(false);
    const joined = rollbackScripts.join("\n");
    expect(joined).toContain("systemctl enable");
    expect(joined).toContain("vpn-backbone.service");
    expect(joined).toContain("systemctl stop");
    const afterCfg = relayPairConfigSchema.parse(
      JSON.parse(
        db.query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = 1").get(1)!
          .config_json,
      ),
    );
    expect(afterCfg.legacyConversion).toBeUndefined();
    expect(afterCfg.allocatedPorts).toBeUndefined();
    expectArtifactsEqual(subscriberStoredArtifacts(db, subId), preSwitchArtifacts);
  });

  test("rollback from switched restores subscriber link snapshots", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    const secrets = await seedSecrets(db, masterKey);
    const subId = seedRelaySubscriber(db, { relayPairId: 1, displayName: "bob", token: "tok-b" });
    const preCfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    refreshRelaySubscriberArtifactsInDb({ db, relayPairId: 1, subId, config: preCfg, secrets });
    const preSwitchArtifacts = subscriberStoredArtifacts(db, subId);
    await commitConversion({ db, masterKey, row });
    let cfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    cfg = mergeAfterStage(cfg, { stagedAt: new Date().toISOString(), stageBackupStamp: "s1" });
    cfg = {
      ...cfg,
      allocatedPorts: cfg.legacyConversion!.pendingAllocatedPorts,
      legacyConversion: { ...cfg.legacyConversion!, state: "staged" as const },
    };
    await writeRelayPairConfigOnly(db, 1, cfg);
    await seedProfileSsh(db, masterKey);
    const stagedRow = reloadRow(db);
    const handoverSim = createHandoverSim();
    await withRelayE2eLocalXray(() =>
      switchConversionSubscription({
        db,
        masterKey,
        row: stagedRow,
        sshExec: buildConversionSshMock({ domain: "exit.example.test", handoverSim, useLocalXrayApply: true }),
        sftpUpload: recordConversionSftpUpload,
      }),
    );
    await rollbackConversion({
      db,
      masterKey,
      row: reloadRow(db),
      sshExec: buildConversionSshMock({ domain: "exit.example.test", handoverSim }),
    });
    expectArtifactsEqual(subscriberStoredArtifacts(db, subId), preSwitchArtifacts);
  });

  test("scoped cleanup unit list excludes production CDN and nginx", () => {
    assertScopedCleanupUnitsSafe(LEGACY_CONVERSION_EXIT_UNITS);
    for (const u of LEGACY_CONVERSION_EXIT_UNITS) {
      expect(u).not.toMatch(/xray-cdn/);
      expect(u).not.toMatch(/nginx/);
      expect(u).not.toMatch(/cdn-/);
    }
  });

  test("tier2 ladder enables from switched when legacy backboneTls is derived", () => {
    const base = withDefaultRelayConfig({ name: "t2" });
    expect(conversionTier2LadderEnabled(base)).toBe(true);
    const committed = {
      ...base,
      exitAddresses: { ipv4: "203.0.113.11", tlsName: "exit.example.test" },
      legacyConversion: {
        state: "committed" as const,
        reuseLegacyTier2Vhost: true,
        committedAt: new Date().toISOString(),
        legacySnapshot: {},
      },
    };
    expect(conversionTier2LadderEnabled(committed)).toBe(false);
    const switched = { ...committed, legacyConversion: { ...committed.legacyConversion!, state: "switched" as const } };
    expect(conversionTier2LadderEnabled(switched)).toBe(true);
    expect(backboneTlsLadderOpts(switched).tier2Enabled).toBe(false);
    const switchedTls = {
      ...switched,
      backboneTls: { domain: "exit.example.test", available: true, checkedAt: new Date().toISOString() },
    };
    expect(conversionTier2LadderEnabled(switchedTls)).toBe(true);
    expect(backboneTlsLadderOpts(switchedTls).tier2Enabled).toBe(true);
    const doneTls = {
      ...switchedTls,
      legacyConversion: { ...switchedTls.legacyConversion!, state: "done" as const },
    };
    expect(conversionTier2LadderEnabled(doneTls)).toBe(true);
  });

  test("rollback refuses when no conversion is active", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    await expect(rollbackConversion({ db, masterKey, row })).rejects.toThrow(/no conversion in progress/);
    await seedSecrets(db, masterKey);
    await commitConversion({ db, masterKey, row });
    await rollbackConversion({ db, masterKey, row: reloadRow(db) });
    await expect(rollbackConversion({ db, masterKey, row: reloadRow(db) })).rejects.toThrow(/no conversion in progress/);
  });

  test("legacy tier2 probe script detects pinned 2083 from fixture files", async () => {
    const paths = resolveIsolatedPaths(1, "exit", "bb-1-2");
    const work = await import("node:fs/promises").then((fs) => fs.mkdtemp("/tmp/legacy-tier2-probe-"));
    const tier2Conf = `${work}/tier2-nginx.conf`;
    await import("node:fs/promises").then((fs) =>
      fs.writeFile(tier2Conf, sampleLegacyTier2NginxConf("exit.example.test")),
    );
    const bin = `${work}/bin`;
    await import("node:fs/promises").then((fs) => fs.mkdir(bin, { recursive: true }));
    await import("node:fs/promises").then((fs) =>
      fs.writeFile(
        `${bin}/ss`,
        `#!/bin/sh
echo 'tcp LISTEN 0 128 0.0.0.0:${TIER2_XHTTP_TLS_PORT} 0.0.0.0:* users:(("nginx",pid=11,fd=3),("nginx",pid=12,fd=3))'
`,
        { mode: 0o755 },
      ),
    );
    await import("node:fs/promises").then((fs) =>
      fs.writeFile(`${bin}/systemctl`, '#!/bin/sh\n[ "$1" = "show" ] && echo "0"\n', { mode: 0o755 }),
    );
    const script = renderExitPortProbeScript(
      { ...paths, nginxBackboneTier2Conf: tier2Conf },
      true,
      { legacyConversionTier2Reuse: true },
    );
    const proc = Bun.spawn(["bash", "-c", script], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
      stdout: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(out).toContain(`OWN_TIER2_NGINX_PORT=${TIER2_XHTTP_TLS_PORT}`);
  });

  test("post-done reuse vhost apply plan has no nginx tls provision", async () => {
    const db = new Database(":memory:");
    prepareProtectedDb(db);
    db.run(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, panel_hostname)
       VALUES (1, 'e', '203.0.113.10', 22, 'root', X'', X'', '203.0.113.10'),
              (2, 'x', '203.0.113.11', 22, 'root', X'', X'', '203.0.113.11')`,
    );
    db.run(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json) VALUES (1, 'done', 1, 2, '{}')`,
    );
    const base = withDefaultRelayConfig({
      name: "done-tls",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.11", tlsName: "exit.example.test" },
    });
    const planned = planPortsForPair(db, {
      pairId: 1,
      entryProfileId: 1,
      exitProfileId: 2,
      shareBackbone: true,
      yahooEnabled: true,
      yahooSlitokEnabled: true,
      cdnFallbackEnabled: false,
      effectiveBackboneMode: "censored",
    });
    const cfg = {
      ...base,
      shareBackbone: true,
      allocatedPorts: applyLegacyTier2PortPins(planned),
      backboneTls: { domain: "exit.example.test", available: true, checkedAt: new Date().toISOString() },
      legacyConversion: {
        state: "done" as const,
        reuseLegacyTier2Vhost: true,
        committedAt: new Date().toISOString(),
        legacySnapshot: {},
        switchedAt: new Date().toISOString(),
        cleanedAt: new Date().toISOString(),
      },
    };
    expect(
      shouldSkipIsolatedBackboneTlsProvision({ config: cfg, force: false, subscriberApply: false }),
    ).toBe(true);
    const renderCtx = buildRelayRenderContext({
      pairId: 1,
      entryProfileId: 1,
      exitProfileId: 2,
      config: cfg,
    });
    const tier2Plan = resolveTier2TlsPlan(cfg, renderCtx);
    expect(tier2Plan).not.toBeNull();
    const tlsScript = renderIsolatedBackboneTlsProvisionScript(tier2Plan!, cfg, renderCtx, {
      effectiveBackboneMode: "censored",
    });
    expect(remoteScriptTouchesNginx(tlsScript)).toBe(false);
    expect(tlsScript).not.toContain("renewal-hooks");
    const secrets = await generateRelayPairSecrets();
    const exitFiles = renderXrayTieredExitFiles(cfg, secrets, renderCtx, { effectiveBackboneMode: "censored" });
    const phases = buildExitRelayApplyPhases({
      backupStamp: "done",
      backupPaths: [],
      config: cfg,
      renderCtx,
      xrayTieredBackbone: true,
      changedPaths: new Set(Object.keys(exitFiles)),
      desiredPaths: new Set(Object.keys(exitFiles)),
    });
    expect(conversionStageScriptsTouchNginx([tlsScript, ...phases.map((p) => p.script)])).toBe(false);
  });

  test("post-done apply accepts legacy tier2 nginx on pinned 2083", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    await seedSecrets(db, masterKey);
    await seedProfileSsh(db, masterKey);
    await commitConversion({ db, masterKey, row });
    let cfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    cfg = {
      ...cfg,
      allocatedPorts: cfg.legacyConversion!.pendingAllocatedPorts,
      legacyConversion: {
        ...cfg.legacyConversion!,
        state: "done",
        switchedAt: new Date().toISOString(),
        cleanedAt: new Date().toISOString(),
      },
    };
    await writeRelayPairConfigOnly(db, 1, cfg);
    const tier2Port = TIER2_XHTTP_TLS_PORT;
    const caddyPort = cfg.allocatedPorts!.exit.selfsteal_caddy!.port;
    const caddyPid = 5151;
    const exitSs = [
      `tcp LISTEN 0 128 127.0.0.1:${caddyPort} 0.0.0.0:* users:(("caddy",pid=${caddyPid},fd=3))`,
      `tcp LISTEN 0 128 0.0.0.0:${tier2Port} 0.0.0.0:* users:(("nginx",pid=1,fd=2),("nginx",pid=2,fd=2))`,
    ].join("\n");
    const sshExec = (async ({ remoteScript }: { remoteScript: string }) => {
      if (remoteScript.includes("ss -H") && remoteScript.includes("backbone-tls")) {
        return {
          code: 0,
          stdout: `${exitSs}\nOWN_CADDY_PID=${caddyPid}\nOWN_TIER2_NGINX_PORT=${tier2Port}\n`,
          stderr: "",
        };
      }
      if (remoteScript.includes("ss -H")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    }) as import("../vpn/sshExec").SshExecFn;
    const secrets = await generateRelayPairSecrets();
    const result = await ensureRelayPairPortsOnApply({
      db,
      masterKey,
      relayPairId: 1,
      entryProfileId: row.entry_profile_id,
      exitProfileId: row.exit_profile_id,
      config: cfg,
      sshExec,
    });
    expect(result.exitReassignments).toHaveLength(0);
  });

  test("cdn fallback pair shows CDN link and omits dead legacy listener ports after switch", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    const secrets = await seedSecrets(db, masterKey);
    db.run(
      `UPDATE relay_pairs SET config_json = ? WHERE id = 1`,
      [
        JSON.stringify(
          relayPairConfigSchema.parse({
            ...JSON.parse(row.config_json),
            cdnFallback: {
              enabled: true,
              provider: "yandex-cdn",
              deliveryDomain: "edge.example.test",
              xhttpPath: "/cdn-xhttp",
            },
          }),
        ),
      ],
    );
    const refreshed = reloadRow(db);
    const cdnSubId = seedRelaySubscriber(db, { relayPairId: 1, displayName: "cdn-user", token: "tok-cdn" });
    const preCfg = relayPairConfigSchema.parse(JSON.parse(refreshed.config_json));
    refreshRelaySubscriberArtifactsInDb({ db, relayPairId: 1, subId: cdnSubId, config: preCfg, secrets });
    const dryBefore = await buildConversionDryRun({ db, masterKey, row: reloadRow(db) });
    expect(dryBefore.exitNginxWouldChange).toBe(false);
    const exitNginxPaths = [...dryBefore.paths.exitWouldWrite].filter(
      (p) => p.includes("nginx") && p.endsWith(".conf"),
    );
    expect(exitNginxPaths).toHaveLength(0);
    await commitConversion({ db, masterKey, row: reloadRow(db) });
    let cfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    cfg = mergeAfterStage(cfg, { stagedAt: new Date().toISOString(), stageBackupStamp: "cdn" });
    cfg = {
      ...cfg,
      allocatedPorts: cfg.legacyConversion!.pendingAllocatedPorts,
      legacyConversion: { ...cfg.legacyConversion!, state: "staged" as const },
    };
    await writeRelayPairConfigOnly(db, 1, cfg);
    await seedProfileSsh(db, masterKey);
    await withRelayE2eLocalXray(() =>
      switchConversionSubscription({
        db,
        masterKey,
        row: reloadRow(db),
        sshExec: buildConversionSshMock({
          domain: "exit.example.test",
          handoverSim: createHandoverSim(),
          useLocalXrayApply: true,
        }),
        sftpUpload: recordConversionSftpUpload,
      }),
    );
    const linksB64 = getRelaySubscriberRowById(db, cdnSubId)![RELAY_SUBSCRIBER_LINKS_FIELD];
    const decoded = Buffer.from(linksB64, "base64").toString("utf8");
    expect(decoded).toMatch(/edge\.example\.test|cdn/i);
    for (const port of [HY2B_PORT, XHTTP_REALITY_PORT]) {
      expect(decoded).not.toContain(`:${port}`);
    }
    const stopScript = renderStopIsolatedConversionStackShell(
      backboneNamespace({
        pairId: 1,
        entryProfileId: row.entry_profile_id,
        exitProfileId: row.exit_profile_id,
        shareBackbone: true,
      }),
      pairNamespace(1),
    );
    expect(stopScript).not.toMatch(/xray-cdn/);
    expect(stopScript).not.toMatch(/nginx/);
  });

  test("rollback after switch restores stored subscriber artifacts from switch snapshot", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    const secrets = await seedSecrets(db, masterKey);
    const subId = seedRelaySubscriber(db, { relayPairId: 1, displayName: "sub-user", token: "tok-sub-bytes" });
    const preCfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    refreshRelaySubscriberArtifactsInDb({ db, relayPairId: 1, subId, config: preCfg, secrets });
    await seedProfileSsh(db, masterKey);
    await commitConversion({
      db,
      masterKey,
      row,
      sshExec: buildConversionSshMock({ domain: "exit.example.test" }),
    });
    let cfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    cfg = mergeAfterStage(cfg, { stagedAt: new Date().toISOString(), stageBackupStamp: "sub-bytes" });
    cfg = {
      ...cfg,
      allocatedPorts: cfg.legacyConversion!.pendingAllocatedPorts,
      legacyConversion: { ...cfg.legacyConversion!, state: "staged" as const },
    };
    await writeRelayPairConfigOnly(db, 1, cfg);
    const preSwitchArtifacts = subscriberStoredArtifacts(db, subId);
    const handoverSim = createHandoverSim();
    await withRelayE2eLocalXray(() =>
      switchConversionSubscription({
        db,
        masterKey,
        row: reloadRow(db),
        sshExec: buildConversionSshMock({
          domain: "exit.example.test",
          handoverSim,
          useLocalXrayApply: true,
        }),
        sftpUpload: recordConversionSftpUpload,
      }),
    );
    expect(handoverSim.backupExists).toBe(true);
    await rollbackConversion({
      db,
      masterKey,
      row: reloadRow(db),
      sshExec: buildConversionSshMock({ domain: "exit.example.test", handoverSim }),
    });
    expectArtifactsEqual(subscriberStoredArtifacts(db, subId), preSwitchArtifacts);
  });

  test("parseLegacyTier2NginxForReuse accepts pinned 2083 and 12083 backend", () => {
    const parsed = parseLegacyTier2NginxForReuse(sampleLegacyTier2NginxConf("exit.example.test"));
    expect(parsed?.serverName).toBe("exit.example.test");
    expect(parsed?.listenPorts).toContain(TIER2_XHTTP_TLS_PORT);
    expect(parsed?.proxyUpstreamPorts).toContain(TIER2_XHTTP_INTERNAL_PORT);
  });

  test("nginx include expansion rejects globs and cycles", () => {
    expect(() =>
      expandNginxIncludesForParse("/etc/nginx/a.conf", 'include /etc/nginx/*.conf;\n', () => ""),
    ).toThrow(/glob includes are not supported/);
    const child = 'include /etc/nginx/a.conf;\nserver { listen 2083; }';
    expect(() =>
      expandNginxIncludesForParse("/etc/nginx/a.conf", child, (p) => (p === "/etc/nginx/a.conf" ? child : null)),
    ).toThrow(/include cycle/);
  });

  test("switched exit ladder includes tier2 when legacy TLS is derived", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    const secrets = await seedSecrets(db, masterKey);
    await seedProfileSsh(db, masterKey);
    await commitConversion({
      db,
      masterKey,
      row: reloadRow(db),
      sshExec: buildConversionSshMock({ domain: "exit.example.test" }),
    });
    let cfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    expect(cfg.backboneTls?.available).toBe(true);
    cfg = mergeAfterStage(cfg, { stagedAt: new Date().toISOString(), stageBackupStamp: "ladder" });
    cfg = {
      ...cfg,
      allocatedPorts: cfg.legacyConversion!.pendingAllocatedPorts,
      legacyConversion: { ...cfg.legacyConversion!, state: "staged" as const },
    };
    await writeRelayPairConfigOnly(db, 1, cfg);
    const handoverSim = createHandoverSim();
    const sshExec = buildConversionSshMock({ domain: "exit.example.test", handoverSim, useLocalXrayApply: true });
    await withRelayE2eLocalXray(() =>
      switchConversionSubscription({
        db,
        masterKey,
        row: reloadRow(db),
        sshExec,
        sftpUpload: recordConversionSftpUpload,
      }),
    );
    expect(handoverSim.isolatedMainPid).toBeGreaterThan(0);
    expect(handoverSim.listenerPid).toBe(handoverSim.isolatedMainPid);
    const switchedCfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    expect(switchedCfg.legacyConversion?.state).toBe("switched");
    const renderCtx = buildRelayRenderContext({
      pairId: 1,
      entryProfileId: row.entry_profile_id,
      exitProfileId: row.exit_profile_id,
      config: switchedCfg,
    });
    const exitFiles = renderXrayTieredExitFiles(switchedCfg, secrets, renderCtx, {
      effectiveBackboneMode: "censored",
    });
    const ladderPath = Object.keys(exitFiles).find((p) => p.includes("ladder"));
    expect(ladderPath).toBeDefined();
    expect(exitFiles[ladderPath!]).toContain("tier2-xhttp-tls");
    const xrayPath = Object.keys(exitFiles).find((p) => p.includes("backbone") && p.endsWith(".json"));
    expect(xrayPath).toBeDefined();
    expect(exitFiles[xrayPath!]).toContain(String(TIER2_XHTTP_INTERNAL_PORT));
  });

  test(
    "Pair-1 CDN fixture: full conversion without touching xray-cdn-retzor or nginx",
    async () => {
    const { db, row, masterKey } = legacyPairFixture();
    await seedProfileSsh(db, masterKey);
    const deliveryDomain = "cdn.pair1.example.test";
    const cdnPath = "/assets/v2/retzor";
    const cdnPort = 20444;
    const serviceName = "xray-cdn-retzor";
  const secrets = {
      ...(await generateRelayPairSecrets()),
      cdnEdgeTokenHex: "0123456789abcdef0123456789abcdef",
      cdnVlessencServerDecryption: "mlkem768x25519plus.native.600s.TESTDEC",
      cdnVlessencClientEncryption: "mlkem768x25519plus.native.0rtt.TESTENC",
    };
    const enc = await encryptRelaySecrets(masterKey, secrets);
    db.run(`UPDATE relay_pairs SET secrets_ciphertext = ?, secrets_nonce = ? WHERE id = 1`, [
      enc.ciphertext,
      enc.nonce,
    ]);
    db.run(
      `UPDATE relay_pairs SET config_json = ? WHERE id = 1`,
      [
        JSON.stringify(
          relayPairConfigSchema.parse({
            ...JSON.parse(row.config_json),
            cdnFallback: {
              enabled: true,
              provider: "yandex-cdn",
              deliveryDomain,
              xhttpPath: cdnPath,
              vlessencEnabled: true,
              uplinkHTTPMethod: "GET",
              uplinkDataPlacement: "header",
              scMaxEachPostBytes: 2048,
              scMinPostsIntervalMs: 30,
              originLocalPort: cdnPort,
              skipNginxOrigin: true,
              serviceName,
              xrayCdnListenPort: cdnPort,
              cdnPath,
            },
          }),
        ),
      ],
    );
    const subId = seedRelaySubscriber(db, { relayPairId: 1, displayName: "pair1", token: "tok-pair1" });
    const preCfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    refreshRelaySubscriberArtifactsInDb({ db, relayPairId: 1, subId, config: preCfg, secrets });
    const preSwitchLinkLines = Buffer.from(
      getRelaySubscriberRowById(db, subId)![RELAY_SUBSCRIBER_LINKS_FIELD],
      "base64",
    )
      .toString("utf8")
      .split("\n")
      .filter(Boolean);
    const allScripts: string[] = [];
    let stageScriptCount = 0;
    const handoverSim = createHandoverSim();
    const sshExec = buildConversionSshMock({
      domain: "exit.example.test",
      scripts: allScripts,
      handoverSim,
      useLocalXrayApply: true,
    });
    await commitConversion({ db, masterKey, row: reloadRow(db), sshExec });
    expect(handoverSim.listenerPid).toBe(handoverSim.legacyMainPid);
    await withRelayE2eLocalXray(async () => {
      await stageConversionApply({ db, masterKey, row: reloadRow(db), sshExec, sftpUpload: recordConversionSftpUpload });
      stageScriptCount = allScripts.length;
      await switchConversionSubscription({
        db,
        masterKey,
        row: reloadRow(db),
        sshExec,
        sftpUpload: recordConversionSftpUpload,
      });
    });
    expect(handoverSim.listenerPid).toBe(handoverSim.isolatedMainPid);
    const switchedCfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    expect(switchedCfg.legacyConversion?.state).toBe("switched");
    expect(handoverSim.backupExists).toBe(true);
    await runConversionCleanup({
      db,
      masterKey,
      row: reloadRow(db),
      sshExec,
      force: true,
    });
    expect(
      (
        await buildConversionDryRun({
          db,
          masterKey,
          row: { ...reloadRow(db), config_json: JSON.stringify(preCfg) } as ConversionRow,
        })
      ).exitNginxWouldChange,
    ).toBe(false);
    const joined = allScripts.join("\n");
    expect(joined).not.toMatch(new RegExp(`systemctl\\s+(reload|restart|start|enable).*${serviceName}`, "i"));
    const linksB64 = getRelaySubscriberRowById(db, subId)![RELAY_SUBSCRIBER_LINKS_FIELD];
    const decoded = Buffer.from(linksB64, "base64").toString("utf8");
    const expectedCdn = buildCdnVlessShareLink({
      uuid: normalizeVlessUuid("tok-pair1"),
      cdnDomain: deliveryDomain,
      path: cdnPath,
      clientEncryption: secrets.cdnVlessencClientEncryption,
      vlessencEnabled: true,
      uplinkHTTPMethod: "GET",
      uplinkDataPlacement: "header",
      scMaxEachPostBytes: 2048,
      scMinPostsIntervalMs: 30,
      displayName: "pair1",
      profileName: relayProfileName(switchedCfg, "pair1", "cdn"),
    });
    expect(decoded.split("\n").filter(Boolean)).toContain(expectedCdn);
    for (const dead of [24443, XHTTP_REALITY_PORT]) {
      expect(decoded).not.toContain(`:${dead}`);
    }
    expect(
      deadLegacyListenerPortsAfterSwitch(preSwitchLinkLines, decoded.split("\n").filter(Boolean)),
    ).not.toContain(HY2B_PORT);
  },
    120_000,
  );

  test("dry-run reports subscription link diffs and tier2 vhost parse over SSH", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    const secrets = await seedSecrets(db, masterKey);
    await seedProfileSsh(db, masterKey);
    const baseline = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    const entryRouting = loadChainRoutingForRelayPair(db, row.id).entry;
    const legacyStored = enrichRelaySubscriberArtifacts(
      baseline,
      secrets,
      { displayName: "dry", token: "tok-dry" },
      buildRelaySubscriberArtifacts(baseline, secrets, {
        displayName: "dry",
        token: "tok-dry",
        entryRouting,
      }),
    );
    seedRelaySubscriber(db, {
      relayPairId: 1,
      displayName: "dry",
      token: "tok-dry",
      linksB64Lines: legacyStored.linksB64Lines,
      xrayJson: JSON.stringify(legacyStored.xray, null, 2),
      singboxJson: JSON.stringify(legacyStored.singbox, null, 2),
    });
    const sshExec = buildConversionSshMock({ domain: "exit.example.test" });
    const dry = await buildConversionDryRun({ db, masterKey, row: reloadRow(db), sshExec });
    expect(dry.tier2VhostParse?.domain).toBe("exit.example.test");
    expect(dry.subscriptionLinkDiffs?.length).toBeGreaterThan(0);
    const diff = dry.subscriptionLinkDiffs![0]!;
    expect(diff.before.length).toBeGreaterThan(0);
    expect(diff.after.length).toBeGreaterThan(0);
    expect(diffSubscriptionLinkLines(diff.before, diff.after).removed.length).toBeGreaterThanOrEqual(0);
    expect(dry.deadLegacyListenerPorts).not.toContain(HY2B_PORT);
  });

  test("subscription switch refuses free :12083 before initial strip", async () => {
    const { db, masterKey } = legacyPairFixture();
    await seedSecrets(db, masterKey);
    await seedProfileSsh(db, masterKey);
    await commitConversion({
      db,
      masterKey,
      row: reloadRow(db),
      sshExec: buildConversionSshMock({ domain: "exit.example.test" }),
    });
    let cfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    cfg = mergeAfterStage(cfg, { stagedAt: new Date().toISOString(), stageBackupStamp: "free-port" });
    cfg = {
      ...cfg,
      allocatedPorts: cfg.legacyConversion!.pendingAllocatedPorts,
      legacyConversion: { ...cfg.legacyConversion!, state: "staged" as const },
    };
    await writeRelayPairConfigOnly(db, 1, cfg);
    const handoverSim = createHandoverSim();
    handoverSim.listenerPid = 0;
    await expect(
      withRelayE2eLocalXray(() =>
        switchConversionSubscription({
          db,
          masterKey,
          row: reloadRow(db),
          sshExec: buildConversionSshMock({ domain: "exit.example.test", handoverSim, useLocalXrayApply: true }),
          sftpUpload: recordConversionSftpUpload,
        }),
      ),
    ).rejects.toThrow(/free before handover strip/);
  });

  test("subscription switch fails and rolls back when tier2 nginx verify mismatches baseline", async () => {
    const { db, masterKey } = legacyPairFixture();
    await seedSecrets(db, masterKey);
    await seedProfileSsh(db, masterKey);
    await commitConversion({
      db,
      masterKey,
      row: reloadRow(db),
      sshExec: buildConversionSshMock({ domain: "exit.example.test" }),
    });
    let cfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    cfg = mergeAfterStage(cfg, { stagedAt: new Date().toISOString(), stageBackupStamp: "nginx-mismatch" });
    cfg = {
      ...cfg,
      allocatedPorts: cfg.legacyConversion!.pendingAllocatedPorts,
      legacyConversion: { ...cfg.legacyConversion!, state: "staged" as const },
    };
    await writeRelayPairConfigOnly(db, 1, cfg);
    const handoverSim = createHandoverSim();
    handoverSim.nginxVerifyFail = true;
    await expect(
      withRelayE2eLocalXray(() =>
        switchConversionSubscription({
          db,
          masterKey,
          row: reloadRow(db),
          sshExec: buildConversionSshMock({ domain: "exit.example.test", handoverSim, useLocalXrayApply: true }),
          sftpUpload: recordConversionSftpUpload,
        }),
      ),
    ).rejects.toThrow(/nginx verify failed|response body prefix|tier2/);
    const after = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    expect(after.legacyConversion?.state).toBe("staged");
    expect(handoverSim.listenerPid).toBe(handoverSim.legacyMainPid);
  });

  test("subscription switch resumes isolated_applied with verify-only when isolated owns 12083", async () => {
    const { db, masterKey } = legacyPairFixture();
    await seedSecrets(db, masterKey);
    await seedProfileSsh(db, masterKey);
    await commitConversion({
      db,
      masterKey,
      row: reloadRow(db),
      sshExec: buildConversionSshMock({ domain: "exit.example.test" }),
    });
    let cfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    cfg = mergeAfterStage(cfg, { stagedAt: new Date().toISOString(), stageBackupStamp: "resume-applied" });
    cfg = {
      ...cfg,
      allocatedPorts: cfg.legacyConversion!.pendingAllocatedPorts,
      legacyConversion: {
        ...cfg.legacyConversion!,
        state: "staged" as const,
        tier2Handover: "isolated_applied",
        tier2NginxProbeBaseline: {
          path: "/cdn-cgi/trace",
          httpCode: DEFAULT_NGINX_BASELINE.httpCode,
          bodyB64: DEFAULT_NGINX_BASELINE.bodyB64,
          headerLine: DEFAULT_NGINX_BASELINE.headerLine,
        },
      },
    };
    await writeRelayPairConfigOnly(db, 1, cfg);
    const handoverSim = createHandoverSim();
    handoverSim.liveJson = stripTier2InboundFromLegacyExitXrayJson(sampleLegacyExitXrayJson());
    handoverSim.backupExists = true;
    handoverSim.isolatedMainPid = 13001;
    handoverSim.listenerPid = 13001;
    const applyBefore = handoverSim.subscriptionApplyScriptCount;
    await withRelayE2eLocalXray(() =>
      switchConversionSubscription({
        db,
        masterKey,
        row: reloadRow(db),
        sshExec: buildConversionSshMock({ domain: "exit.example.test", handoverSim, useLocalXrayApply: true }),
        sftpUpload: recordConversionSftpUpload,
      }),
    );
    expect(handoverSim.subscriptionApplyScriptCount).toBe(applyBefore);
    const after = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    expect(after.legacyConversion?.state).toBe("switched");
  });

  test("subscription switch resumes every tier2 handover crash phase", async () => {
    const baseline = {
      path: "/cdn-cgi/trace",
      httpCode: DEFAULT_NGINX_BASELINE.httpCode,
      bodyB64: DEFAULT_NGINX_BASELINE.bodyB64,
      headerLine: DEFAULT_NGINX_BASELINE.headerLine,
    };
    const cases = [
      {
        label: "before strip",
        tier2Handover: undefined as string | undefined,
        setup: (sim: HandoverSimState) => {
          sim.listenerPid = sim.legacyMainPid;
          sim.liveJson = sampleLegacyExitXrayJson();
          sim.backupExists = false;
        },
      },
      {
        label: "stripped + legacy",
        tier2Handover: "stripped" as const,
        setup: (sim: HandoverSimState) => {
          sim.liveJson = stripTier2InboundFromLegacyExitXrayJson(sampleLegacyExitXrayJson());
          sim.listenerPid = sim.legacyMainPid;
          sim.backupExists = true;
        },
      },
      {
        label: "stripped + free",
        tier2Handover: "stripped" as const,
        setup: (sim: HandoverSimState) => {
          sim.liveJson = stripTier2InboundFromLegacyExitXrayJson(sampleLegacyExitXrayJson());
          sim.listenerPid = 0;
          sim.backupExists = true;
        },
      },
      {
        label: "isolated_applied + isolated",
        tier2Handover: "isolated_applied" as const,
        setup: (sim: HandoverSimState) => {
          sim.liveJson = stripTier2InboundFromLegacyExitXrayJson(sampleLegacyExitXrayJson());
          sim.isolatedMainPid = 13001;
          sim.listenerPid = 13001;
          sim.backupExists = true;
        },
      },
      {
        label: "isolated_applied + legacy",
        tier2Handover: "isolated_applied" as const,
        setup: (sim: HandoverSimState) => {
          sim.liveJson = sampleLegacyExitXrayJson();
          sim.listenerPid = sim.legacyMainPid;
          sim.isolatedMainPid = 0;
          sim.backupExists = true;
        },
      },
      {
        label: "isolated_applied + free",
        tier2Handover: "isolated_applied" as const,
        setup: (sim: HandoverSimState) => {
          sim.liveJson = stripTier2InboundFromLegacyExitXrayJson(sampleLegacyExitXrayJson());
          sim.listenerPid = 0;
          sim.isolatedMainPid = 0;
          sim.backupExists = true;
        },
      },
    ] as const;

    for (const c of cases) {
      const { db, masterKey } = legacyPairFixture();
      await seedSecrets(db, masterKey);
      await seedProfileSsh(db, masterKey);
      await commitConversion({
        db,
        masterKey,
        row: reloadRow(db),
        sshExec: buildConversionSshMock({ domain: "exit.example.test" }),
      });
      let cfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
      cfg = mergeAfterStage(cfg, { stagedAt: new Date().toISOString(), stageBackupStamp: `resume-${c.label}` });
      cfg = {
        ...cfg,
        allocatedPorts: cfg.legacyConversion!.pendingAllocatedPorts,
        legacyConversion: {
          ...cfg.legacyConversion!,
          state: "staged" as const,
          ...(c.tier2Handover === undefined
            ? {}
            : {
                tier2Handover: c.tier2Handover,
                tier2NginxProbeBaseline: baseline,
              }),
        },
      };
      await writeRelayPairConfigOnly(db, 1, cfg);
      const handoverSim = createHandoverSim();
      c.setup(handoverSim);
      await withRelayE2eLocalXray(() =>
        switchConversionSubscription({
          db,
          masterKey,
          row: reloadRow(db),
          sshExec: buildConversionSshMock({ domain: "exit.example.test", handoverSim, useLocalXrayApply: true }),
          sftpUpload: recordConversionSftpUpload,
        }),
      );
      const after = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
      expect(after.legacyConversion?.state, c.label).toBe("switched");
      expect(handoverSim.listenerPid, c.label).toBe(handoverSim.isolatedMainPid);
    }
  });

  test("subscription switch resumes stripped handover when legacy still owns 12083", async () => {
    const { db, masterKey } = legacyPairFixture();
    await seedSecrets(db, masterKey);
    await seedProfileSsh(db, masterKey);
    await commitConversion({
      db,
      masterKey,
      row: reloadRow(db),
      sshExec: buildConversionSshMock({ domain: "exit.example.test" }),
    });
    let cfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    cfg = mergeAfterStage(cfg, { stagedAt: new Date().toISOString(), stageBackupStamp: "resume-strip" });
    cfg = {
      ...cfg,
      allocatedPorts: cfg.legacyConversion!.pendingAllocatedPorts,
      legacyConversion: {
        ...cfg.legacyConversion!,
        state: "staged" as const,
        tier2Handover: "stripped",
        tier2NginxProbeBaseline: {
          path: "/cdn-cgi/trace",
          httpCode: 403,
          bodyB64: "dGllcjItYmFzZWxpbmU=",
          headerLine: "content-type: application/octet-stream",
        },
      },
    };
    await writeRelayPairConfigOnly(db, 1, cfg);
    const handoverSim = createHandoverSim();
    handoverSim.liveJson = stripTier2InboundFromLegacyExitXrayJson(sampleLegacyExitXrayJson());
    handoverSim.listenerPid = handoverSim.legacyMainPid;
    handoverSim.backupExists = true;
    await withRelayE2eLocalXray(() =>
      switchConversionSubscription({
        db,
        masterKey,
        row: reloadRow(db),
        sshExec: buildConversionSshMock({ domain: "exit.example.test", handoverSim, useLocalXrayApply: true }),
        sftpUpload: recordConversionSftpUpload,
      }),
    );
    const after = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
    expect(after.legacyConversion?.state).toBe("switched");
    expect(handoverSim.listenerPid).toBe(handoverSim.isolatedMainPid);
  });

  test(
    "subscription switch rolls back legacy tier2 when isolated apply fails",
    async () => {
    const prevInject = process.env.RELAY_E2E_INJECT_FAIL_PHASE;
    try {
      const { db, masterKey } = legacyPairFixture();
      await seedSecrets(db, masterKey);
      await seedProfileSsh(db, masterKey);
      const convRow = reloadRow(db);
      await commitConversion({
        db,
        masterKey,
        row: convRow,
        sshExec: buildConversionSshMock({ domain: "exit.example.test" }),
      });
      await withRelayE2eLocalXray(() =>
        stageConversionApply({
          db,
          masterKey,
          row: reloadRow(db),
          sshExec: buildConversionSshMock({ domain: "exit.example.test", useLocalXrayApply: true }),
          sftpUpload: recordConversionSftpUpload,
        }),
      );
      let cfg = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
      cfg = {
        ...cfg,
        allocatedPorts: cfg.legacyConversion!.pendingAllocatedPorts,
        legacyConversion: { ...cfg.legacyConversion!, state: "staged" as const },
      };
      await writeRelayPairConfigOnly(db, 1, cfg);
      const handoverSim = createHandoverSim();
      process.env.RELAY_E2E_INJECT_FAIL_PHASE = "deploy_configs";
      const switchSsh = buildConversionSshMock({
        domain: "exit.example.test",
        handoverSim,
        useLocalXrayApply: true,
      });
      await expect(
        withRelayE2eLocalXray(() =>
          switchConversionSubscription({
            db,
            masterKey,
            row: reloadRow(db),
            sshExec: switchSsh,
            sftpUpload: recordConversionSftpUpload,
          }),
        ),
      ).rejects.toThrow();
      const after = relayPairConfigSchema.parse(JSON.parse(reloadRow(db).config_json));
      expect(after.legacyConversion?.state).toBe("staged");
      expect(handoverSim.listenerPid).toBe(handoverSim.legacyMainPid);
      expect(handoverSim.backupExists).toBe(true);
    } finally {
      if (prevInject === undefined) delete process.env.RELAY_E2E_INJECT_FAIL_PHASE;
      else process.env.RELAY_E2E_INJECT_FAIL_PHASE = prevInject;
    }
  },
    120_000,
  );

  function buildLargeSsProbeStdout(byteTarget = 70 * 1024): string {
    const lines: string[] = [];
    let i = 0;
    while (Buffer.byteLength(`${lines.join("\n")}\n`, "utf8") < byteTarget) {
      const port = 30_000 + (i % 20_000);
      lines.push(
        `udp   UNCONN 0 0 *:${port} *:* users:(("sing-box",pid=99,fd=${i}))`,
      );
      i += 1;
    }
    return `${lines.join("\n")}\n`;
  }

  test("dry-run succeeds on read-only sqlite file without mutating file bytes", async () => {
    const masterKey = DEFAULT_TEST_MASTER_KEY;
    const dir = mkdtempSync(join(tmpdir(), "conv-ro-"));
    const dbPath = join(dir, "panel.sqlite");
    try {
      const wdb = new Database(dbPath);
      prepareProtectedDb(wdb);
      wdb.run(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, panel_hostname)
         VALUES ('entry-e2e', '203.0.113.10', 22, 'root', X'', X'', '203.0.113.10')`,
      );
      wdb.run(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, panel_hostname)
         VALUES ('exit-e2e', '203.0.113.11', 22, 'root', X'', X'', '203.0.113.11')`,
      );
      const entryId = wdb
        .query<{ id: number }, []>("SELECT id FROM vpn_profiles WHERE label = 'entry-e2e'")
        .get()!.id;
      const exitId = wdb.query<{ id: number }, []>("SELECT id FROM vpn_profiles WHERE label = 'exit-e2e'").get()!
        .id;
      const config = withDefaultRelayConfig({
        name: "legacy-conv",
        entryAddresses: { ipv4: "203.0.113.10" },
        exitAddresses: { ipv4: "203.0.113.11", tlsName: "exit.example.test" },
        cdnFallback: { enabled: false },
      });
      const secrets = await generateRelayPairSecrets();
      const enc = await encryptRelaySecrets(masterKey, secrets);
      wdb.run(
        `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, last_apply_at)
         VALUES (1, 'legacy-conv', ?, ?, ?, ?, ?, '2020-01-01T00:00:00Z')`,
        [entryId, exitId, JSON.stringify(config), enc.ciphertext, enc.nonce],
      );
      seedRelaySubscriber(wdb, { relayPairId: 1, displayName: "ro-dry", token: "tok-ro" });
      const row = wdb
        .query<ConversionRow, [number]>(
          `SELECT id, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, last_apply_at
           FROM relay_pairs WHERE id = 1`,
        )
        .get(1)!;
      wdb.close();
      const before = readFileSync(dbPath);
      const ro = new Database(dbPath, { readonly: true });
      attachFieldCodec(ro, masterKey);
      const preview = await buildConversionDryRun({ db: ro, masterKey, row });
      expect(preview.allocatedPorts.entry.hy2?.port).toBeGreaterThan(0);
      ro.close();
      const after = readFileSync(dbPath);
      expect(Buffer.compare(before, after)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("dry-run tolerates >64 KiB ss probe stdout", async () => {
    const { db, row, masterKey } = legacyPairFixture();
    await seedSecrets(db, masterKey);
    await seedProfileSsh(db, masterKey);
    const big = buildLargeSsProbeStdout();
    expect(Buffer.byteLength(big, "utf8")).toBeGreaterThan(64 * 1024);
    const baseSsh = buildConversionSshMock({ domain: "exit.example.test" });
    const sshExec: import("../vpn/sshExec").SshExecFn = async (a, b) => {
      const args = b ?? (a as { remoteScript: string });
      const script = args.remoteScript ?? "";
      if (script.includes("ss -H")) {
        return { code: 0, stdout: big, stderr: "" };
      }
      return baseSsh(a, b);
    };
    const preview = await buildConversionDryRun({
      db,
      masterKey,
      row: reloadRow(db),
      sshExec,
    });
    expect(preview.busyPorts.entry.length).toBeGreaterThan(0);
  });
});