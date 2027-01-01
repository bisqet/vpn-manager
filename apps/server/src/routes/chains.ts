import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { Hono } from "hono";
import { decryptSshCredential } from "../vpn/sshCredential";
import { resolveProfileSshEndpoint } from "../vpn/mgmtTunnelTransport";
import { decryptXuiSecretsJson } from "../crypto/xuiSecrets";
import { decryptRelaySecrets, encryptRelaySecrets } from "../relay/relaySecretsCrypto";
import { cdnFallbackEndpointSchema, type CdnFallbackEndpoint } from "../relay/cdnFallback/schema";
import {
  CdnDomainConflictError,
  CdnValidationError,
  persistRelayPairCdnUpdate,
  stripClientOnlyCdnPatch,
  writeRelayPairConfigAndSecrets,
  writeRelayPairConfigOnly,
} from "../relay/cdnFallback/routePersist";
import { getCdnEndpointRow } from "../cdnEndpoints/db";
import {
  buildChainRelaySummary,
  type ChainRelaySummary,
  deriveProfileNamePrefix,
  ipToSslipIo,
} from "../relay/chainLink";
import { withDefaultRelayConfig } from "../relay/defaults";
import { ensureVisionRealityMaterial, generateRelayPairSecrets } from "../relay/keys";
import { relayPairConfigSchema } from "../relay/types";
import { releasePortsForPair } from "../relay/portAllocator";
import { afterSubscriptionCacheMutation } from "../subscriptions/subscriptionCacheInvalidate";
import {
  buildEmbeddedCdnTeardownPlan,
  renderManagedCdnTeardownShellForExit,
} from "../relay/cdnFallback/cdnTeardown";
import {
  buildChainTeardownScript,
  pairTeardownScope,
  runHostTeardown,
  type TeardownHostResult,
} from "../relay/relayTeardown";
import { withRelayPairMutationLock } from "../relay/relayPairMutationLock";
import { removeRelayPairCdnMarkerIfPresent } from "../relay/relayPairStopStart";
import { getAppSettings } from "../db/appSettings";
import { buildExportV2, ExportNotFoundError } from "../export/buildExport";
import { buildPanelHttpsUrl } from "../net/panelAddress";
import { assertCanMutateProfile } from "../panel/panelRemoteFence";
import { mapPanelFenceError } from "../panel/panelFenceHttp";
import { buildSshExecUsingSpawn } from "../vpn/sshExec";
import { compensateCreatedInbounds } from "../xui/compensateChainProvision";
import { dialHostForVpnProfile } from "../xui/dialHostForVpnProfile";
import {
  type HopPanelContext,
  provisionMultihopChainClientAccess,
} from "../xui/provisionMultihopChainClientAccess";
import { runXuiUfwSyncWithRetries } from "../xui/runXuiUfwSync";

import {
  loadChainEnabledRelayProfileKinds,
  serializeChainEnabledRelayProfileKinds,
  validateStoredRelayProfileKindsInput,
} from "../relay/chainEnabledRelayProfiles";
import type { RelayProfileKind } from "../relay/relayProfileNames";
import { provisionPendingRelaySubscribersForChain } from "../users/userProvisioning";

type ChainListRow = {
  chain_id: number;
  chain_name: string;
  hop_id: number | null;
  hop_position: number | null;
  vpn_profile_id: number | null;
  vpn_label: string | null;
};

type ChainHopDto = {
  id: number;
  position: number;
  vpnProfileId: number;
  label: string;
};

type ChainDto = {
  id: number;
  name: string;
  vpnProfileIds: number[];
  hops: ChainHopDto[];
  /** Null means all catalog protocol profiles are enabled (upgrade default). */
  enabledRelayProfileKinds: RelayProfileKind[] | null;
  relay?: ChainRelaySummary;
};

type ChainCreateBody = {
  name: string;
  vpnProfileIds: number[];
  enabledRelayProfileKinds?: RelayProfileKind[] | null;
};

type ChainUpdateBody = {
  name?: string;
  vpnProfileIds?: number[];
  enabledRelayProfileKinds?: RelayProfileKind[] | null;
};

function routingProfileNameForHop(chainName: string, position: number) {
  return `${chainName} hop ${position}`;
}

async function readJson(c: Context) {
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}

