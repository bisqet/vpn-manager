import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKBONE_STABILITY_MODULE_PATH, WATCHDOG_SCRIPT_PATH } from "./constants";

export function renderBackboneWatchdogPy(): string {
  const path = join(import.meta.dir, "watchdog.py");
  return readFileSync(path, "utf8");
}

export function renderBackboneStabilityPy(): string {
  const path = join(import.meta.dir, "stability.py");
  return readFileSync(path, "utf8");
}

export function renderBackboneAutoRegimePy(): string {
  const path = join(import.meta.dir, "auto_regime.py");
  return readFileSync(path, "utf8");
}

export const WATCHDOG_DEPLOY_PATH = WATCHDOG_SCRIPT_PATH;
export const STABILITY_DEPLOY_PATH = BACKBONE_STABILITY_MODULE_PATH;