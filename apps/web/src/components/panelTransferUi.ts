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

/** Inline hint for why Transfer panel stays disabled (null when enabled). */
export function getTransferDisabledReason(opts: {
  preflight: PanelTransferPreflight | null;
  conflictAck: boolean;
  targetProfileId: number | "";
  isStandby: boolean;
}): string | null {
  if (opts.isStandby) {
    return "This panel is in standby mode. Promote or switch primary before transferring.";
  }
  if (opts.targetProfileId === "") {
    return "Select a target server first.";
  }
  if (!opts.preflight) {
    return "Run a successful preflight check before transferring.";
  }
  if (!opts.preflight.ok) {
    return "Preflight did not pass. Resolve failed checks first.";
  }
  if (opts.preflight.existingPanel.detected && !opts.conflictAck) {
    return "Confirm backup and replace for the existing panel on the target.";
  }
  return null;
}

export function getStandbySetupDisabledReason(opts: {
  standbyProfileId: number | "";
  standbyPreflight: PanelTransferPreflight | null;
  standbyConflictAck: boolean;
  hasMirror: boolean;
  isPrimary: boolean;
}): string | null {
  if (!opts.isPrimary) return "Only the primary panel can set up a standby mirror.";
  if (opts.hasMirror) return null;
  if (opts.standbyProfileId === "") return "Select a standby server first.";
  if (!opts.standbyPreflight) {
    return "Run a successful standby preflight before setting up the mirror.";
  }
  if (!opts.standbyPreflight.ok) {
    return "Standby preflight did not pass. Resolve failed checks first.";
  }
  if (opts.standbyPreflight.existingPanel.detected && !opts.standbyConflictAck) {
    return "Confirm backup and replace for the existing panel on the standby target.";
  }
  return null;
}

export function panelTransferPreflightButtonLabel(pending: boolean): string {
  return pending ? "Running preflight…" : "Run preflight check";
}

export function panelTransferExecuteButtonLabel(pending: boolean): string {
  return pending ? "Transferring…" : "Transfer panel";
}