function parseId(idParam: string): number | null {
  const id = Number(idParam);
  if (!Number.isInteger(id) || id < 1) {
    return null;
  }

  return id;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeName(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeVpnProfileIds(value: unknown): number[] | null {
  if (!Array.isArray(value)) {
    return null;
  }

  const ids: number[] = [];
  for (const item of value) {
    if (!Number.isInteger(item) || item < 1) {
      return null;
    }
    ids.push(item);
  }

  return ids;
}

function validateCreateBody(body: unknown):
  | { ok: true; value: ChainCreateBody }
  | { ok: false; error: string } {
  if (!isRecord(body)) {
    return { ok: false, error: "Invalid chain payload" };
  }

  const name = normalizeName(body.name);
  if (!name) {
    return { ok: false, error: "Invalid chain payload" };
  }

  const vpnProfileIds = normalizeVpnProfileIds(body.vpnProfileIds);
  if (!vpnProfileIds) {
    return { ok: false, error: "Invalid chain payload" };
  }

  const idsValidation = validateVpnProfileIds(vpnProfileIds);
  if (!idsValidation.ok) {
    return idsValidation;
  }

  const result: ChainCreateBody = { name, vpnProfileIds };
  if ("enabledRelayProfileKinds" in body) {
    const kindsResult = validateStoredRelayProfileKindsInput(body.enabledRelayProfileKinds);
    if (!kindsResult.ok) {
      return { ok: false, error: kindsResult.error };
    }
    result.enabledRelayProfileKinds = kindsResult.value;
  }

  return { ok: true, value: result };
}

function validateUpdateBody(body: unknown):
  | { ok: true; value: ChainUpdateBody }
  | { ok: false; error: string } {
  if (!isRecord(body)) {
    return { ok: false, error: "Invalid chain payload" };
  }

  const result: ChainUpdateBody = {};

  if ("name" in body) {
    const name = normalizeName(body.name);
    if (!name) {
      return { ok: false, error: "Invalid chain payload" };
    }
    result.name = name;
  }

  if ("vpnProfileIds" in body) {
    const vpnProfileIds = normalizeVpnProfileIds(body.vpnProfileIds);
    if (!vpnProfileIds) {
      return { ok: false, error: "Invalid chain payload" };
    }

    const idsValidation = validateVpnProfileIds(vpnProfileIds);
    if (!idsValidation.ok) {
      return idsValidation;
    }

    result.vpnProfileIds = vpnProfileIds;
  }

  if ("enabledRelayProfileKinds" in body) {
    const kindsResult = validateStoredRelayProfileKindsInput(body.enabledRelayProfileKinds);
    if (!kindsResult.ok) {
      return { ok: false, error: kindsResult.error };
    }
    result.enabledRelayProfileKinds = kindsResult.value;
  }

  return { ok: true, value: result };
}

function validateVpnProfileIds(ids: number[]):
  | { ok: true }
  | { ok: false; error: string } {
  if (ids.length === 0) {
    return { ok: false, error: "vpnProfileIds must contain at least one profile id" };
  }

  if (new Set(ids).size !== ids.length) {
    return { ok: false, error: "vpnProfileIds must be unique" };
  }

  return { ok: true };
}

function allVpnProfilesExist(db: Database, ids: number[]) {
  const placeholders = ids.map(() => "?").join(", ");
  const rows = db
    .query<{ id: number }, number[]>(
      `SELECT id
      FROM vpn_profiles
      WHERE id IN (${placeholders})`,
    )
    .all(...ids);

  return rows.length === ids.length;
}

function chainDtoFromRows(db: Database, rows: ChainListRow[]): ChainDto | null {
  if (rows.length === 0) {
    return null;
  }

  const hops: ChainHopDto[] = [];
  const vpnProfileIds: number[] = [];

  for (const row of rows) {
    if (
      row.hop_id === null ||
      row.hop_position === null ||
      row.vpn_profile_id === null ||
      row.vpn_label === null
    ) {
      continue;
    }

    hops.push({
      id: row.hop_id,
      position: row.hop_position,
      vpnProfileId: row.vpn_profile_id,
      label: row.vpn_label,
    });
    vpnProfileIds.push(row.vpn_profile_id);
  }

  const chainId = rows[0].chain_id;
  const dto: ChainDto = {
    id: chainId,
    name: rows[0].chain_name,
    vpnProfileIds,
    hops,
    enabledRelayProfileKinds: loadChainEnabledRelayProfileKinds(db, chainId),
  };
  if (hops.length === 2) {
    const relay = buildChainRelaySummary(db, hops[0].vpnProfileId, hops[1].vpnProfileId, chainId);
    if (relay) {
      dto.relay = relay;
    }
  }
  return dto;
}

function listChains(db: Database): ChainDto[] {
  const rows = db
    .query<ChainListRow>(
      `SELECT
        c.id AS chain_id,
        c.name AS chain_name,
        h.id AS hop_id,
        h.position AS hop_position,
        h.vpn_profile_id AS vpn_profile_id,
        vp.label AS vpn_label
      FROM chains c
      LEFT JOIN chain_hops h ON h.chain_id = c.id
      LEFT JOIN vpn_profiles vp ON vp.id = h.vpn_profile_id
      ORDER BY c.id ASC, h.position ASC, h.id ASC`,
    )
    .all();

  const chains = new Map<number, ChainListRow[]>();
  for (const row of rows) {
    let bucket = chains.get(row.chain_id);
    if (!bucket) {
      bucket = [];
      chains.set(row.chain_id, bucket);
    }
    bucket.push(row);
  }

  return [...chains.values()].flatMap((group) => {
    const dto = chainDtoFromRows(db, group);
    return dto ? [dto] : [];
  });
}

function getChainById(db: Database, id: number): ChainDto | null {
  const rows = db
    .query<ChainListRow, [number]>(
      `SELECT
        c.id AS chain_id,
        c.name AS chain_name,
        h.id AS hop_id,
        h.position AS hop_position,
        h.vpn_profile_id AS vpn_profile_id,
        vp.label AS vpn_label
      FROM chains c
      LEFT JOIN chain_hops h ON h.chain_id = c.id
      LEFT JOIN vpn_profiles vp ON vp.id = h.vpn_profile_id
      WHERE c.id = ?
      ORDER BY h.position ASC, h.id ASC`,
    )
    .all(id);

  return chainDtoFromRows(db, rows);
}

function insertRoutingProfilesForHops(db: Database, chainId: number, chainName: string, hopCount: number) {
  for (let position = 0; position < hopCount; position++) {
    const hopRow = db
      .query<{ id: number }, [number, number]>(
        "SELECT id FROM chain_hops WHERE chain_id = ? AND position = ?",
      )
      .get(chainId, position);
    if (!hopRow) {
      throw new Error("Expected chain_hops row after insert");
    }
    const isTerminalHop = position === hopCount - 1;
    const defaultAction = isTerminalHop ? "direct" : "use_chain";
    db.query("INSERT INTO routing_profiles (name, chain_hop_id, default_action) VALUES (?, ?, ?)").run(
      routingProfileNameForHop(chainName, position),
      hopRow.id,
      defaultAction,
    );
  }
}

export function chainsRoutes(
  db: Database,
  env: { masterKey: Uint8Array; sshExec?: import("../vpn/sshExec").SshExecFn },
) {
  const app = new Hono();
  const sshExec = env.sshExec ?? buildSshExecUsingSpawn();

  app.get("/", (c) => {
    return c.json(listChains(db));
  });

  app.post("/", async (c) => {
    const body = await readJson(c);
    const parsed = validateCreateBody(body);
    if (!parsed.ok) {
      return c.json({ error: parsed.error }, 400);
    }

    const { name, vpnProfileIds, enabledRelayProfileKinds } = parsed.value;
    if (!allVpnProfilesExist(db, vpnProfileIds)) {
      return c.json({ error: "vpnProfileIds must reference existing VPN profiles" }, 400);
    }

    let chainId = 0;

    db.exec("BEGIN");
    try {
      const serializedKinds = serializeChainEnabledRelayProfileKinds(enabledRelayProfileKinds ?? null);
      const chainResult = serializedKinds
        ? db.query("INSERT INTO chains (name, enabled_relay_profile_kinds) VALUES (?, ?)").run(name, serializedKinds)
        : db.query("INSERT INTO chains (name) VALUES (?)").run(name);
      chainId = Number(chainResult.lastInsertRowid);

      for (const [position, vpnProfileId] of vpnProfileIds.entries()) {
        db.query(
          "INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, ?, ?)",
        ).run(chainId, position, vpnProfileId);
      }

      insertRoutingProfilesForHops(db, chainId, name, vpnProfileIds.length);

      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    return c.json(getChainById(db, chainId)!, 201);
  });

  app.get("/:id/export", (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) {
      return c.json({ error: "Invalid chain id" }, 400);
    }

    try {
      const exportJson = buildExportV2(db, id);
      return new Response(JSON.stringify(exportJson), {
        headers: {
          "Content-Type": "application/json",
          "Content-Disposition": 'attachment; filename="vpn-manager.routing.v2.json"',
        },
      });
    } catch (error) {
      if (error instanceof ExportNotFoundError) {
        return c.json({ error: error.message }, 404);
      }
      throw error;
    }
  });

  app.post("/:id/generate-profile", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) {
      return c.json({ error: "Invalid chain id" }, 400);
    }

    const chain = getChainById(db, id);
    if (!chain) {
      return c.json({ error: "Chain not found" }, 404);
    }

    if (chain.hops.length === 0) {
      return c.json({ error: "Chain has no hops." }, 400);
    }

    const hops: HopPanelContext[] = [];
    const profileSshById = new Map<
      number,
      {
        host: string;
        ssh_port: number;
        ssh_user: string;
        ssh_password_ciphertext: Uint8Array | null;
        ssh_password_nonce: Uint8Array | null;
      }
    >();

    for (const hop of chain.hops) {
      const row =
        db
          .query<
            {
              operational_status: string;
              host: string;
              panel_hostname: string;
              xui_web_base_path: string | null;
              xui_panel_port: number | null;
              xui_secrets_ciphertext: Uint8Array | null;
              xui_secrets_nonce: Uint8Array | null;
              ssh_port: number;
              ssh_user: string;
              ssh_password_ciphertext: Uint8Array | null;
              ssh_password_nonce: Uint8Array | null;
            },
            [number]
          >(
            `SELECT operational_status, host, panel_hostname, xui_web_base_path, xui_panel_port,
                    xui_secrets_ciphertext, xui_secrets_nonce,
                    ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce
             FROM vpn_profiles WHERE id = ?`,
          )
          .get(hop.vpnProfileId) ?? null;

      if (
        !row ||
        row.operational_status !== "working" ||
        !row.xui_secrets_ciphertext ||
        !row.xui_secrets_nonce
      ) {
        return c.json({ error: "VPN profile must be working with stored panel credentials." }, 409);
      }

      let secrets;
      try {
        secrets = await decryptXuiSecretsJson(env.masterKey, row.xui_secrets_ciphertext, row.xui_secrets_nonce);
      } catch {
        return c.json({ error: "VPN profile must be working with stored panel credentials." }, 409);
      }

      if (secrets.v !== 1) {
        return c.json({ error: "VPN profile must be working with stored panel credentials." }, 409);
      }

      const panelPort = row.xui_panel_port == null ? null : Number(row.xui_panel_port);
      const panelUrl = buildPanelHttpsUrl(row.panel_hostname, row.xui_web_base_path, panelPort);
      if (!panelUrl) {
        return c.json({ error: "Panel URL is not available for this profile." }, 409);
      }

      hops.push({
        panelBaseUrl: panelUrl,
        adminUsername: secrets.adminUsername,
        adminPassword: secrets.adminPassword,
        dialHost: dialHostForVpnProfile({
          panel_hostname: row.panel_hostname,
          host: row.host,
        }),
      });

      if (!profileSshById.has(hop.vpnProfileId)) {
        profileSshById.set(hop.vpnProfileId, {
          host: row.host,
          ssh_port: Number(row.ssh_port),
          ssh_user: row.ssh_user,
          ssh_password_ciphertext: row.ssh_password_ciphertext,
          ssh_password_nonce: row.ssh_password_nonce,
        });
      }
    }

    try {
      const result = await provisionMultihopChainClientAccess({
        chainId: id,
        hops,
        fetchFn: globalThis.fetch,
      });

      const appSettings = getAppSettings(db);
      const responsePayload = {
        vlessShareLink: result.vlessShareLink,
        subscriptionUrl: result.subscriptionUrl,
      };

      if (!appSettings.vpnSshEnabled) {
        return c.json(responsePayload);
      }

      const orderedProfileIds: number[] = [];
      const seenProfileIds = new Set<number>();
      for (const hop of chain.hops) {
        if (!seenProfileIds.has(hop.vpnProfileId)) {
          seenProfileIds.add(hop.vpnProfileId);
          orderedProfileIds.push(hop.vpnProfileId);
        }
      }

      try {
        for (const profileId of orderedProfileIds) {
          const sshRow = profileSshById.get(profileId);
          if (!sshRow?.ssh_password_ciphertext || !sshRow.ssh_password_nonce) {
            throw new Error("VPN profile SSH password is not available.");
          }
          const credential = await decryptSshCredential(
            env.masterKey,
            sshRow.ssh_password_ciphertext,
            sshRow.ssh_password_nonce,
          );
          const ep = await resolveProfileSshEndpoint(db, profileId, {
            host: sshRow.host,
            port: sshRow.ssh_port,
          });
          await runXuiUfwSyncWithRetries({
            host: ep.host,
            port: ep.port,
            user: sshRow.ssh_user,
            credential,
            knownHostsFile: appSettings.sshKnownHostsFile,
            sshExec,
            timeoutMs: 60_000,
          });
        }
      } catch (e) {
        try {
          await compensateCreatedInbounds({
            createdInbounds: result.createdInbounds,
            fetchFn: globalThis.fetch,
          });
        } catch (comp) {
          throw comp;
        }
        return c.json({ error: "Firewall sync failed." }, 502);
      }
      return c.json(responsePayload);
    } catch (e) {
      // Do not forward panel or transport exception text to the client (avoid leaking internals).
      return c.json({ error: "Panel request failed." }, 502);
    }
  });

  app.post("/:id/relay", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) {
      return c.json({ error: "Invalid chain id" }, 400);
    }

    const chain = getChainById(db, id);
    if (!chain) {
      return c.json({ error: "Chain not found" }, 404);
    }

    if (chain.hops.length !== 2) {
      return c.json({ error: "Relay setup requires a 2-hop chain (Entry -> Exit)" }, 400);
    }

    const entryProfileId = chain.hops[0].vpnProfileId;
    const exitProfileId = chain.hops[1].vpnProfileId;

    const entryProfile = db
      .query<{ id: number; label: string; host: string }, [number]>(
        "SELECT id, label, host FROM vpn_profiles WHERE id = ?",
      )
      .get(entryProfileId);
    const exitProfile = db
      .query<{ id: number; label: string; host: string }, [number]>(
        "SELECT id, label, host FROM vpn_profiles WHERE id = ?",
      )
      .get(exitProfileId);

    if (!entryProfile || !exitProfile) {
      return c.json({ error: "Entry or exit VPN profile not found" }, 404);
    }

    const body = await readJson(c);
    let parsedCdnFallbackPatch: Partial<CdnFallbackEndpoint> | null | undefined;
    if (isRecord(body) && "cdnFallback" in body && body.cdnFallback !== undefined) {
      if (body.cdnFallback === null) {
        parsedCdnFallbackPatch = null;
      } else if (isRecord(body.cdnFallback)) {
        const parsed = cdnFallbackEndpointSchema.partial().safeParse(stripClientOnlyCdnPatch(body.cdnFallback));
        if (!parsed.success) {
          return c.json({ error: "Invalid cdnFallback configuration" }, 400);
        }
        const raw = parsed.data;
        if (raw.enabled === true && typeof raw.deliveryDomain === "string" && !raw.deliveryDomain.trim()) {
          return c.json({ error: "Delivery domain is required when CDN bypass is enabled" }, 400);
        }
        parsedCdnFallbackPatch = raw;
      } else {
        return c.json({ error: "Invalid cdnFallback configuration" }, 400);
      }
    }

    let parsedCdnEndpointId: number | null | undefined;
    if (isRecord(body) && "cdnEndpointId" in body) {
      const raw = body.cdnEndpointId;
      if (raw === null) {
        parsedCdnEndpointId = null;
      } else if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) {
        if (!getCdnEndpointRow(db, raw)) {
          return c.json({ error: "cdnEndpointId not found" }, 400);
        }
        parsedCdnEndpointId = raw;
      } else {
        return c.json({ error: "Invalid cdnEndpointId" }, 400);
      }
    }

    const existingPair = db
      .query<{ id: number; config_json: string }, [number, number]>(
        "SELECT id, config_json FROM relay_pairs WHERE entry_profile_id = ? AND exit_profile_id = ?",
      )
      .get(entryProfileId, exitProfileId);

    if (existingPair) {
      if (parsedCdnFallbackPatch !== undefined || parsedCdnEndpointId !== undefined) {
        try {
          const existingConfig = relayPairConfigSchema.parse(JSON.parse(existingPair.config_json));
          const secretsRow = db
            .query<{ secrets_ciphertext: Uint8Array; secrets_nonce: Uint8Array }, [number]>(
              "SELECT secrets_ciphertext, secrets_nonce FROM relay_pairs WHERE id = ?",
            )
            .get(existingPair.id);
          if (!secretsRow?.secrets_ciphertext || !secretsRow.secrets_nonce) {
            return c.json({ error: "Relay pair secrets missing" }, 500);
          }
          let config = existingConfig;
          let secrets = await decryptRelaySecrets(
            env.masterKey,
            secretsRow.secrets_ciphertext,
            secretsRow.secrets_nonce,
          );
          if (parsedCdnEndpointId !== undefined) {
            config = relayPairConfigSchema.parse({ ...config, cdnEndpointId: parsedCdnEndpointId });
          }
          if (parsedCdnFallbackPatch !== undefined) {
            const updated = await persistRelayPairCdnUpdate(db, env.masterKey, {
              relayPairId: existingPair.id,
              entryProfileId,
              exitProfileId,
              config,
              secrets,
              patch: parsedCdnFallbackPatch,
            });
            config = updated.config;
            secrets = updated.secrets;
            if (updated.wroteSecrets) {
              await writeRelayPairConfigAndSecrets(db, env.masterKey, existingPair.id, config, secrets);
            } else {
              await writeRelayPairConfigOnly(db, existingPair.id, config);
            }
          } else {
            await writeRelayPairConfigOnly(db, existingPair.id, config);
          }
        } catch (e) {
          if (e instanceof CdnValidationError) {
            return c.json({ error: e.message }, 400);
          }
          if (e instanceof CdnDomainConflictError) {
            return c.json({ error: e.message }, 409);
          }
          throw e;
        }
      }
      await provisionPendingRelaySubscribersForChain({
        db,
        masterKey: env.masterKey,
        sshExec,
        chainId: id,
        deferRelayApply: true,
      });
      return c.json({
        chain: getChainById(db, id)!,
        relayPairId: existingPair.id,
        created: false,
      });
    }

    const entryIpv4 = entryProfile.host.trim();
    const exitIpv4 = exitProfile.host.trim();
    const config = withDefaultRelayConfig({
      name: chain.name,
      profileNamePrefix: deriveProfileNamePrefix(exitProfile.label, chain.name),
      shareBackbone: true,
      entryUserspaceWireguard: true,
      entryAddresses: {
        ipv4: entryIpv4,
        tlsName: ipToSslipIo(entryIpv4),
      },
      exitAddresses: {
        ipv4: exitIpv4,
        wanInterface: "ens3",
        tlsName: ipToSslipIo(exitIpv4),
      },
      ...(parsedCdnEndpointId !== undefined ? { cdnEndpointId: parsedCdnEndpointId } : {}),
    });
    let createConfig = relayPairConfigSchema.parse(config);

    let secrets = await ensureVisionRealityMaterial(await generateRelayPairSecrets());
    const enc = await encryptRelaySecrets(env.masterKey, secrets);

    const inserted = db
      .query(
        `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(
        chain.name,
        entryProfileId,
        exitProfileId,
        JSON.stringify(createConfig),
        enc.ciphertext,
        enc.nonce,
      ) as { id: number };

    if (parsedCdnFallbackPatch !== undefined) {
      try {
        const updated = await persistRelayPairCdnUpdate(db, env.masterKey, {
          relayPairId: inserted.id,
          entryProfileId,
          exitProfileId,
          config: createConfig,
          secrets,
          patch: parsedCdnFallbackPatch,
        });
        createConfig = updated.config;
        secrets = updated.secrets;
        await writeRelayPairConfigAndSecrets(db, env.masterKey, inserted.id, createConfig, secrets);
      } catch (e) {
        db.query("DELETE FROM relay_pairs WHERE id = ?").run(inserted.id);
        if (e instanceof CdnValidationError) {
          return c.json({ error: e.message }, 400);
        }
        if (e instanceof CdnDomainConflictError) {
          return c.json({ error: e.message }, 409);
        }
        throw e;
      }
    }

    await provisionPendingRelaySubscribersForChain({
      db,
      masterKey: env.masterKey,
      sshExec,
      chainId: id,
      deferRelayApply: true,
    });

    return c.json(
      {
        chain: getChainById(db, id)!,
        relayPairId: inserted.id,
        created: true,
      },
      201,
    );
  });

  app.patch("/:id", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) {
      return c.json({ error: "Invalid chain id" }, 400);
    }

    const existing = getChainById(db, id);
    if (!existing) {
      return c.json({ error: "Chain not found" }, 404);
    }

    const body = await readJson(c);
    const parsed = validateUpdateBody(body);
    if (!parsed.ok) {
      return c.json({ error: parsed.error }, 400);
    }

    const nextName = parsed.value.name ?? existing.name;
    const nextVpnProfileIds = parsed.value.vpnProfileIds;

    if (nextVpnProfileIds && !allVpnProfilesExist(db, nextVpnProfileIds)) {
      return c.json({ error: "vpnProfileIds must reference existing VPN profiles" }, 400);
    }

    db.exec("BEGIN");
    try {
      if (parsed.value.name) {
        db.query("UPDATE chains SET name = ? WHERE id = ?").run(nextName, id);
      }

      if (parsed.value.enabledRelayProfileKinds !== undefined) {
        db.query("UPDATE chains SET enabled_relay_profile_kinds = ? WHERE id = ?").run(
          serializeChainEnabledRelayProfileKinds(parsed.value.enabledRelayProfileKinds),
          id,
        );
      }

      if (nextVpnProfileIds) {
        db.query("DELETE FROM chain_hops WHERE chain_id = ?").run(id);

        for (const [position, vpnProfileId] of nextVpnProfileIds.entries()) {
          db.query(
            "INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, ?, ?)",
          ).run(id, position, vpnProfileId);
        }

        insertRoutingProfilesForHops(db, id, nextName, nextVpnProfileIds.length);
      } else if (parsed.value.name) {
        const profiles = db
          .query<{ id: number; position: number }, [number]>(
            `SELECT rp.id, ch.position
             FROM routing_profiles rp
             JOIN chain_hops ch ON ch.id = rp.chain_hop_id
             WHERE ch.chain_id = ?
             ORDER BY ch.position ASC`,
          )
          .all(id);
        for (const row of profiles) {
          db.query("UPDATE routing_profiles SET name = ? WHERE id = ?").run(
            routingProfileNameForHop(nextName, row.position),
            row.id,
          );
        }
      }

      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    return c.json(getChainById(db, id)!);
  });

  app.delete("/:id", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) {
      return c.json({ error: "Invalid chain id" }, 400);
    }

    const existing = db.query("SELECT id FROM chains WHERE id = ?").get(id);
    if (!existing) {
      return c.json({ error: "Chain not found" }, 404);
    }

    const rawQueryCleanup = c.req.query("cleanupServers");
    const body = await readJson(c);
    const bodyCleanup =
      body && typeof body === "object" && "cleanupServers" in body
        ? Boolean((body as { cleanupServers?: unknown }).cleanupServers)
        : false;
    const cleanupServers =
      rawQueryCleanup === "1" || rawQueryCleanup === "true" || bodyCleanup;

    if (!cleanupServers) {
      db.query("DELETE FROM chains WHERE id = ?").run(id);
      void afterSubscriptionCacheMutation(db, env.masterKey, { clearActiveRelease: true });
      return c.json({ ok: true });
    }

    const hopProfiles = db
      .query<
        {
          position: number;
          id: number;
          label: string;
          host: string;
          ssh_port: number;
          ssh_user: string;
          ssh_password_ciphertext: Uint8Array;
          ssh_password_nonce: Uint8Array;
        },
        [number]
      >(
        `SELECT
          ch.position,
          vp.id,
          vp.label,
          vp.host,
          vp.ssh_port,
          vp.ssh_user,
          vp.ssh_password_ciphertext,
          vp.ssh_password_nonce
         FROM chain_hops ch
         JOIN vpn_profiles vp ON vp.id = ch.vpn_profile_id
         WHERE ch.chain_id = ?
         ORDER BY ch.position ASC, ch.id ASC`,
      )
      .all(id);

    const entryHop = hopProfiles[0];
    const exitHop = hopProfiles.length >= 2 ? hopProfiles[hopProfiles.length - 1] : undefined;

    let pairRow: { id: number; config_json: string } | null = null;
    let parsedConfig: import("../relay/types").RelayPairConfig | null = null;
    if (entryHop && exitHop) {
      pairRow =
        db
          .query<{ id: number; config_json: string }, [number, number]>(
            "SELECT id, config_json FROM relay_pairs WHERE entry_profile_id = ? AND exit_profile_id = ?",
          )
          .get(entryHop.id, exitHop.id) ?? null;
      if (pairRow) {
        try {
          const parsed = relayPairConfigSchema.safeParse(JSON.parse(pairRow.config_json));
          if (parsed.success) parsedConfig = parsed.data;
        } catch {
          /* ignore malformed config_json; proceed with default side teardown */
        }
      }
    }

    const knownHostsFile = getAppSettings(db).sshKnownHostsFile ?? undefined;

    const fenceHop = async (hop: (typeof hopProfiles)[number]) => {
      await assertCanMutateProfile(db, env.masterKey, sshExec, hop.id);
    };

    try {
      if (entryHop) await fenceHop(entryHop);
      if (exitHop && exitHop.id !== entryHop?.id) await fenceHop(exitHop);
    } catch (e) {
      const fenced = mapPanelFenceError(c, e);
      if (fenced) return fenced;
      throw e;
    }

    const runCleanup = async () => {
      if (pairRow) {
        await removeRelayPairCdnMarkerIfPresent({
          db,
          masterKey: env.masterKey,
          relayPairId: pairRow.id,
          sshExec,
        });
      }

    const tasks: Array<Promise<TeardownHostResult>> = [];

    const teardownScope =
      pairRow && entryHop && exitHop
        ? pairTeardownScope(db, pairRow.id, entryHop.id, exitHop.id, parsedConfig)
        : undefined;

    if (entryHop) {
      const entryScript = buildChainTeardownScript(
        parsedConfig,
        "entry",
        entryHop.ssh_port,
        teardownScope,
      );
      tasks.push(
        decryptSshCredential(
          env.masterKey,
          entryHop.ssh_password_ciphertext,
          entryHop.ssh_password_nonce,
        ).then((credential) =>
          runHostTeardown({
            profile: {
              id: entryHop.id,
              label: entryHop.label,
              host: entryHop.host,
              sshPort: entryHop.ssh_port,
              sshUser: entryHop.ssh_user,
            },
            credential,
            script: entryScript,
            side: "entry",
            sshExec,
            knownHostsFile,
          }),
        ),
      );
    }

    if (exitHop && exitHop.id !== entryHop?.id) {
      const cdnPlan =
        pairRow != null ? buildEmbeddedCdnTeardownPlan(db, pairRow.id, parsedConfig) : null;
      const cdnExitShell =
        pairRow != null
          ? await renderManagedCdnTeardownShellForExit(
              db,
              env.masterKey,
              pairRow.id,
              exitHop.id,
              parsedConfig,
            )
          : "";
      const skipNginxPaths =
        cdnPlan?.managed && cdnPlan.nginxConfName
          ? [`/etc/nginx/conf.d/${cdnPlan.nginxConfName}`]
          : undefined;
      const exitScript = buildChainTeardownScript(
        parsedConfig,
        "exit",
        exitHop.ssh_port,
        teardownScope,
        { exitAppendShell: cdnExitShell, skipNginxPaths },
      );
      tasks.push(
        decryptSshCredential(
          env.masterKey,
          exitHop.ssh_password_ciphertext,
          exitHop.ssh_password_nonce,
        ).then((credential) =>
          runHostTeardown({
            profile: {
              id: exitHop.id,
              label: exitHop.label,
              host: exitHop.host,
              sshPort: exitHop.ssh_port,
              sshUser: exitHop.ssh_user,
            },
            credential,
            script: exitScript,
            side: "exit",
            sshExec,
            knownHostsFile,
          }),
        ),
      );
    }

    const hosts = await Promise.all(tasks);

    db.exec("BEGIN");
    try {
      if (pairRow && entryHop && exitHop) {
        const shareBackbone = parsedConfig?.shareBackbone ?? true;
        releasePortsForPair(db, pairRow.id, {
          releaseSharedBackboneIfUnused: teardownScope?.includeSharedBackbone ?? !shareBackbone,
          entryProfileId: entryHop.id,
          exitProfileId: exitHop.id,
        });
        db.query("DELETE FROM relay_pairs WHERE id = ?").run(pairRow.id);
      } else if (pairRow) {
        db.query("DELETE FROM relay_pairs WHERE id = ?").run(pairRow.id);
      }
      db.query("DELETE FROM chains WHERE id = ?").run(id);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    return {
      ok: true,
      teardown: {
        attempted: true,
        hosts,
      },
    };
    };

    const result = pairRow
      ? await withRelayPairMutationLock(pairRow.id, runCleanup)
      : await runCleanup();
    void afterSubscriptionCacheMutation(db, env.masterKey, { clearActiveRelease: true });
    return c.json(result);
  });

  return app;
}
