import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WATCHDOG_SCRIPT_PATH } from "./constants";

export function renderBackboneWatchdogPy(): string {
  const path = join(import.meta.dir, "watchdog.py");
  return readFileSync(path, "utf8");
}

export const WATCHDOG_DEPLOY_PATH = WATCHDOG_SCRIPT_PATH;