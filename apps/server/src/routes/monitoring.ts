import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import { getDiscordMonitoringDto, getDiscordMonitoringSecrets, putDiscordMonitoring } from "../db/discordMonitoring";
import type { Env } from "../env";
import { buildTestEmbed } from "../monitoring/discordEmbeds";
import { sendDiscordPayload } from "../monitoring/discordSender";
import {
  buildLiveMonitoringStatus,
  sendMonitoringSummaryNow,
  type StabilityMonitorOptions,
} from "../monitoring/stabilityMonitor";
import type { DiscordMonitoringConfigJson } from "../monitoring/types";

export function monitoringRoutes(db: Database, env: Pick<Env, "databasePath" | "masterKey">) {
  const app = new Hono();

  app.get("/discord", async (c) => {
    const dto = await getDiscordMonitoringDto(db, env.masterKey);
    return c.json(dto);
  });

  app.put("/discord", async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const put: Parameters<typeof putDiscordMonitoring>[2] = {};
    if (typeof body.enabled === "boolean") put.enabled = body.enabled;
    if (body.webhookUrl === null || typeof body.webhookUrl === "string") {
      put.webhookUrl = body.webhookUrl as string | null;
    }
    if (body.botToken === null || typeof body.botToken === "string") {
      put.botToken = body.botToken as string | null;
    }
    if (typeof body.channelId === "string") put.channelId = body.channelId;
    if (typeof body.probeIntervalSec === "number") put.probeIntervalSec = body.probeIntervalSec;
    if (typeof body.alertThreshold === "number") put.alertThreshold = body.alertThreshold;
    if (typeof body.alertCooldownSec === "number") put.alertCooldownSec = body.alertCooldownSec;
    if (body.config && typeof body.config === "object") {
      put.config = body.config as Partial<DiscordMonitoringConfigJson>;
    }
    const dto = await putDiscordMonitoring(db, env.masterKey, put);
    return c.json(dto);
  });

  app.post("/discord/test", async (c) => {
    const { secrets, row } = await getDiscordMonitoringSecrets(db, env.masterKey);
    if (!row) return c.json({ error: "Save Discord settings first" }, 400);
    const result = await sendDiscordPayload(
      {
        webhookUrl: secrets.webhookUrl,
        botToken: secrets.botToken,
        channelId: row.channel_id,
      },
      buildTestEmbed(),
    );
    if (!result.ok) return c.json({ error: result.detail }, 502);
    return c.json({ ok: true, via: result.detail });
  });

  app.get("/status", async (c) => {
    const dto = await getDiscordMonitoringDto(db, env.masterKey);
    const live = await buildLiveMonitoringStatus(db);
    return c.json({
      enabled: dto.enabled,
      probeIntervalSec: dto.probeIntervalSec,
      lastTickAt: live.lastTickAt,
      targets: live.targets,
    });
  });

  app.post("/report-now", async (c) => {
    const opts: StabilityMonitorOptions = { db, env };
    try {
      await sendMonitoringSummaryNow(opts);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Failed";
      return c.json({ error: msg }, 400);
    }
    return c.json({ ok: true });
  });

  return app;
}