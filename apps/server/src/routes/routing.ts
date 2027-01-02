import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { Hono } from "hono";
import { entryHopWantsEarlyTermination, loadChainRouting } from "../relay/chainRoutingCompile";
import {
  applyRoutingProfileToExitSidecars,
  assessRoutingExitApplyScope,
} from "../relay/relayRoutingExitApply";
import { applyEntryTermination } from "../relay/relayEntryTerminationApply";
import { withRelayPairMutationLock } from "../relay/relayPairMutationLock";
import { findRelayPairForChain } from "../users/userProvisioning";
import {
  beginRoutingApplyJob,
  failRoutingApplyJob,
  finishRoutingApplyJob,
  getRoutingApplyJob,
} from "../relay/routingApplyJobs";
import { assertValidCidr } from "../rules/cidr";
import { assertValidDomainRule, normalizeDomainSuffix } from "../rules/domain";
import type { SshExecFn } from "../vpn/sshExec";
import { afterSubscriptionCacheMutation } from "../subscriptions/subscriptionCacheInvalidate";

type DefaultAction = "use_chain" | "direct" | "block";
type TerminationMode = "exit_only" | "early_terminate";
type HopNetworkEnvironment = "free" | "censored" | "auto";
type MatchKind = "domain" | "cidr";
type RuleAction = "direct" | "use_chain" | "block";

type RoutingRuleDto = {
  id: number;
  position: number;
  matchKind: MatchKind;
  matchValue: string;
  action: RuleAction;
};

type RoutingProfileDto = {
  id: number;
  name: string;
  chainHopId: number;
  chainId: number;
  defaultAction: DefaultAction;
  terminationMode: TerminationMode;
  isTerminalHop: boolean;
  hopNetworkEnvironment: HopNetworkEnvironment;
  rules: RoutingRuleDto[];
};

type RoutingProfileRow = {
  routing_profile_id: number;
  routing_profile_name: string;
  chain_hop_id: number;
  chain_id: number;
  default_action: DefaultAction;
  termination_mode: TerminationMode;
  network_environment: HopNetworkEnvironment;
  rule_id: number | null;
  rule_position: number | null;
  rule_match_kind: MatchKind | null;
  rule_match_value: string | null;
  rule_action: RuleAction | null;
};

type RoutingRuleInput = {
  matchKind: MatchKind;
  matchValue: string;
  action: RuleAction;
};

type RoutingPatchBody = {
  defaultAction: DefaultAction;
  terminationMode?: TerminationMode;
  rules: RoutingRuleInput[];
};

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

function isDefaultAction(value: unknown): value is DefaultAction {
  return value === "use_chain" || value === "direct" || value === "block";
}

function isTerminationMode(value: unknown): value is TerminationMode {
  return value === "exit_only" || value === "early_terminate";
}

function isTerminalRoutingProfile(db: Database, routingProfileId: number): boolean {
  const row = db
    .query<{ ok: number }, [number]>(
      `SELECT 1 AS ok
       FROM routing_profiles rp
       JOIN chain_hops ch ON ch.id = rp.chain_hop_id
       WHERE rp.id = ?
         AND ch.position = (
           SELECT MAX(mx.position) FROM chain_hops mx WHERE mx.chain_id = ch.chain_id
         )`,
    )
    .get(routingProfileId);
  return row !== null && row !== undefined;
}

function isMatchKind(value: unknown): value is MatchKind {
  return value === "domain" || value === "cidr";
}

function isRuleAction(value: unknown): value is RuleAction {
  return value === "direct" || value === "use_chain" || value === "block";
}

function validatePatchBody(body: unknown):
  | { ok: true; value: RoutingPatchBody }
  | { ok: false; error: string } {
  if (!isRecord(body) || !isDefaultAction(body.defaultAction) || !Array.isArray(body.rules)) {
    return { ok: false, error: "Invalid routing payload" };
  }

  if (body.terminationMode !== undefined && !isTerminationMode(body.terminationMode)) {
    return { ok: false, error: "Invalid routing payload" };
  }

  const rules: RoutingRuleInput[] = [];
  for (const rule of body.rules) {
    if (
      !isRecord(rule) ||
      !isMatchKind(rule.matchKind) ||
      typeof rule.matchValue !== "string" ||
      !isRuleAction(rule.action)
    ) {
      return { ok: false, error: "Invalid routing payload" };
    }

    rules.push({
      matchKind: rule.matchKind,
      matchValue: rule.matchValue,
      action: rule.action,
    });
  }

  return {
    ok: true,
    value: {
      defaultAction: body.defaultAction,
      ...(body.terminationMode !== undefined ? { terminationMode: body.terminationMode } : {}),
      rules,
    },
  };
}

function normalizeRule(rule: RoutingRuleInput): RoutingRuleInput {
  if (rule.matchKind === "domain") {
    const normalized = normalizeDomainSuffix(rule.matchValue);
    assertValidDomainRule(normalized);
    return {
      ...rule,
      matchValue: normalized,
    };
  }

  assertValidCidr(rule.matchValue);
  return rule;
}

