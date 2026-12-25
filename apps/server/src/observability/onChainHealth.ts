import { failureRatePercent } from "./onChainHourlyRing";

export type OnChainWindowStats = {
  requests: number;
  failures: number;
  failureRatePct: number | null;
  successRatePct: number | null;
};

export function computeOnChainWindowStats(requests: number, failures: number): OnChainWindowStats {
  const failureRatePct = failureRatePercent(requests, failures);
  const successRatePct =
    failureRatePct == null ? null : Math.round((100 - failureRatePct) * 10) / 10;
  return { requests, failures, failureRatePct, successRatePct };
}

/** Degrade synthetic probe availability when on-chain failures dominate. */
export function combineProbeAndOnChainPct(
  probePct: number | null,
  onChainSuccessPct: number | null,
): number | null {
  if (probePct == null && onChainSuccessPct == null) return null;
  if (probePct == null) return onChainSuccessPct;
  if (onChainSuccessPct == null) return probePct;
  return Math.min(probePct, onChainSuccessPct);
}