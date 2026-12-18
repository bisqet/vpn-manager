export type AlertPhase = "healthy" | "pending_down" | "down" | "cooldown";

export type ProbeStateMachine = {
  consecutiveFailures: number;
  phase: AlertPhase;
  outageStartedAt: string | null;
  lastAlertAt: string | null;
  dropCount: number;
  lastOutageDurationMs: number | null;
};

export function createProbeStateMachine(): ProbeStateMachine {
  return {
    consecutiveFailures: 0,
    phase: "healthy",
    outageStartedAt: null,
    lastAlertAt: null,
    dropCount: 0,
    lastOutageDurationMs: null,
  };
}

export type ProbeTransitionInput = {
  ok: boolean;
  at: string;
  alertThreshold: number;
  cooldownMs: number;
};

export type ProbeTransitionResult = {
  state: ProbeStateMachine;
  shouldAlertDown: boolean;
  shouldAlertRecovery: boolean;
  outageDurationMs: number | null;
};

export function advanceProbeState(
  prev: ProbeStateMachine,
  input: ProbeTransitionInput,
): ProbeTransitionResult {
  let state: ProbeStateMachine = { ...prev };
  let shouldAlertDown = false;
  let shouldAlertRecovery = false;
  let outageDurationMs: number | null = null;

  if (input.ok) {
    if (
      (state.phase === "down" || state.phase === "cooldown" || state.phase === "pending_down") &&
      state.outageStartedAt &&
      state.consecutiveFailures > 0
    ) {
      const start = Date.parse(state.outageStartedAt);
      const end = Date.parse(input.at);
      outageDurationMs = Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : null;
      state.lastOutageDurationMs = outageDurationMs;
      shouldAlertRecovery = true;
    }
    state.consecutiveFailures = 0;
    state.outageStartedAt = null;
    if (state.phase === "down" || state.phase === "pending_down") {
      state.phase = "healthy";
    }
    return { state, shouldAlertDown, shouldAlertRecovery, outageDurationMs };
  }

  state.consecutiveFailures += 1;
  if (state.outageStartedAt === null) {
    state.outageStartedAt = input.at;
  }

  if (state.phase === "cooldown") {
    return { state, shouldAlertDown, shouldAlertRecovery, outageDurationMs };
  }

  if (state.consecutiveFailures >= input.alertThreshold) {
    if (state.phase !== "down") {
      state.phase = "down";
      state.dropCount += 1;
      const last = state.lastAlertAt ? Date.parse(state.lastAlertAt) : 0;
      const now = Date.parse(input.at);
      if (!state.lastAlertAt || now - last >= input.cooldownMs) {
        shouldAlertDown = true;
        state.lastAlertAt = input.at;
        state.phase = "cooldown";
      }
    }
  } else if (state.phase === "healthy") {
    state.phase = "pending_down";
  }

  return { state, shouldAlertDown, shouldAlertRecovery, outageDurationMs };
}