function enrichRoutingProfile(
  db: Database,
  profile: Omit<RoutingProfileDto, "isTerminalHop" | "hopNetworkEnvironment"> & {
    hopNetworkEnvironment?: HopNetworkEnvironment;
  },
): RoutingProfileDto {
  const terminal = isTerminalRoutingProfile(db, profile.id);
  return {
    ...profile,
    isTerminalHop: terminal,
    hopNetworkEnvironment: profile.hopNetworkEnvironment ?? "auto",
  };
}

function mapRoutingProfile(rows: RoutingProfileRow[]): RoutingProfileDto | null {
  if (rows.length === 0) {
    return null;
  }

  return {
    id: rows[0].routing_profile_id,
    name: rows[0].routing_profile_name,
    chainHopId: rows[0].chain_hop_id,
    chainId: rows[0].chain_id,
    defaultAction: rows[0].default_action,
    terminationMode: rows[0].termination_mode ?? "exit_only",
    isTerminalHop: false,
    hopNetworkEnvironment: rows[0].network_environment ?? "auto",
    rules: rows.flatMap((row) => {
      if (
        row.rule_id === null ||
        row.rule_position === null ||
        row.rule_match_kind === null ||
        row.rule_match_value === null ||
        row.rule_action === null
      ) {
        return [];
      }

      return [
        {
          id: row.rule_id,
          position: row.rule_position,
          matchKind: row.rule_match_kind,
          matchValue: row.rule_match_value,
          action: row.rule_action,
        },
      ];
    }),
  };
}

const routingProfileSelectSql = `SELECT
        rp.id AS routing_profile_id,
        rp.name AS routing_profile_name,
        rp.chain_hop_id AS chain_hop_id,
        ch.chain_id AS chain_id,
        rp.default_action AS default_action,
        rp.termination_mode AS termination_mode,
        vp.network_environment AS network_environment,
        r.id AS rule_id,
        r.position AS rule_position,
        r.match_kind AS rule_match_kind,
        r.match_value AS rule_match_value,
        r.action AS rule_action
      FROM routing_profiles rp
      JOIN chain_hops ch ON ch.id = rp.chain_hop_id
      JOIN vpn_profiles vp ON vp.id = ch.vpn_profile_id
      LEFT JOIN rules r ON r.routing_profile_id = rp.id`;

function getRoutingProfileByChainHopId(db: Database, chainHopId: number): RoutingProfileDto | null {
  const rows = db
    .query<RoutingProfileRow, [number]>(
      `${routingProfileSelectSql}
      WHERE rp.chain_hop_id = ?
      ORDER BY r.position ASC, r.id ASC`,
    )
    .all(chainHopId);

  const mapped = mapRoutingProfile(rows);
  return mapped ? enrichRoutingProfile(db, mapped) : null;
}

function getRoutingProfileById(db: Database, routingProfileId: number): RoutingProfileDto | null {
  const rows = db
    .query<RoutingProfileRow, [number]>(
      `${routingProfileSelectSql}
      WHERE rp.id = ?
      ORDER BY r.position ASC, r.id ASC`,
    )
    .all(routingProfileId);

  const mapped = mapRoutingProfile(rows);
  return mapped ? enrichRoutingProfile(db, mapped) : null;
}

