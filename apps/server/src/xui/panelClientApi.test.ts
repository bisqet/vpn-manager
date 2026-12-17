import { describe, expect, test } from "bun:test";
import {
  addPanelSubscriberClient,
  clearPanelClientApiModeCacheForTests,
  resolvePanelClientApiMode,
} from "./panelClientApi";

describe("panelClientApi", () => {
  test("legacy addClient sends settings.clients wrapper", async () => {
    const calls: { url: string; body: string }[] = [];
    const fetchFn = async (url: string, init?: RequestInit) => {
      calls.push({ url, body: String(init?.body ?? "") });
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };
    await addPanelSubscriberClient({
      panelApiBase: "https://panel.example.com/",
      cookieHeader: "3x-ui=t",
      mode: "legacy",
      inboundId: 3,
      client: { id: "tok", email: "a@b.local" },
      fetchFn,
    });
    expect(calls[0]!.url).toContain("/panel/api/inbounds/addClient");
    const parsed = JSON.parse(calls[0]!.body) as { id: number; settings: string };
    expect(parsed.id).toBe(3);
    const settings = JSON.parse(parsed.settings) as { clients: unknown[] };
    expect(settings.clients).toHaveLength(1);
  });

  test("resolvePanelClientApiMode caches v3 when clients/add exists", async () => {
    clearPanelClientApiModeCacheForTests();
    const fetchFn = async (url: string) => {
      if (url.includes("/panel/api/clients/add")) {
        return new Response(JSON.stringify({ success: false, msg: "bad" }), { status: 200 });
      }
      return new Response("", { status: 404 });
    };
    const mode = await resolvePanelClientApiMode({
      panelApiBase: "https://panel-v3.example.com/",
      cookieHeader: "3x-ui=t",
      fetchFn,
    });
    expect(mode).toBe("v3");
  });
});