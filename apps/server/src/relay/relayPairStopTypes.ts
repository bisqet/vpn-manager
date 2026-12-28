export type StoppedUnitRecord = {
  unit: string;
  enabled: boolean;
  active: boolean;
};

export type StoppedUnitsSnapshot = {
  entry: StoppedUnitRecord[];
  exit: StoppedUnitRecord[];
  complete: boolean;
  cdnMarkerService: string | null;
};

export function emptyStoppedSnapshot(): StoppedUnitsSnapshot {
  return { entry: [], exit: [], complete: false, cdnMarkerService: null };
}

export function parseStoppedUnitsJson(raw: string | null): StoppedUnitsSnapshot | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoppedUnitsSnapshot>;
    if (!Array.isArray(parsed.entry) || !Array.isArray(parsed.exit)) return null;
    return {
      entry: parsed.entry,
      exit: parsed.exit,
      complete: parsed.complete === true,
      cdnMarkerService:
        typeof parsed.cdnMarkerService === "string" ? parsed.cdnMarkerService : null,
    };
  } catch {
    return null;
  }
}

export function relayPairStopIncomplete(stoppedAt: string | null, rawSnapshot: string | null): boolean {
  if (!stoppedAt) return false;
  const snap = parseStoppedUnitsJson(rawSnapshot);
  return snap != null && !snap.complete;
}

export function unitNamesFromSnapshot(snapshot: StoppedUnitsSnapshot, side: "entry" | "exit"): string[] {
  return snapshot[side].map((r) => r.unit);
}