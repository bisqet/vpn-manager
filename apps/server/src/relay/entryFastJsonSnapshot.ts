/** Re-emit imported entry fast.json verbatim (snapshot secrets stay in snapshot). */
export function entryFastJsonFromSnapshot(snapshot: string): string {
  return snapshot.endsWith("\n") ? snapshot : `${snapshot}\n`;
}