export function routingRoutes(
  db: Database,
  opts?: { masterKey?: Uint8Array; sshExec?: SshExecFn },
) {
  const app = new Hono();

  app.get("/apply-jobs/:jobId", (c) => {
    const jobId = c.req.param("jobId").trim();
    if (!jobId) {
      return c.json({ error: "Invalid job id" }, 400);
    }
    const job = getRoutingApplyJob(jobId);
    if (!job) {
      return c.json({ error: "Apply job not found" }, 404);
    }
    return c.json(job);
  });

  app.get("/by-hop/:chainHopId", (c) => {
    const chainHopId = parseId(c.req.param("chainHopId"));
    if (chainHopId === null) {
      return c.json({ error: "Invalid chain hop id" }, 400);
    }

    const routingProfile = getRoutingProfileByChainHopId(db, chainHopId);
    if (!routingProfile) {
      return c.json({ error: "Routing profile not found" }, 404);
    }

    return c.json(routingProfile);
  });

  app.patch("/:routingProfileId", async (c) => {
    const routingProfileId = parseId(c.req.param("routingProfileId"));
    if (routingProfileId === null) {
      return c.json({ error: "Invalid routing profile id" }, 400);
    }

    const existing = getRoutingProfileById(db, routingProfileId);
    if (!existing) {
      return c.json({ error: "Routing profile not found" }, 404);
    }

    const body = await readJson(c);
    const parsed = validatePatchBody(body);
    if (!parsed.ok) {
      return c.json({ error: parsed.error }, 400);
    }

    const terminal = isTerminalRoutingProfile(db, routingProfileId);
    const nextTerminationMode = parsed.value.terminationMode ?? existing.terminationMode;
    const nextDefaultAction = parsed.value.defaultAction ?? existing.defaultAction;

    if (
      !terminal &&
      nextTerminationMode === "early_terminate" &&
      nextDefaultAction === "direct"
    ) {
      return c.json(
        {
          error:
            "early_terminate on the entry hop cannot use defaultAction direct; use use_chain and add explicit direct rules for local probes.",
        },
        400,
      );
    }

    if (parsed.value.defaultAction === "use_chain" && terminal) {
      return c.json(
        { error: "Terminal hop cannot use defaultAction use_chain; use direct or block." },
        400,
      );
    }

    if (terminal && nextTerminationMode === "early_terminate") {
      return c.json({ error: "Terminal hop always terminates traffic on exit." }, 400);
    }

    let normalizedRules: RoutingRuleInput[];
    try {
      normalizedRules = parsed.value.rules.map(normalizeRule);
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : "Invalid routing payload" },
        400,
      );
    }

    db.exec("BEGIN");
    try {
      if (parsed.value.terminationMode !== undefined) {
        db.query("UPDATE routing_profiles SET default_action = ?, termination_mode = ? WHERE id = ?").run(
          parsed.value.defaultAction,
          parsed.value.terminationMode,
          routingProfileId,
        );
      } else {
        db.query("UPDATE routing_profiles SET default_action = ? WHERE id = ?").run(
          parsed.value.defaultAction,
          routingProfileId,
        );
      }
      db.query("DELETE FROM rules WHERE routing_profile_id = ?").run(routingProfileId);

      for (const [position, rule] of normalizedRules.entries()) {
        db.query(
          "INSERT INTO rules (routing_profile_id, position, match_kind, match_value, action) VALUES (?, ?, ?, ?, ?)",
        ).run(routingProfileId, position, rule.matchKind, rule.matchValue, rule.action);
      }

      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    return c.json(getRoutingProfileById(db, routingProfileId)!);
  });

  app.post("/:routingProfileId/apply", async (c) => {
    const routingProfileId = parseId(c.req.param("routingProfileId"));
    if (routingProfileId === null) {
      return c.json({ error: "Invalid routing profile id" }, 400);
    }

    const profile = getRoutingProfileById(db, routingProfileId);
    if (!profile) {
      return c.json({ error: "Routing profile not found" }, 404);
    }

    const masterKey = opts?.masterKey;
    if (!masterKey) {
      return c.json({ error: "Server master key is not configured" }, 500);
    }

    const sync =
      c.req.query("sync") === "1" ||
      c.req.query("sync") === "true" ||
      c.req.header("x-routing-apply-sync") === "1";

    const scope = assessRoutingExitApplyScope({ db, chainId: profile.chainId });
    if (scope.kind === "subscriptions_only") {
      if (masterKey) void afterSubscriptionCacheMutation(db, masterKey);
      return c.json({
        ok: true,
        appliedTo: "subscriptions_only",
        message: scope.message,
      });
    }

    const compiled = loadChainRouting(db, profile.chainId);
    const pairForLock = findRelayPairForChain(db, profile.chainId);
    const entryTerminationFirst =
      compiled.entry?.terminationMode === "early_terminate" ||
      entryHopWantsEarlyTermination({
        entry: compiled.entry,
        exit: compiled.exit,
      });
    const runApply = () =>
      withRelayPairMutationLock(pairForLock?.pair_id ?? 0, async () => {
        const applyExit = () =>
          applyRoutingProfileToExitSidecars({
            db,
            masterKey,
            chainId: profile.chainId,
            entryRouting: compiled.entry,
            exitRouting: compiled.exit,
            sshExec: opts?.sshExec,
          });
        const applyEntry = () =>
          pairForLock
            ? applyEntryTermination({
                db,
                masterKey,
                chainId: profile.chainId,
                sshExec: opts?.sshExec,
              })
            : Promise.resolve({
                mode: "exit_only" as const,
                changed: false,
                restartedUnits: [] as string[],
              });
        if (entryTerminationFirst) {
          const entryResult = await applyEntry();
          const exitResult = await applyExit();
          return { ...exitResult, entryTermination: entryResult };
        }
        const exitResult = await applyExit();
        const entryResult = await applyEntry();
        return { ...exitResult, entryTermination: entryResult };
      });

    if (sync) {
      try {
        const result = await runApply();
        void afterSubscriptionCacheMutation(db, masterKey);
        return c.json(result);
      } catch (error) {
        return c.json(
          { error: error instanceof Error ? error.message : "Failed to apply routing to servers" },
          502,
        );
      }
    }

    const jobId = beginRoutingApplyJob(routingProfileId);
    void (async () => {
      try {
        const result = await runApply();
        void afterSubscriptionCacheMutation(db, masterKey);
        finishRoutingApplyJob(jobId, result);
      } catch (error) {
        failRoutingApplyJob(
          jobId,
          error instanceof Error ? error.message : "Failed to apply routing to servers",
        );
      }
    })();

    return c.json({ ok: true, jobId, status: "running" as const }, 202);
  });

  return app;
}