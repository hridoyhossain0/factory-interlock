import { directionToPhase, getOppositePhase } from './scheduler.js';

export const MODES = Object.freeze({
  AUTOMATIC: 'AUTOMATIC',
  MANUAL: 'MANUAL',
  EMERGENCY: 'EMERGENCY',
  DEGRADED: 'DEGRADED',
});

export const TRANSITION_STATES = Object.freeze({
  IDLE: 'IDLE',
  YELLOW: 'YELLOW',
  ALL_RED: 'ALL_RED',
});

export const COMMAND_TYPES = Object.freeze({
  MANUAL_GREEN_REQUEST: 'MANUAL_GREEN_REQUEST',
  RETURN_TO_AUTOMATIC: 'RETURN_TO_AUTOMATIC',
  EMERGENCY_PREEMPTION: 'EMERGENCY_PREEMPTION',
});

export const CONTROLLER_OUTCOMES = Object.freeze({
  ACK: 'ACK',
  NACK: 'NACK',
  OFFLINE: 'OFFLINE',
  TIMEOUT: 'TIMEOUT',
});

export const YELLOW_DURATION_MS = 5000;
export const ALL_RED_DURATION_MS = 2000;
export const MANUAL_REQUEST_DURATION_MS = 60_000;

const VALID_PHASES = new Set(['NS', 'EW']);

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function assertPhase(phase) {
  if (!VALID_PHASES.has(phase)) {
    throw new Error(`Invalid phase "${phase}". Expected NS or EW.`);
  }
}

function signalsForPhase(phase) {
  assertPhase(phase);
  return phase === 'NS' ? { NS: 'GREEN', EW: 'RED' } : { NS: 'RED', EW: 'GREEN' };
}

function yellowSignalsForPhase(activePhase) {
  assertPhase(activePhase);
  // The phase currently giving way goes YELLOW; the other side stays RED.
  return activePhase === 'NS' ? { NS: 'YELLOW', EW: 'RED' } : { NS: 'RED', EW: 'YELLOW' };
}

function allRedSignals() {
  return { NS: 'RED', EW: 'RED' };
}

export function areSignalsConflictFree(signals) {
  if (!signals || typeof signals !== 'object') return false;
  const ns = signals.NS;
  const ew = signals.EW;
  const valid = new Set(['GREEN', 'YELLOW', 'RED']);
  if (!valid.has(ns) || !valid.has(ew)) return false;
  // Hard safety invariant #1: NS and EW can NEVER both be GREEN.
  if (ns === 'GREEN' && ew === 'GREEN') return false;
  return true;
}

function assertSignalsSafe(signals, label = 'signals') {
  if (!areSignalsConflictFree(signals)) {
    throw new Error(`Unsafe ${label}: NS and EW cannot both be GREEN (got ${JSON.stringify(signals)})`);
  }
}

function normalizeSignals(signals) {
  const normalized = {
    NS: signals?.NS ?? 'RED',
    EW: signals?.EW ?? 'RED',
  };
  assertSignalsSafe(normalized);
  return normalized;
}

export function createInitialJunctionState(overrides = {}) {
  const activePhase = overrides.activePhase ?? 'NS';
  assertPhase(activePhase);
  const desiredSignals = normalizeSignals(overrides.desiredSignals ?? signalsForPhase(activePhase));
  const actualSignals = normalizeSignals(overrides.actualSignals ?? desiredSignals);

  const state = {
    mode: overrides.mode ?? MODES.AUTOMATIC,
    activePhase,
    pendingPhase: overrides.pendingPhase ?? null,
    transitionState: overrides.transitionState ?? TRANSITION_STATES.IDLE,
    transitionStartedAtMs: overrides.transitionStartedAtMs ?? null,
    transitionDeadlineMs: overrides.transitionDeadlineMs ?? null,
    // Hard safety invariant #3 support: clients send intents/commands, never raw signal states.
    // Hard safety invariant #4: keep desired and actual signals separate.
    desiredSignals,
    actualSignals,
    manualRequest: overrides.manualRequest ?? null, // { phase, requestedAtMs, expiresAtMs }
    emergency: overrides.emergency ?? null, // { phase, requestedAtMs, direction?, vehicleType? }
    degradedReason: overrides.degradedReason ?? null,
    lastSequenceNo: overrides.lastSequenceNo ?? 0,
    updatedAtMs: overrides.updatedAtMs ?? null,
  };

  assertStateSafe(state);
  return state;
}

