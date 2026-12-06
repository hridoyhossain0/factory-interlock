/**
 * Framework-agnostic traffic scheduling utilities.
 *
 * Priority weights (strict): EMERGENCY > TRUCK > FORKLIFT > EMPLOYEE_VEHICLE
 * The numeric values encode this ordering and also scale queue impact.
 */
export const VEHICLE_PRIORITY_WEIGHTS = Object.freeze({
  EMERGENCY: 100,
  TRUCK: 25,
  FORKLIFT: 10,
  EMPLOYEE_VEHICLE: 3,
});

export const DIRECTIONS = Object.freeze(['NORTH', 'SOUTH', 'EAST', 'WEST']);
export const PHASE_DIRECTIONS = Object.freeze({
  NS: Object.freeze(['NORTH', 'SOUTH']),
  EW: Object.freeze(['EAST', 'WEST']),
});

export const STARVATION_WAIT_SECONDS = 15;
export const STARVATION_BONUS = 40;
export const WAIT_SCORE_PER_SECOND = 1.5;

function normalizeQueues(queues) {
  if (Array.isArray(queues)) return queues;
  if (!queues || typeof queues !== 'object') return [];

  // Support map shape:
  // { NORTH: { TRUCK: { count, oldestWaitStartedAtMs } }, ... }
  const rows = [];
  for (const [direction, byVehicle] of Object.entries(queues)) {
    if (!byVehicle || typeof byVehicle !== 'object') continue;
    for (const [vehicleType, value] of Object.entries(byVehicle)) {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        rows.push({ direction, vehicleType, ...value });
      } else {
        rows.push({ direction, vehicleType, count: Number(value) || 0 });
      }
    }
  }
  return rows;
}

function toWaitSeconds(entry, nowMs) {
  if (typeof entry.waitSeconds === 'number' && Number.isFinite(entry.waitSeconds)) {
    return Math.max(0, entry.waitSeconds);
  }

  const startedAt =
    entry.oldestWaitStartedAtMs ??
    entry.waitStartedAtMs ??
    entry.arrivedAtMs ??
    null;

  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) return 0;
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return 0;
  return Math.max(0, (nowMs - startedAt) / 1000);
}

function toCount(entry) {
  const count = entry.count ?? entry.queueCount ?? 0;
  const n = Number(count);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n;
}

/**
 * Calculate scheduling scores for NS and EW phases.
 *
 * Scoring formula (per lane/vehicle queue entry):
 *   Score = (QueueCount * PriorityWeight) + (WaitSeconds * 1.5) + StarvationBonus
 *
 * Where:
 * - QueueCount: number of vehicles waiting for that lane+vehicle type.
 * - PriorityWeight: EMERGENCY=100, TRUCK=25, FORKLIFT=10, EMPLOYEE_VEHICLE=3.
 * - WaitSeconds * 1.5: linear wait-time pressure so older queues gain score.
 * - StarvationBonus: +40 when WaitSeconds >= 15 AND QueueCount > 0.
 *
 * Phase score is the sum of all entry scores for directions in that phase:
 * - NS phase = NORTH + SOUTH
 * - EW phase = EAST + WEST
 *
 * @param {Array|Object} queues Queue entries or a direction->vehicle map.
 * @param {number} nowMs Current time in milliseconds (used to compute wait).
 * @returns {{ NS: number, EW: number, breakdown: { NS: Array, EW: Array } }}
 */
export function calculatePhaseScores(queues, nowMs) {
  const rows = normalizeQueues(queues);
  const result = {
    NS: 0,
    EW: 0,
    breakdown: { NS: [], EW: [] },
  };

  for (const entry of rows) {
    const direction = entry.direction;
    const phase = PHASE_DIRECTIONS.NS.includes(direction)
      ? 'NS'
      : PHASE_DIRECTIONS.EW.includes(direction)
        ? 'EW'
        : null;
    if (!phase) continue;

    const vehicleType = entry.vehicleType;
    const weight = VEHICLE_PRIORITY_WEIGHTS[vehicleType] ?? 0;
    const count = toCount(entry);
    const waitSeconds = toWaitSeconds(entry, nowMs);
    const starvationBonus =
      count > 0 && waitSeconds >= STARVATION_WAIT_SECONDS ? STARVATION_BONUS : 0;

    // Score = (QueueCount * PriorityWeight) + (WaitSeconds * 1.5) + StarvationBonus
    const score = count * weight + waitSeconds * WAIT_SCORE_PER_SECOND + starvationBonus;

    result[phase] += score;
    result.breakdown[phase].push({
      direction,
      vehicleType,
      count,
      waitSeconds,
      priorityWeight: weight,
      starvationBonus,
      score,
    });
  }

  return result;
}

export function getOppositePhase(phase) {
  if (phase === 'NS') return 'EW';
  if (phase === 'EW') return 'NS';
  throw new Error(`Invalid phase: ${phase}`);
}

export function directionToPhase(direction) {
  if (PHASE_DIRECTIONS.NS.includes(direction)) return 'NS';
  if (PHASE_DIRECTIONS.EW.includes(direction)) return 'EW';
  throw new Error(`Invalid direction: ${direction}`);
}
