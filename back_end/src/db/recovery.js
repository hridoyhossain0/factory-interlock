import pool from './pool.js';

const MID_TRANSITION_STATES = new Set(['YELLOW', 'ALL_RED', 'TO_YELLOW', 'TO_ALL_RED', 'TO_GREEN']);

function signalsEqual(a, b) {
  if (!a || !b) return false;
  return a.NS === b.NS && a.EW === b.EW;
}

function isUnsafeOrMidTransition(row) {
  const transitionState = String(row.transition_state || '').toUpperCase();
  const desired = row.desired_signals;
  const actual = row.actual_signals;
  const controllerStatus = String(row.controller_status || '').toUpperCase();
  const midTransition = MID_TRANSITION_STATES.has(transitionState);
  const diverged = !signalsEqual(desired, actual);
  const offline = controllerStatus === 'OFFLINE';
  return { midTransition, diverged, offline, needsRecovery: midTransition || diverged || offline };
}

/**
 * Boot-time crash recovery.
 *
 * Inspects all junctions and makes unsafe/mid-transition state safe:
 * - If junction was mid-transition (YELLOW/ALL_RED/TO_YELLOW/TO_ALL_RED/TO_GREEN),
 *   or desired_signals != actual_signals, or controller_status is OFFLINE,
 *   force ALL_RED desired signals, DEGRADED mode, IDLE transition state, and record
 *   a CRASH_RECOVERY audit log entry.
 *
 * This is conservative/safe: ALL_RED prevents conflicting greens after an uncertain restart.
 */
export async function recoverJunctionsOnBoot() {
  const client = await pool.connect();
  const recovered = [];

  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT * FROM junctions ORDER BY id FOR UPDATE');

    for (const row of rows) {
      const status = isUnsafeOrMidTransition(row);
      if (!status.needsRecovery) continue;

      const allRed = { NS: 'RED', EW: 'RED' };
      const nowIso = new Date().toISOString();
      const details = {
        reason: 'CRASH_RECOVERY',
        previous: {
          mode: row.mode,
          transition_state: row.transition_state,
          transition_target_phase: row.transition_target_phase,
          desired_signals: row.desired_signals,
          actual_signals: row.actual_signals,
          controller_status: row.controller_status,
          transition_expires_at: row.transition_expires_at,
          manual_expires_at: row.manual_expires_at,
        },
        detected: status,
        action: 'FORCED_ALL_RED_AND_DEGRADED',
        recovered_at: nowIso,
      };

      await client.query(
        `
        UPDATE junctions
        SET
          mode = 'DEGRADED',
          desired_signals = $2::jsonb,
          actual_signals = $2::jsonb,
          transition_state = 'IDLE',
          transition_target_phase = NULL,
          transition_expires_at = NULL,
          manual_expires_at = NULL,
          controller_status = 'OFFLINE',
          pending_command_id = NULL,
          updated_at = NOW()
        WHERE id = $1
        `,
        [row.id, JSON.stringify(allRed)]
      );

      await client.query(
        `
        INSERT INTO audit_logs (junction_id, event_type, mode, direction, details)
        VALUES ($1, $2, $3, $4, $5::jsonb)
        `,
        [row.id, 'CRASH_RECOVERY', 'DEGRADED', null, JSON.stringify(details)]
      );

      recovered.push({ junctionId: row.id, details });
    }

    await client.query('COMMIT');
    return { recoveredCount: recovered.length, recovered };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export default recoverJunctionsOnBoot;