export function assertStateSafe(state) {
  assertPhase(state.activePhase);
  if (state.pendingPhase != null) assertPhase(state.pendingPhase);
  if (!Object.values(TRANSITION_STATES).includes(state.transitionState)) {
    throw new Error(`Invalid transitionState: ${state.transitionState}`);
  }
  assertSignalsSafe(state.desiredSignals, 'desiredSignals');
  assertSignalsSafe(state.actualSignals, 'actualSignals');

  // Direct GREEN->GREEN across opposing phases is forbidden. If desired is GREEN for a phase
  // different from activePhase, we must be in a transition that has completed its clearance
  // (represented by ALL_RED -> GREEN handoff at tick time) and activePhase must match.
  const desiredGreenPhase = state.desiredSignals.NS === 'GREEN'
    ? 'NS'
    : state.desiredSignals.EW === 'GREEN'
      ? 'EW'
      : null;
  if (desiredGreenPhase && desiredGreenPhase !== state.activePhase) {
    throw new Error(
      `Invalid state: desired GREEN for ${desiredGreenPhase} but activePhase is ${state.activePhase}`
    );
  }
  if (state.transitionState !== TRANSITION_STATES.IDLE && !state.pendingPhase) {
    throw new Error('Invalid state: transition in progress requires pendingPhase');
  }
}

function withUpdated(state, patch, nowMs) {
  const next = { ...state, ...patch };
  if (nowMs !== undefined) next.updatedAtMs = nowMs;
  assertStateSafe(next);
  return next;
}

function setDegraded(state, reason, nowMs) {
  return withUpdated(
    state,
    {
      mode: MODES.DEGRADED,
      degradedReason: reason ?? state.degradedReason ?? 'DEGRADED',
    },
    nowMs
  );
}

function isGreen(signals, phase) {
  return signals?.[phase] === 'GREEN';
}

function clearManualRequest(state) {
  return { ...state, manualRequest: null };
}

function startClearanceToPhase(state, targetPhase, nowMs, meta = {}) {
  assertPhase(targetPhase);
  if (targetPhase === state.activePhase && state.transitionState === TRANSITION_STATES.IDLE) {
    // Already serving target phase; just ensure desired is GREEN for it.
    return withUpdated(
      state,
      {
        ...meta,
        pendingPhase: null,
        transitionState: TRANSITION_STATES.IDLE,
        transitionStartedAtMs: null,
        transitionDeadlineMs: null,
        desiredSignals: signalsForPhase(targetPhase),
      },
      nowMs
    );
  }

  // If we are already transitioning to the same target, keep the current transition.
  if (state.pendingPhase === targetPhase && state.transitionState !== TRANSITION_STATES.IDLE) {
    return withUpdated(state, { ...meta }, nowMs);
  }

  // If we are transitioning to the opposite phase, let the current clearance finish; caller
  // should only request this when it's safe/intentional (emergency uses this rule).
  if (
    state.pendingPhase &&
    state.pendingPhase !== targetPhase &&
    state.transitionState !== TRANSITION_STATES.IDLE
  ) {
    return withUpdated(state, { ...meta }, nowMs);
  }

  // Hard safety invariant #2: mandatory clearance sequence when switching phases.
  // Never allow direct GREEN -> GREEN. Start with YELLOW for the currently active phase.
  if (isGreen(state.desiredSignals, state.activePhase) && targetPhase !== state.activePhase) {
    return withUpdated(
      state,
      {
        ...meta,
        pendingPhase: targetPhase,
        transitionState: TRANSITION_STATES.YELLOW,
        transitionStartedAtMs: nowMs,
        transitionDeadlineMs: nowMs + YELLOW_DURATION_MS,
        desiredSignals: yellowSignalsForPhase(state.activePhase),
      },
      nowMs
    );
  }

  // If current desired isn't green (already yellow/all-red), move into/continue ALL_RED
  // before granting GREEN to the target phase.
  if (state.transitionState === TRANSITION_STATES.YELLOW) {
    return withUpdated(
      state,
      {
        ...meta,
        pendingPhase: targetPhase,
        // keep existing YELLOW deadline/state; tick() will advance it
      },
      nowMs
    );
  }

  if (state.transitionState === TRANSITION_STATES.ALL_RED) {
    return withUpdated(state, { ...meta, pendingPhase: targetPhase }, nowMs);
  }

  // Fallback: no green currently shown; enforce ALL_RED then GREEN.
  return withUpdated(
    state,
    {
      ...meta,
      pendingPhase: targetPhase,
      transitionState: TRANSITION_STATES.ALL_RED,
      transitionStartedAtMs: nowMs,
      transitionDeadlineMs: nowMs + ALL_RED_DURATION_MS,
      desiredSignals: allRedSignals(),
    },
    nowMs
  );
}

/**
 * Advance a transition when its deadline has elapsed.
 * Enforces: GREEN -> YELLOW (5000ms) -> ALL_RED (2000ms) -> GREEN.
 */
