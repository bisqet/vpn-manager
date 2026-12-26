import type { PanelTransferPreflight } from "../api/panelTransfer";

export function canExecutePanelTransfer(opts: {
  preflight: PanelTransferPreflight | null;
  conflictAck: boolean;
  targetProfileId: number | "";
  isStandby: boolean;
}): boolean {
  if (opts.isStandby) return false;
  if (opts.targetProfileId === "") return false;
  if (!opts.preflight?.ok) return false;
  if (opts.preflight.existingPanel.detected && !opts.conflictAck) return false;
  return true;
}