import { describe, expect, it } from 'vitest';
import {
  ALL_RED_DURATION_MS,
  COMMAND_TYPES,
  CONTROLLER_OUTCOMES,
  MODES,
  TRANSITION_STATES,
  YELLOW_DURATION_MS,
  applyCommand,
  applyControllerReport,
  areSignalsConflictFree,
  createInitialJunctionState,
  tick,
} from '../src/domain/stateMachine.js';
import { calculatePhaseScores, VEHICLE_PRIORITY_WEIGHTS } from '../src/domain/scheduler.js';

describe('scheduler priority and scoring', () => {
  it('uses strict priority order EMERGENCY > TRUCK > FORKLIFT > EMPLOYEE_VEHICLE', () => {
    expect(VEHICLE_PRIORITY_WEIGHTS.EMERGENCY).toBeGreaterThan(VEHICLE_PRIORITY_WEIGHTS.TRUCK);
    expect(VEHICLE_PRIORITY_WEIGHTS.TRUCK).toBeGreaterThan(VEHICLE_PRIORITY_WEIGHTS.FORKLIFT);
    expect(VEHICLE_PRIORITY_WEIGHTS.FORKLIFT).toBeGreaterThan(
      VEHICLE_PRIORITY_WEIGHTS.EMPLOYEE_VEHICLE
    );

    const now = 1_000_000;
    const base = {
      NORTH: { EMERGENCY: { count: 0 }, TRUCK: { count: 0 }, FORKLIFT: { count: 0 }, EMPLOYEE_VEHICLE: { count: 0 } },
      SOUTH: { EMERGENCY: { count: 0 }, TRUCK: { count: 0 }, FORKLIFT: { count: 0 }, EMPLOYEE_VEHICLE: { count: 0 } },
      EAST: { EMERGENCY: { count: 0 }, TRUCK: { count: 0 }, FORKLIFT: { count: 0 }, EMPLOYEE_VEHICLE: { count: 0 } },
      WEST: { EMERGENCY: { count: 0 }, TRUCK: { count: 0 }, FORKLIFT: { count: 0 }, EMPLOYEE_VEHICLE: { count: 0 } },
    };

    const scoreFor = (vehicleType) => {
      const queues = structuredClone(base);
      queues.NORTH[vehicleType] = { count: 1, oldestWaitStartedAtMs: now };
      return calculatePhaseScores(queues, now).NS;
    };

    expect(scoreFor('EMERGENCY')).toBeGreaterThan(scoreFor('TRUCK'));
    expect(scoreFor('TRUCK')).toBeGreaterThan(scoreFor('FORKLIFT'));
    expect(scoreFor('FORKLIFT')).toBeGreaterThan(scoreFor('EMPLOYEE_VEHICLE'));
  });

  it('applies starvation bonus (+40) when wait >= 15s and queue count > 0', () => {
    const now = 100_000;
    const queues = {
      NORTH: { EMPLOYEE_VEHICLE: { count: 1, oldestWaitStartedAtMs: now - 15_000 } },
      SOUTH: {},
      EAST: { TRUCK: { count: 1, oldestWaitStartedAtMs: now - 1_000 } },
      WEST: {},
    };

    const scores = calculatePhaseScores(queues, now);
    // NS: (1*3) + (15*1.5) + 40 = 3 + 22.5 + 40 = 65.5
    expect(scores.NS).toBeCloseTo(65.5, 5);
    // EW: (1*25) + (1*1.5) + 0 = 26.5
    expect(scores.EW).toBeCloseTo(26.5, 5);
    expect(scores.NS).toBeGreaterThan(scores.EW);
  });

  it('does not apply starvation bonus when queue count is 0 (starvation protection)', () => {
    const now = 100_000;
    const scores = calculatePhaseScores(
      {
        NORTH: { TRUCK: { count: 0, oldestWaitStartedAtMs: now - 30_000 } },
        SOUTH: {},
        EAST: {},
        WEST: {},
      },
      now
    );
    // No queue means no starvation bonus; wait component can still be computed but queue impact is zero.
    // (0 * 25) + (30 * 1.5) + 0 = 45
    expect(scores.NS).toBeCloseTo(45, 5);
    expect(scores.breakdown.NS[0].starvationBonus).toBe(0);
  });
});

