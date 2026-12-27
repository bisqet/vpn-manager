import type { Context } from "hono";
import { PanelFencedError } from "./ownerFence";

export function jsonPanelFenced(c: Context, err: PanelFencedError) {
  return c.json(
    {
      code: "PANEL_FENCED",
      error: err.message,
      localEpoch: err.localEpoch,
      remoteEpoch: err.remoteEpoch,
      remoteInstanceId: err.remoteInstanceId,
    },
    409,
  );
}

export function mapPanelFenceError(c: Context, err: unknown): Response | null {
  if (err instanceof PanelFencedError) {
    return jsonPanelFenced(c, err);
  }
  return null;
}