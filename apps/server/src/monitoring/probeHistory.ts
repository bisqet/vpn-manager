import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ProbeSample } from "./types";
import type { MonitoredTargetId } from "./types";
import { targetKey } from "./types";

const MAX_BYTES = 5 * 1024 * 1024;

export function historyPathForDatabase(databasePath: string): string {
  const base = databasePath === ":memory:" ? join(process.cwd(), "data") : dirname(databasePath);
  return join(base, "monitoring", "probe-history.jsonl");
}

export type HistoryLine = {
  target: MonitoredTargetId;
  sample: ProbeSample;
};

export async function appendProbeHistory(databasePath: string, line: HistoryLine): Promise<void> {
  const path = historyPathForDatabase(databasePath);
  await mkdir(dirname(path), { recursive: true });
  const file = Bun.file(path);
  if (await file.exists()) {
    const size = file.size;
    if (size > MAX_BYTES) {
      const text = await file.text();
      const lines = text.trim().split("\n");
      const keep = lines.slice(-Math.floor(lines.length / 2));
      await Bun.write(path, `${keep.join("\n")}\n`);
    }
  }
  const payload = JSON.stringify({ k: targetKey(line.target), ...line.sample });
  await Bun.write(path, `${payload}\n`, { append: true });
}