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
  /** Config snapshot before commit (no allocatedPorts / no legacyConversion). */
  legacySnapshot: z.record(z.unknown()),
  /** Last isolated apply backup stamp from stage apply (rollback helper). */
  stageBackupStamp: z.string().min(1).optional(),
  /** Subscriber link lines (base64) per id before subscription switch. */
  subscriberSnapshots: z
    .record(z.string(), z.object({ linksB64Lines: z.string(), switchedAt: z.string().min(1).optional() }))
    .optional(),
});

export type LegacyConversionState = z.infer<typeof legacyConversionStateSchema>;
export type LegacyConversion = z.infer<typeof legacyConversionSchema>;