export function tick(state, nowMs) {
  let next = state;
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw new Error('tick(state, nowMs) requires a numeric nowMs');
  }

  // Expire manual request after 60s.
  if (
    next.mode === MODES.MANUAL &&
    next.manualRequest?.expiresAtMs != null &&
    nowMs >= next.manualRequest.expiresAtMs &&
    next.transitionState === TRANSITION_STATES.IDLE
  ) {
    next = withUpdated(
      clearManualRequest(next),
      { mode: MODES.AUTOMATIC, degradedReason: null },
      nowMs
    );
  }

  if (next.transitionState === TRANSITION_STATES.IDLE || !next.pendingPhase) {
    return next;
  }

  if (nowMs < next.transitionDeadlineMs) {
    return next;
  }

  if (next.transitionState === TRANSITION_STATES.YELLOW) {
    // YELLOW complete -> ALL_RED (2000ms)
    return withUpdated(
      next,
      {
        transitionState: TRANSITION_STATES.ALL_RED,
        transitionStartedAtMs: nowMs,
        transitionDeadlineMs: nowMs + ALL_RED_DURATION_MS,
        desiredSignals: allRedSignals(),
      },
      nowMs
    );
  }

  if (next.transitionState === TRANSITION_STATES.ALL_RED) {
    // ALL_RED complete -> GREEN for pending phase. This is the only place we grant GREEN
    // to the pending phase, and only after clearance.
    const targetPhase = next.pendingPhase;
    const nextMode =
      next.emergency?.phase === targetPhase
        ? MODES.EMERGENCY
        : next.mode === MODES.EMERGENCY && !next.emergency
          ? MODES.AUTOMATIC
          : next.mode;

    return withUpdated(
      next,
      {
        mode: nextMode,
        activePhase: targetPhase,
        pendingPhase: null,
        transitionState: TRANSITION_STATES.IDLE,
        transitionStartedAtMs: null,
        transitionDeadlineMs: null,
        desiredSignals: signalsForPhase(targetPhase),
      },
      nowMs
    );
  }

  return next;
}

function validateCommand(command) {
  if (!command || typeof command !== 'object') {
    throw new Error('Command must be an object (clients send intents/commands, not raw signal states)');
  }
  if (command.desiredSignals || command.actualSignals || command.rawSignals) {
    // Hard safety invariant #3: clients send intents/commands, never raw signal states.
    throw new Error('Raw signal states are not accepted; send an intent/command instead');
  }
  if (!Object.values(COMMAND_TYPES).includes(command.type)) {
    throw new Error(`Unknown command type: ${command.type}`);
  }
}

/**
 * Apply a client intent/command. Clients must NEVER send raw signal states.
 * Supported commands:
 * - { type: 'MANUAL_GREEN_REQUEST', phase: 'NS'|'EW', requestedAtMs }
 * - { type: 'RETURN_TO_AUTOMATIC' }
 * - { type: 'EMERGENCY_PREEMPTION', direction?: 'NORTH'|'SOUTH'|'EAST'|'WEST', phase?: 'NS'|'EW', requestedAtMs }
 */
export function applyCommand(state, command, nowMs) {
  validateCommand(command);
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw new Error('applyCommand(state, command, nowMs) requires a numeric nowMs');
  }

  switch (command.type) {
    case COMMAND_TYPES.MANUAL_GREEN_REQUEST: {
      assertPhase(command.phase);
      const manualRequest = {
        phase: command.phase,
        requestedAtMs: command.requestedAtMs ?? nowMs,
        expiresAtMs: nowMs + MANUAL_REQUEST_DURATION_MS,
      };
      const base = withUpdated(
        clearManualRequest(state),
        {
          mode: MODES.MANUAL,
          manualRequest,
          emergency: null,
          degradedReason: null,
        },
        nowMs
      );
      // Manual request still uses the safe clearance sequence when switching phases.
      return startClearanceToPhase(base, command.phase, nowMs, {
        mode: MODES.MANUAL,
        manualRequest,
      });
    }

    case COMMAND_TYPES.RETURN_TO_AUTOMATIC: {
      // Keep any in-flight clearance for safety; only change mode/intent.
      const next = withUpdated(
        clearManualRequest(state),
        {
          mode: MODES.AUTOMATIC,
          emergency: null,
          degradedReason: state.mode === MODES.DEGRADED ? state.degradedReason : null,
        },
        nowMs
      );
      return next;
    }

    case COMMAND_TYPES.EMERGENCY_PREEMPTION: {
      const targetPhase = command.phase ?? (command.direction ? directionToPhase(command.direction) : null);
      if (!targetPhase) {
        throw new Error('EMERGENCY_PREEMPTION requires phase or direction');
      }
      assertPhase(targetPhase);
      const emergency = {
        phase: targetPhase,
        requestedAtMs: command.requestedAtMs ?? nowMs,
        direction: command.direction ?? null,
        vehicleType: 'EMERGENCY',
      };

      // Emergency overrides MANUAL mode immediately but MUST still use safe clearance.
      // If the emergency is for the inactive phase, start GREEN->YELLOW(5s)->ALL_RED(2s)->GREEN.
      const base = withUpdated(
        state,
        {
          mode: MODES.EMERGENCY,
          emergency,
          // Manual request is superseded by emergency.
          manualRequest: null,
          degradedReason: null,
        },
        nowMs
      );

      return startClearanceToPhase(base, targetPhase, nowMs, {
        mode: MODES.EMERGENCY,
        emergency,
        manualRequest: null,
      });
    }

    default:
      throw new Error(`Unhandled command type: ${command.type}`);
  }
}

