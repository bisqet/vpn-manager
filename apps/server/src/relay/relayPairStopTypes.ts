export type StoppedUnitRecord = {
  unit: string;
  enabled: boolean;
  active: boolean;
};

export type StoppedUnitsSnapshot = {
  entry: StoppedUnitRecord[];
  exit: StoppedUnitRecord[];
};

export function parseStoppedUnitsJson(raw: string | null): StoppedUnitsSnapshot | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as StoppedUnitsSnapshot;
    if (!Array.isArray(parsed.entry) || !Array.isArray(parsed.exit)) return null;
    return parsed;
  } catch {
    return null;
  }
}