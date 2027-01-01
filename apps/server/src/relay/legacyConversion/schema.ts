import { z } from "zod";
import { pairAllocatedPortsSchema } from "../pairAllocatedPortsSchema";

export const legacyConversionStateSchema = z.enum(["committed", "staged", "switched", "done"]);

export const legacyConversionSchema = z.object({
  state: legacyConversionStateSchema,
  /** Bind tier2 to the existing legacy nginx vhost on :2083; never write exit nginx during conversion. */
  reuseLegacyTier2Vhost: z.literal(true),
  committedAt: z.string().min(1),
  /** Isolated port plan from commit; not used for live subscription until switch promotes to {@link RelayPairConfig.allocatedPorts}. */
  pendingAllocatedPorts: pairAllocatedPortsSchema.optional(),
  stagedAt: z.string().min(1).optional(),
  switchedAt: z.string().min(1).optional(),
  cleanedAt: z.string().min(1).optional(),
  /** Host tier2 :12083 handover progress (crash-safe resume). */
  tier2Handover: z.enum(["stripped", "isolated_applied"]).optional(),
  /** Resolved from legacy unit ExecStart (not the stale /etc/vpn-backbone path). */
  resolvedLegacyExitXrayConfig: z.string().min(1).optional(),
  /** Tier2 :2083 curl baseline recorded before strip (status + bytes + header). */
  tier2NginxProbeBaseline: z
    .object({
      path: z.string().min(1),
      httpCode: z.number().int(),
      bodyB64: z.string(),
      headerLine: z.string(),
    })
    .optional(),
  /** Config snapshot before commit (no allocatedPorts / no legacyConversion). */
  legacySnapshot: z.record(z.unknown()),
  /** Last isolated apply backup stamp from stage apply (rollback helper). */
  stageBackupStamp: z.string().min(1).optional(),
  /** Subscriber stored artifacts per id before subscription switch (served by bundle API). */
  subscriberSnapshots: z
    .record(
      z.string(),
      z.object({
        linksB64Lines: z.string(),
        xrayJson: z.string(),
        singboxJson: z.string(),
        clashJson: z.string().nullable(),
        amneziawgConfig: z.string().nullable().optional(),
        switchedAt: z.string().min(1).optional(),
      }),
    )
    .optional(),
});

export type LegacyConversionState = z.infer<typeof legacyConversionStateSchema>;
export type LegacyConversion = z.infer<typeof legacyConversionSchema>;