describe('state machine safety invariants', () => {
  it('never produces conflicting greens (NS and EW both GREEN)', () => {
    const t0 = 1_000;
    let state = createInitialJunctionState({ activePhase: 'NS', updatedAtMs: t0 });

    const states = [state];
    // Request EW green (manual) -> should go through YELLOW/ALL_RED then GREEN.
    state = applyCommand(
      state,
      { type: COMMAND_TYPES.MANUAL_GREEN_REQUEST, phase: 'EW', requestedAtMs: t0 },
      t0
    );
    states.push(state);

    // Advance through transition.
    states.push(tick(state, t0 + 1000));
    states.push(tick(state, t0 + YELLOW_DURATION_MS));
    states.push(tick(state, t0 + YELLOW_DURATION_MS + 1000));
    states.push(tick(state, t0 + YELLOW_DURATION_MS + ALL_RED_DURATION_MS));

    for (const s of states) {
      expect(areSignalsConflictFree(s.desiredSignals)).toBe(true);
      expect(areSignalsConflictFree(s.actualSignals)).toBe(true);
      expect(!(s.desiredSignals.NS === 'GREEN' && s.desiredSignals.EW === 'GREEN')).toBe(true);
    }

    // The helper itself rejects conflicting signals.
    expect(areSignalsConflictFree({ NS: 'GREEN', EW: 'GREEN' })).toBe(false);
  });

  it('enforces mandatory 5000ms YELLOW then 2000ms ALL_RED clearance before GREEN on phase switch', () => {
    const t0 = 10_000;
    let state = createInitialJunctionState({
      activePhase: 'NS',
      desiredSignals: { NS: 'GREEN', EW: 'RED' },
      actualSignals: { NS: 'GREEN', EW: 'RED' },
      updatedAtMs: t0,
    });

    // Switch to EW
    state = applyCommand(
      state,
      { type: COMMAND_TYPES.MANUAL_GREEN_REQUEST, phase: 'EW', requestedAtMs: t0 },
      t0
    );

    // Immediately after request: must be YELLOW for NS (not direct GREEN for EW)
    expect(state.transitionState).toBe(TRANSITION_STATES.YELLOW);
    expect(state.pendingPhase).toBe('EW');
    expect(state.desiredSignals).toEqual({ NS: 'YELLOW', EW: 'RED' });
    expect(state.activePhase).toBe('NS');

    // Before 5s elapses: still YELLOW
    state = tick(state, t0 + YELLOW_DURATION_MS - 1);
    expect(state.transitionState).toBe(TRANSITION_STATES.YELLOW);
    expect(state.desiredSignals).toEqual({ NS: 'YELLOW', EW: 'RED' });

    // At 5s: moves to ALL_RED
    state = tick(state, t0 + YELLOW_DURATION_MS);
    expect(state.transitionState).toBe(TRANSITION_STATES.ALL_RED);
    expect(state.desiredSignals).toEqual({ NS: 'RED', EW: 'RED' });
    expect(state.activePhase).toBe('NS'); // not switched yet

    // Before +2s more: still ALL_RED
    state = tick(state, t0 + YELLOW_DURATION_MS + ALL_RED_DURATION_MS - 1);
    expect(state.transitionState).toBe(TRANSITION_STATES.ALL_RED);
    expect(state.desiredSignals).toEqual({ NS: 'RED', EW: 'RED' });

    // At 5s + 2s: finally GREEN for EW
    state = tick(state, t0 + YELLOW_DURATION_MS + ALL_RED_DURATION_MS);
    expect(state.transitionState).toBe(TRANSITION_STATES.IDLE);
    expect(state.activePhase).toBe('EW');
    expect(state.pendingPhase).toBeNull();
    expect(state.desiredSignals).toEqual({ NS: 'RED', EW: 'GREEN' });

    // Total clearance was 7000ms (5000 yellow + 2000 all-red)
    expect(YELLOW_DURATION_MS).toBe(5000);
    expect(ALL_RED_DURATION_MS).toBe(2000);
  });

  it('never allows direct GREEN -> GREEN phase switch', () => {
    const t0 = 5_000;
    const state = createInitialJunctionState({ activePhase: 'NS', updatedAtMs: t0 });

    const next = applyCommand(
      state,
      { type: COMMAND_TYPES.MANUAL_GREEN_REQUEST, phase: 'EW', requestedAtMs: t0 },
      t0
    );

    // Must not be GREEN for EW immediately, and NS must not remain GREEN.
    expect(next.desiredSignals.EW).not.toBe('GREEN');
    expect(next.desiredSignals.NS).toBe('YELLOW');
    expect(next.transitionState).toBe(TRANSITION_STATES.YELLOW);
  });

  it('emergency preemption overrides MANUAL mode safely and uses clearance sequence', () => {
    const t0 = 50_000;
    let state = createInitialJunctionState({ activePhase: 'NS', updatedAtMs: t0 });

    // Operator puts NS in MANUAL (active phase is already NS).
    state = applyCommand(
      state,
      { type: COMMAND_TYPES.MANUAL_GREEN_REQUEST, phase: 'NS', requestedAtMs: t0 },
      t0
    );
    expect(state.mode).toBe(MODES.MANUAL);
    expect(state.desiredSignals).toEqual({ NS: 'GREEN', EW: 'RED' });

    // Emergency arrives on EAST (inactive EW phase) while in MANUAL mode.
    state = applyCommand(
      state,
      {
        type: COMMAND_TYPES.EMERGENCY_PREEMPTION,
        direction: 'EAST',
        requestedAtMs: t0 + 1000,
      },
      t0 + 1000
    );

    // Must override to EMERGENCY and start safe clearance (no direct GREEN->GREEN).
    expect(state.mode).toBe(MODES.EMERGENCY);
    expect(state.emergency).toMatchObject({ phase: 'EW', direction: 'EAST' });
    expect(state.manualRequest).toBeNull();
    expect(state.transitionState).toBe(TRANSITION_STATES.YELLOW);
    expect(state.desiredSignals).toEqual({ NS: 'YELLOW', EW: 'RED' }); // safe clearance started
    expect(state.pendingPhase).toBe('EW');

    // Cannot skip to green early.
    state = tick(state, t0 + 1000 + YELLOW_DURATION_MS - 1);
    expect(state.desiredSignals.EW).not.toBe('GREEN');

    // After YELLOW -> ALL_RED
    state = tick(state, t0 + 1000 + YELLOW_DURATION_MS);
    expect(state.transitionState).toBe(TRANSITION_STATES.ALL_RED);
    expect(state.desiredSignals).toEqual({ NS: 'RED', EW: 'RED' });

    // After ALL_RED -> GREEN for emergency phase
    state = tick(state, t0 + 1000 + YELLOW_DURATION_MS + ALL_RED_DURATION_MS);
    expect(state.transitionState).toBe(TRANSITION_STATES.IDLE);
    expect(state.activePhase).toBe('EW');
    expect(state.desiredSignals).toEqual({ NS: 'RED', EW: 'GREEN' });
    expect(state.mode).toBe(MODES.EMERGENCY);
  });

  it('keeps desired_signals and actual_signals separate and degrades on NACK/OFFLINE/TIMEOUT/divergence', () => {
    const t0 = 100;
    let state = createInitialJunctionState({ activePhase: 'NS', updatedAtMs: t0 });

    // ACK with matching actuals stays healthy.
    state = applyControllerReport(
      state,
      { outcome: CONTROLLER_OUTCOMES.ACK, actualSignals: { NS: 'GREEN', EW: 'RED' }, sequenceNo: 1 },
      t0 + 1
    );
    expect(state.mode).toBe(MODES.AUTOMATIC);
    expect(state.desiredSignals).toEqual({ NS: 'GREEN', EW: 'RED' });
    expect(state.actualSignals).toEqual({ NS: 'GREEN', EW: 'RED' });

    // Divergence => DEGRADED.
    const diverged = applyControllerReport(
      state,
      { outcome: CONTROLLER_OUTCOMES.ACK, actualSignals: { NS: 'RED', EW: 'RED' } },
      t0 + 2
    );
    expect(diverged.mode).toBe(MODES.DEGRADED);
    expect(diverged.degradedReason).toBe('SIGNAL_DIVERGENCE');
    expect(diverged.desiredSignals).toEqual({ NS: 'GREEN', EW: 'RED' });
    expect(diverged.actualSignals).toEqual({ NS: 'RED', EW: 'RED' });

    // NACK => DEGRADED
    expect(
      applyControllerReport(state, { outcome: CONTROLLER_OUTCOMES.NACK }, t0 + 3).mode
    ).toBe(MODES.DEGRADED);
    // OFFLINE => DEGRADED
    expect(
      applyControllerReport(state, { outcome: CONTROLLER_OUTCOMES.OFFLINE }, t0 + 4).mode
    ).toBe(MODES.DEGRADED);
    // TIMEOUT => DEGRADED
    expect(
      applyControllerReport(state, { outcome: CONTROLLER_OUTCOMES.TIMEOUT }, t0 + 5).mode
    ).toBe(MODES.DEGRADED);
  });

  it('rejects raw signal state commands from clients (intents only)', () => {
    const state = createInitialJunctionState();
    expect(() =>
      applyCommand(state, { type: 'SET_SIGNALS', desiredSignals: { NS: 'GREEN', EW: 'GREEN' } }, 0)
    ).toThrow(/Raw signal states are not accepted/);
  });
});
