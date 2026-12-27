import type { Database } from "bun:sqlite";
import { effectiveCdnFallback } from "../../cdnEndpoints/effective";
import type { RelayPairConfig } from "../types";
import { embeddedCdnPairsOnExit, embeddedPairsOnExitDomain } from "./domains";
import type { AppendCdnFallbackOpts } from "./render";
import { cdnDeliveryDomainResolved } from "./schema";

export function computeCdnRenderAppend(
  db: Database,
  relayPairId: number,
  exitProfileId: number,
  config: RelayPairConfig,
): AppendCdnFallbackOpts {
  const managed = embeddedCdnPairsOnExit(db, exitProfileId).filter((p) => !p.skipNginxOrigin);
  const multiCdnOnExit = managed.length > 1;
  let edgeTokenOwnerPairId = relayPairId;
  const cf = effectiveCdnFallback(db, config);
  const domain = cf ? cdnDeliveryDomainResolved(cf) : undefined;
  if (domain) {
    const owners = embeddedPairsOnExitDomain(db, exitProfileId, domain)
      .filter((p) => !p.skipNginxOrigin)
      .map((p) => p.relayPairId)
      .sort((a, b) => a - b);
    edgeTokenOwnerPairId = owners[0] ?? relayPairId;
  }
  return { relayPairId, exitProfileId, multiCdnOnExit, edgeTokenOwnerPairId };
}