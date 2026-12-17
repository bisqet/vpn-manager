import type { PanelClientApiMode } from "./panelClientApi";
import {
  addPanelSubscriberClient,
  delPanelSubscriberClient,
  updatePanelSubscriberClient,
} from "./panelClientApi";

export type PanelMutationLedgerEntry =
  | {
      op: "add";
      mode: PanelClientApiMode;
      inboundId: number;
      inboundIds: number[];
      email: string;
      client: Record<string, unknown>;
    }
  | {
      op: "update";
      mode: PanelClientApiMode;
      inboundId: number;
      email: string;
      clientId: string | number;
      previousClient: Record<string, unknown>;
    }
  | {
      op: "del";
      mode: PanelClientApiMode;
      inboundId: number;
      inboundIds: number[];
      email: string;
      clientId: string | number;
      deletedClient: Record<string, unknown>;
    };

export async function compensatePanelMutations(input: {
  panelApiBase: string;
  cookieHeader: string;
  ledger: PanelMutationLedgerEntry[];
  fetchFn?: typeof fetch;
}): Promise<void> {
  const fetchFn = input.fetchFn ?? fetch;
  for (let i = input.ledger.length - 1; i >= 0; i -= 1) {
    const row = input.ledger[i]!;
    try {
      if (row.op === "add") {
        await delPanelSubscriberClient({
          panelApiBase: input.panelApiBase,
          cookieHeader: input.cookieHeader,
          mode: row.mode,
          inboundId: row.inboundId,
          clientId: String(row.client.id ?? ""),
          email: row.email,
          fetchFn,
        });
      } else if (row.op === "del") {
        await addPanelSubscriberClient({
          panelApiBase: input.panelApiBase,
          cookieHeader: input.cookieHeader,
          mode: row.mode,
          inboundId: row.inboundId,
          inboundIds: row.inboundIds?.length ? row.inboundIds : [row.inboundId],
          client: row.deletedClient,
          fetchFn,
        });
      } else if (row.op === "update") {
        await updatePanelSubscriberClient({
          panelApiBase: input.panelApiBase,
          cookieHeader: input.cookieHeader,
          mode: row.mode,
          inboundId: row.inboundId,
          clientId: row.clientId,
          email: row.email,
          client: row.previousClient,
          fetchFn,
        });
      }
    } catch {
      /* best-effort compensate */
    }
  }
}