import { describe, expect, test } from "bun:test";
import { buildTestEmbed } from "./discordEmbeds";
import { sendDiscordPayload } from "./discordSender";

describe("sendDiscordPayload", () => {
  test("posts to webhook when configured", async () => {
    const calls: { url: string; body: string }[] = [];
    const fetchFn = async (url: string, init?: RequestInit) => {
      calls.push({ url, body: String(init?.body ?? "") });
      return new Response("", { status: 204 });
    };
    const res = await sendDiscordPayload(
      { webhookUrl: "https://discord.com/api/webhooks/1234567890/abcdefghij", botToken: null, channelId: "" },
      buildTestEmbed(),
      fetchFn as typeof fetch,
    );
    expect(res.ok).toBe(true);
    expect(calls[0]?.url).toContain("/webhooks/");
  });

  test("uses bot channel API when no webhook", async () => {
    const calls: { url: string; auth: string }[] = [];
    const fetchFn = async (url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      calls.push({ url, auth: headers.Authorization ?? "" });
      return new Response("{}", { status: 200 });
    };
    const res = await sendDiscordPayload(
      {
        webhookUrl: null,
        botToken: "dummy.bot.token.example",
        channelId: "987654321012345678",
      },
      buildTestEmbed(),
      fetchFn as typeof fetch,
    );
    expect(res.ok).toBe(true);
    expect(calls[0]?.url).toContain("/channels/");
    expect(calls[0]?.auth).toContain("Bot dummy");
  });
});