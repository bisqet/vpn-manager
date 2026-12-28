import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import { buildCdnDomainsResponse } from "../relay/cdnFallback/suggestions";

function parsePositiveInt(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

export function cdnDomainsRoutes(db: Database): Hono {
  const app = new Hono();

  app.get("/", (c) => {
    const exitProfileId = parsePositiveInt(c.req.query("exitProfileId"));
    const entryProfileId = parsePositiveInt(c.req.query("entryProfileId"));
    if (exitProfileId === null || entryProfileId === null) {
      return c.json({ error: "exitProfileId and entryProfileId query params are required" }, 400);
    }
    const exitExists = db.query<{ id: number }, [number]>("SELECT id FROM vpn_profiles WHERE id = ?").get(exitProfileId);
    const entryExists = db.query<{ id: number }, [number]>("SELECT id FROM vpn_profiles WHERE id = ?").get(entryProfileId);
    if (!exitExists || !entryExists) {
      return c.json({ error: "Profile not found" }, 404);
    }
    return c.json(buildCdnDomainsResponse(db, exitProfileId, entryProfileId));
  });

  return app;
}