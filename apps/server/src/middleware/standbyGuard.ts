import type { Context, Next } from "hono";
import type { Database } from "bun:sqlite";
import { getPanelControlPlane, isPrimaryPanel } from "../panel/controlPlaneDb";

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function isStandbyAllowedPath(path: string, method: string): boolean {
  const normalized = path.replace(/\/+$/, "") || "/";
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return true;
  }
  if (
    normalized.endsWith("/panel-transfer/promote") ||
    normalized.endsWith("/panel-transfer/last-promote/dismiss") ||
    normalized.endsWith("/panel-transfer/role")
  ) {
    return true;
  }
  return false;
}

export function standbyGuardMiddleware(db: Database) {
  return async (c: Context, next: Next) => {
    const method = c.req.method.toUpperCase();
    if (!MUTATING.has(method)) {
      return next();
    }
    const path = c.req.path;
    if (isStandbyAllowedPath(path, method)) {
      return next();
    }
    if (isPrimaryPanel(db)) {
      return next();
    }
    const plane = getPanelControlPlane(db);
    return c.json(
      {
        error: "Panel is in read-only standby mode",
        code: "PANEL_STANDBY",
        standbySourceUrl: plane.standby_source_url,
        epoch: plane.epoch,
      },
      409,
    );
  };
}