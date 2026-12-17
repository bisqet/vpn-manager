import { describe, expect, test } from "bun:test";
import { compensatePanelMutations, type PanelMutationLedgerEntry } from "./panelClientCompensate";

describe("compensatePanelMutations rotate rollback", () => {
  test("v3 update restores exact previous id and flow", async () => {
    const updates: Record<string, unknown>[] = [];
    const fetchFn = async (url: string, init?: RequestInit) => {
      if (url.includes("/clients/update/")) {
        updates.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };
    const previous = {
      id: "11111111-1111-4111-8111-111111111111",
      email: "sub@relay.local",
      flow: "xtls-rprx-vision",
      enable: true,
    };
    const ledger: PanelMutationLedgerEntry[] = [
      {
        op: "update",
        mode: "v3",
        inboundId: 3,
        email: "sub@relay.local",
        clientId: previous.id,
        previousClient: { ...previous },
      },
    ];
    await compensatePanelMutations({
      panelApiBase: "https://panel.example.com/",
      cookieHeader: "3x-ui=t",
      ledger,
      fetchFn,
    });
    expect(updates).toHaveLength(1);
    expect(updates[0]?.id).toBe(previous.id);
    expect(updates[0]?.flow).toBe("xtls-rprx-vision");
  });

  test("legacy update restores exact previous id and flow", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchFn = async (url: string, init?: RequestInit) => {
      if (url.includes("/updateClient/")) {
        const outer = JSON.parse(String(init?.body ?? "{}")) as { settings: string };
        bodies.push(JSON.parse(outer.settings) as { clients: Record<string, unknown>[] });
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };
    const previous = {
      id: 42,
      email: "sub-vis@relay.local",
      flow: "xtls-rprx-vision",
      enable: true,
      password: "old-pass",
    };
    const ledger: PanelMutationLedgerEntry[] = [
      {
        op: "update",
        mode: "legacy",
        inboundId: 4,
        email: "sub-vis@relay.local",
        clientId: previous.id,
        previousClient: { ...previous },
      },
    ];
    await compensatePanelMutations({
      panelApiBase: "https://panel.example.com/",
      cookieHeader: "3x-ui=t",
      ledger,
      fetchFn,
    });
    expect(bodies).toHaveLength(1);
    const client = bodies[0]?.clients?.[0];
    expect(client?.id).toBe(42);
    expect(client?.flow).toBe("xtls-rprx-vision");
  });

  test("legacy rotate rollback targets rotated client id in update URL", async () => {
    const prev = {
      id: "old-uuid-aaaa",
      email: "sub@relay.local",
      flow: "xtls-rprx-vision",
      enable: true,
    };
    const rotatedId = "bbbb2222-2222-4222-8222-222222222222";
    const urls: string[] = [];
    const fetchFn = async (url: string, init?: RequestInit) => {
      if (url.includes("/updateClient/")) {
        urls.push(url);
        const outer = JSON.parse(String(init?.body ?? "{}")) as { settings: string };
        const settings = JSON.parse(outer.settings) as { clients: Record<string, unknown>[] };
        expect(settings.clients[0]?.id).toBe(prev.id);
        expect(settings.clients[0]?.flow).toBe(prev.flow);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };
    const ledger: PanelMutationLedgerEntry[] = [
      {
        op: "update",
        mode: "legacy",
        inboundId: 2,
        email: prev.email,
        clientId: rotatedId,
        previousClient: { ...prev },
      },
    ];
    await compensatePanelMutations({
      panelApiBase: "https://panel.example.com/",
      cookieHeader: "3x-ui=t",
      ledger,
      fetchFn,
    });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain(`/updateClient/${rotatedId}`);
    expect(urls[0]).not.toContain(`/updateClient/${prev.id}`);
  });
});