/**
 * Select the next phase for AUTOMATIC mode using the scheduler.
 * Accepts a scores object { NS, EW } (from calculatePhaseScores) or raw queues + nowMs.
 * Returns a new state; if a phase switch is needed, it starts the safe clearance sequence.
 */
export function applyAutomaticScheduling(state, input, nowMs) {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw new Error('applyAutomaticScheduling requires numeric nowMs');
  }
  if (state.mode !== MODES.AUTOMATIC) return state;
  if (state.transitionState !== TRANSITION_STATES.IDLE) return state; // don't re-plan mid-clearance

  const scores = input?.NS !== undefined && input?.EW !== undefined
    ? input
    : (input?.scores ?? null);

  if (!scores) {
    throw new Error('applyAutomaticScheduling requires {NS,EW} scores or {scores:{NS,EW}}');
  }

  const ns = Number(scores.NS) || 0;
  const ew = Number(scores.EW) || 0;
  // Deterministic tie-break: keep current phase to avoid flapping.
  const targetPhase = ns === ew ? state.activePhase : (ns > ew ? 'NS' : 'EW');

  if (targetPhase === state.activePhase) {
    return withUpdated(state, { desiredSignals: signalsForPhase(state.activePhase) }, nowMs);
  }
  return startClearanceToPhase(state, targetPhase, nowMs, { mode: MODES.AUTOMATIC });
}

/**
 * Apply a controller observation/result. This is the only place actual_signals should be
 * updated from controller feedback.
 *
 * Hard safety invariant #4:
 * - Keep desired_signals and actual_signals separate.
 * - If controller sends NACK, OFFLINE, times out, or actual_signals diverges from desired_signals,
 *   set mode to DEGRADED.
 */
export function applyControllerReport(state, report, nowMs) {
  if (!report || typeof report !== 'object') {
    throw new Error('Controller report must be an object');
  }
  const outcome = report.outcome ?? report.status ?? null;

  if ([CONTROLLER_OUTCOMES.NACK, CONTROLLER_OUTCOMES.OFFLINE, CONTROLLER_OUTCOMES.TIMEOUT].includes(outcome)) {
    return setDegraded(state, `CONTROLLER_${outcome}`, nowMs);
  }

  let next = state;
  if (report.actualSignals) {
    const actualSignals = normalizeSignals(report.actualSignals);
    next = withUpdated(next, { actualSignals }, nowMs);
  }

  if (report.sequenceNo != null) {
    next = withUpdated(next, { lastSequenceNo: report.sequenceNo }, nowMs);
  }

  // Divergence between desired and actual signals => DEGRADED.
  const desired = next.desiredSignals;
  const actual = next.actualSignals;
  const diverged = desired.NS !== actual.NS || desired.EW !== actual.EW;
  if (diverged) {
    return setDegraded(next, 'SIGNAL_DIVERGENCE', nowMs);
  }

  // A healthy ACK/report with matching signals can clear a degraded state only when the report
  // explicitly indicates recovery.
  if (outcome === CONTROLLER_OUTCOMES.ACK && next.mode === MODES.DEGRADED && report.recovered === true) {
    return withUpdated(next, { mode: MODES.AUTOMATIC, degradedReason: null }, nowMs);
  }

  return next;
}

/**
 * Helper for event ingestion: when an EMERGENCY is detected in a lane queue update,
 * produce an emergency preemption command for that direction.
 */
export function emergencyCommandForDetection({ direction, vehicleType, requestedAtMs }) {
  if (vehicleType !== 'EMERGENCY') return null;
  return {
    type: COMMAND_TYPES.EMERGENCY_PREEMPTION,
    direction,
    phase: directionToPhase(direction),
    requestedAtMs,
  };
}

export function isManualRequestExpired(state, nowMs) {
  return Boolean(
    state?.manualRequest?.expiresAtMs != null && nowMs >= state.manualRequest.expiresAtMs
  );
}

export function getTransitionRemainingMs(state, nowMs) {
  if (!state || state.transitionState === TRANSITION_STATES.IDLE || state.transitionDeadlineMs == null) {
    return 0;
  }
  return Math.max(0, state.transitionDeadlineMs - nowMs);
}

export function serializeState(state) {
  return clone(state);
}
