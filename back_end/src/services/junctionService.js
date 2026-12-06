import { randomUUID } from 'node:crypto';
import pool from '../db/pool.js';
import { calculatePhaseScores, DIRECTIONS, directionToPhase } from '../domain/scheduler.js';
import {
  ALL_RED_DURATION_MS,
  COMMAND_TYPES,
  CONTROLLER_OUTCOMES,
  MODES,
  TRANSITION_STATES,
  YELLOW_DURATION_MS,
  MANUAL_REQUEST_DURATION_MS,
  applyAutomaticScheduling,
  applyCommand,
  applyControllerReport,
  createInitialJunctionState,
  tick,
} from '../domain/stateMachine.js';

const VEHICLE_TYPES = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'];
const DIRECTION_SET = new Set(DIRECTIONS);
const VEHICLE_SET = new Set(VEHICLE_TYPES);

const junctionLocks = new Map(); // junctionId -> Promise tail
const transitionTimers = new Map(); // junctionId -> Timeout
const manualTimers = new Map(); // junctionId -> Timeout
const ackTimers = new Map(); // commandId -> Timeout

function nowMs() {
  return Date.now();
}

function toIso(ms) {
  return new Date(ms).toISOString();
}

function toMs(value) {
  if (value == null) return null;
  if (typeof value === 'number') return value;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function cloneJson(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function getDefaultSignalsForPhase(phase) {
  return phase === 'EW' ? { NS: 'RED', EW: 'GREEN' } : { NS: 'GREEN', EW: 'RED' };
}

function makePhaseFromDirection(direction) {
  return directionToPhase(direction);
}

function normalizeJunctionRow(row) {
  return {
    ...row,
    desired_signals: row.desired_signals,
    actual_signals: row.actual_signals,
    last_sequence_no: Number(row.last_sequence_no || 0),
  };
}

function rowToDomainState(row) {
  const transitionState = row.transition_state;
  const domainTransitionState =
    transitionState === 'YELLOW' || transitionState === 'ALL_RED' ? transitionState : 'IDLE';
  const deadlineMs = toMs(row.transition_expires_at);
  const manualExpiryMs = toMs(row.manual_expires_at);

  return createInitialJunctionState({
    mode: row.mode,
    activePhase: row.active_phase || 'NS',
    pendingPhase: row.transition_target_phase || null,
    transitionState: domainTransitionState,
    transitionStartedAtMs: null,
    transitionDeadlineMs: deadlineMs,
    desiredSignals: row.desired_signals,
    actualSignals: row.actual_signals,
    manualRequest: manualExpiryMs
      ? { phase: row.transition_target_phase || row.active_phase, requestedAtMs: null, expiresAtMs: manualExpiryMs }
      : null,
    emergency: row.mode === 'EMERGENCY' && row.transition_target_phase
      ? { phase: row.transition_target_phase, requestedAtMs: null, vehicleType: 'EMERGENCY' }
      : null,
    degradedReason: row.mode === 'DEGRADED' ? 'DEGRADED' : null,
    lastSequenceNo: Number(row.last_sequence_no || 0),
    updatedAtMs: toMs(row.updated_at),
  });
}

function domainStateToDbPatch(state, prevRow, extras = {}) {
  // Map domain transition state to DB transition_state; keep DB richer states when possible.
  let transitionState = state.transitionState;
  if (state.transitionState === 'IDLE') transitionState = 'IDLE';
  // The problem statement mentions TO_YELLOW/TO_ALL_RED/TO_GREEN; we persist concrete states
  // and use pending/target+expiry to represent in-flight transitions safely.
  return {
    mode: state.mode,
    desired_signals: JSON.stringify(state.desiredSignals),
    actual_signals: JSON.stringify(state.actualSignals),
    active_phase: state.activePhase,
    transition_state: transitionState,
    transition_target_phase: state.pendingPhase,
    transition_expires_at: state.transitionDeadlineMs ? toIso(state.transitionDeadlineMs) : null,
    manual_expires_at: state.manualRequest?.expiresAtMs ? toIso(state.manualRequest.expiresAtMs) : null,
    controller_status: extras.controller_status ?? prevRow.controller_status ?? 'ONLINE',
    pending_command_id: extras.pending_command_id !== undefined ? extras.pending_command_id : (prevRow.pending_command_id ?? null),
    last_sequence_no: state.lastSequenceNo ?? prevRow.last_sequence_no ?? 0,
  };
}

async function writeAuditLog(client, { junctionId, eventType, mode, direction = null, details = {} }) {
  await client.query(
    `
    INSERT INTO audit_logs (junction_id, event_type, mode, direction, details)
    VALUES ($1, $2, $3, $4, $5::jsonb)
    `,
    [junctionId, eventType, mode, direction, JSON.stringify(details)]
  );
}

async function getJunctionRowForUpdate(client, junctionId) {
  const { rows } = await client.query('SELECT * FROM junctions WHERE id = $1 FOR UPDATE', [junctionId]);
  return rows[0] ? normalizeJunctionRow(rows[0]) : null;
}

async function getLaneQueues(client, junctionId) {
  const { rows } = await client.query(
    `
    SELECT direction, vehicle_type, queue_count, oldest_arrival_at, updated_at
    FROM lane_queues
    WHERE junction_id = $1
    ORDER BY direction, vehicle_type
    `,
    [junctionId]
  );
  return rows;
}

function laneRowsToSchedulerInput(rows) {
  return rows.map((r) => ({
    direction: r.direction,
    vehicleType: r.vehicle_type,
    count: Number(r.queue_count || 0),
    oldestWaitStartedAtMs: toMs(r.oldest_arrival_at),
  }));
}

async function applyDbPatch(client, junctionId, patch) {
  const { rows } = await client.query(
    `
    UPDATE junctions
    SET
      mode = $2,
      desired_signals = $3::jsonb,
      actual_signals = $4::jsonb,
      active_phase = $5,
      transition_state = $6,
      transition_target_phase = $7,
      transition_expires_at = $8::timestamptz,
      manual_expires_at = $9::timestamptz,
      controller_status = $10,
      pending_command_id = $11,
      last_sequence_no = $12,
      updated_at = NOW()
    WHERE id = $1
    RETURNING *
    `,
    [
      junctionId,
      patch.mode,
      patch.desired_signals,
      patch.actual_signals,
      patch.active_phase,
      patch.transition_state,
      patch.transition_target_phase,
      patch.transition_expires_at,
      patch.manual_expires_at,
      patch.controller_status,
      patch.pending_command_id,
      patch.last_sequence_no,
    ]
  );
  return normalizeJunctionRow(rows[0]);
}

function clearTimerMap(map, key) {
  const t = map.get(key);
  if (t) clearTimeout(t);
  map.delete(key);
}

function scheduleTransitionTimer(junctionId, runAtMs) {
  clearTimerMap(transitionTimers, junctionId);
  const delay = Math.max(0, runAtMs - nowMs());
  const timer = setTimeout(() => {
    transitionTimers.delete(junctionId);
    // Non-blocking async work; errors logged but do not crash server.
    processTransitionIfDue(junctionId).catch((err) => {
      console.error(`[transition-timer] junction=${junctionId} error:`, err.message);
    });
  }, delay);
  // Don't keep Node alive only for timers in tests/tools that care.
  if (typeof timer.unref === 'function') timer.unref();
  transitionTimers.set(junctionId, timer);
}

function scheduleManualExpiryTimer(junctionId, runAtMs) {
  clearTimerMap(manualTimers, junctionId);
  const delay = Math.max(0, runAtMs - nowMs());
  const timer = setTimeout(() => {
    manualTimers.delete(junctionId);
    expireManualIfDue(junctionId).catch((err) => {
      console.error(`[manual-expiry] junction=${junctionId} error:`, err.message);
    });
  }, delay);
  if (typeof timer.unref === 'function') timer.unref();
  manualTimers.set(junctionId, timer);
}

function scheduleAckTimeout(junctionId, commandId, timeoutMs = 3000) {
  clearTimerMap(ackTimers, commandId);
  const timer = setTimeout(() => {
    ackTimers.delete(commandId);
    markControllerTimeout(junctionId, commandId).catch((err) => {
      console.error(`[ack-timeout] junction=${junctionId} command=${commandId} error:`, err.message);
    });
  }, Math.max(0, timeoutMs));
  if (typeof timer.unref === 'function') timer.unref();
  ackTimers.set(commandId, timer);
}

async function syncTimersForRow(row) {
  const junctionId = row.id;
  const transitionExpires = toMs(row.transition_expires_at);
  if (transitionExpires && (row.transition_state === 'YELLOW' || row.transition_state === 'ALL_RED')) {
    scheduleTransitionTimer(junctionId, transitionExpires);
  } else {
    clearTimerMap(transitionTimers, junctionId);
  }

  const manualExpires = toMs(row.manual_expires_at);
  if (manualExpires && row.mode === 'MANUAL') {
    scheduleManualExpiryTimer(junctionId, manualExpires);
  } else {
    clearTimerMap(manualTimers, junctionId);
  }
}

export function withJunctionLock(junctionId, fn) {
  const previous = junctionLocks.get(junctionId) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => {}).then(() => current);
  junctionLocks.set(junctionId, tail);

  return previous
    .catch(() => {})
    .then(fn)
    .finally(() => {
      release();
      if (junctionLocks.get(junctionId) === tail) {
        junctionLocks.delete(junctionId);
      }
    });
}

async function persistDomainState(client, prevRow, nextState, { eventType, direction = null, details = {}, controllerStatus, pendingCommandId } = {}) {
  const patch = domainStateToDbPatch(nextState, prevRow, {
    controller_status: controllerStatus,
    pending_command_id: pendingCommandId,
  });
  const updated = await applyDbPatch(client, prevRow.id, patch);
  if (eventType) {
    await writeAuditLog(client, {
      junctionId: prevRow.id,
      eventType,
      mode: updated.mode,
      direction,
      details: {
        ...details,
        desired_signals: updated.desired_signals,
        actual_signals: updated.actual_signals,
        transition_state: updated.transition_state,
        transition_target_phase: updated.transition_target_phase,
      },
    });
  }
  return updated;
}

async function recordControllerCommandAndAckTimeout(client, junctionRow, reason) {
  const commandId = `cmd_${randomUUID()}`;
  const updated = await applyDbPatch(client, junctionRow.id, {
    ...domainStateToDbPatch(rowToDomainState(junctionRow), junctionRow, {
      controller_status: 'PENDING',
      pending_command_id: commandId,
    }),
    // keep desired/actual from row/domain mapping
  });
  await writeAuditLog(client, {
    junctionId: junctionRow.id,
    eventType: 'CONTROLLER_COMMAND_ISSUED',
    mode: updated.mode,
    direction: null,
    details: { commandId, reason, desired_signals: updated.desired_signals },
  });
  // 3s ACK timeout (non-blocking). If ack arrives first, timer is cleared.
  scheduleAckTimeout(junctionRow.id, commandId, 3000);
  return { updated, commandId };
}

export async function getJunctionById(junctionId) {
  const client = await pool.connect();
  try {
    const { rows } = await client.query('SELECT * FROM junctions WHERE id = $1', [junctionId]);
    if (!rows[0]) return null;
    const laneQueues = await getLaneQueues(client, junctionId);
    return { junction: normalizeJunctionRow(rows[0]), laneQueues };
  } finally {
    client.release();
  }
}

export async function listJunctions() {
  const { rows } = await pool.query('SELECT * FROM junctions ORDER BY id ASC');
  const junctions = [];
  for (const row of rows) {
    const detail = await getJunctionById(row.id);
    junctions.push(detail);
  }
  return junctions;
}

function validateDirection(direction) {
  if (!DIRECTION_SET.has(direction)) throw new Error(`Invalid direction: ${direction}`);
}
function validateVehicleType(vehicleType) {
  if (!VEHICLE_SET.has(vehicleType)) throw new Error(`Invalid vehicleType: ${vehicleType}`);
}

async function emitStateChangeAudit(client, prevRow, nextRow, eventType, details = {}, direction = null) {
  const changed =
    prevRow.mode !== nextRow.mode ||
    prevRow.transition_state !== nextRow.transition_state ||
    prevRow.active_phase !== nextRow.active_phase ||
    JSON.stringify(prevRow.desired_signals) !== JSON.stringify(nextRow.desired_signals) ||
    JSON.stringify(prevRow.actual_signals) !== JSON.stringify(nextRow.actual_signals) ||
    prevRow.controller_status !== nextRow.controller_status;
  if (!changed && !details.forceAudit) return;
  await writeAuditLog(client, {
    junctionId: nextRow.id,
    eventType,
    mode: nextRow.mode,
    direction,
    details: {
      before: {
        mode: prevRow.mode,
        active_phase: prevRow.active_phase,
        transition_state: prevRow.transition_state,
        desired_signals: prevRow.desired_signals,
        actual_signals: prevRow.actual_signals,
        controller_status: prevRow.controller_status,
      },
      after: {
        mode: nextRow.mode,
        active_phase: nextRow.active_phase,
        transition_state: nextRow.transition_state,
        desired_signals: nextRow.desired_signals,
        actual_signals: nextRow.actual_signals,
        controller_status: nextRow.controller_status,
      },
      ...details,
    },
  });
}

async function maybeScheduleAutomaticIfIdle(client, row) {
  // Only in AUTOMATIC mode, IDLE transition, and no pending emergency/manual.
  if (row.mode !== MODES.AUTOMATIC) return { row, scheduled: false };
  if (row.transition_state !== TRANSITION_STATES.IDLE) return { row, scheduled: false };

  const lanes = await getLaneQueues(client, row.id);
  const scores = calculatePhaseScores(laneRowsToSchedulerInput(lanes), nowMs());
  const ns = scores.NS;
  const ew = scores.EW;
  const targetPhase = ns === ew ? row.active_phase : (ns > ew ? 'NS' : 'EW');
  if (targetPhase === row.active_phase) return { row, scheduled: false, scores };

  const prev = row;
  const domain = rowToDomainState(row);
  const nextAuto = applyAutomaticScheduling(domain, { NS: ns, EW: ew }, nowMs());
  const patch = domainStateToDbPatch(nextAuto, row, {
    controller_status: row.controller_status,
    pending_command_id: row.pending_command_id,
  });
  const updated = await applyDbPatch(client, row.id, patch);
  await emitStateChangeAudit(client, prev, updated, 'AUTO_SCHEDULE_TRANSITION', { scores, targetPhase });
  await syncTimersForRow(updated);
  return { row: updated, scheduled: true, scores };
}

export async function createJunction({ id, name, mode = 'AUTOMATIC', activePhase = 'NS' }) {
  if (!id || typeof id !== 'string') throw new Error('id is required');
  if (!name || typeof name !== 'string') throw new Error('name is required');
  if (!['AUTOMATIC', 'MANUAL'].includes(mode)) throw new Error('mode must be AUTOMATIC or MANUAL');
  if (!['NS', 'EW'].includes(activePhase)) throw new Error('activePhase must be NS or EW');

  return withJunctionLock(id, async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query('SELECT id FROM junctions WHERE id = $1 FOR UPDATE', [id]);
      if (existing.rows[0]) {
        throw new Error(`Junction already exists: ${id}`);
      }

      const signals = getDefaultSignalsForPhase(activePhase);
      const { rows } = await client.query(
        `
        INSERT INTO junctions (
          id, name, mode, desired_signals, actual_signals, active_phase,
          transition_state, transition_target_phase, transition_expires_at,
          manual_expires_at, controller_status, pending_command_id, last_sequence_no, updated_at
        ) VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,'IDLE',NULL,NULL,NULL,'ONLINE',NULL,0,NOW())
        RETURNING *
        `,
        [id, name, mode, JSON.stringify(signals), JSON.stringify(signals), activePhase]
      );
      const row = normalizeJunctionRow(rows[0]);

      for (const direction of DIRECTIONS) {
        for (const vehicleType of VEHICLE_TYPES) {
          await client.query(
            `
            INSERT INTO lane_queues (junction_id, direction, vehicle_type, queue_count, oldest_arrival_at, updated_at)
            VALUES ($1,$2,$3,0,NULL,NOW())
            ON CONFLICT (junction_id, direction, vehicle_type) DO NOTHING
            `,
            [id, direction, vehicleType]
          );
        }
      }

      await writeAuditLog(client, {
        junctionId: id,
        eventType: 'JUNCTION_CREATED',
        mode: row.mode,
        direction: null,
        details: { id, name, activePhase, signals },
      });

      await client.query('COMMIT');
      const laneQueues = await getLaneQueues(pool, id);
      await syncTimersForRow(row);
      return { junction: row, laneQueues };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });
}

export async function ingestTelemetryEvent(payload) {
  const {
    event_id,
    eventId = event_id,
    junction_id,
    junctionId = junction_id,
    sequence_no,
    sequenceNo = sequence_no,
    event_type,
    eventType = event_type,
    direction,
    vehicle_type,
    vehicleType = vehicle_type,
    timestamp,
    occurredAt = timestamp,
  } = payload || {};

  const eid = eventId;
  const jid = junctionId;
  const seq = Number(sequenceNo);
  const type = eventType;
  const vType = vehicleType;

  if (!eid) throw new Error('event_id is required');
  if (!jid) throw new Error('junction_id is required');
  if (!Number.isFinite(seq)) throw new Error('sequence_no must be a number');
  if (!['VEHICLE_DETECTED', 'VEHICLE_CLEARED'].includes(type)) throw new Error('invalid event_type');
  validateDirection(direction);
  validateVehicleType(vType);

  return withJunctionLock(jid, async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const row = await getJunctionRowForUpdate(client, jid);
      if (!row) throw new Error(`Junction not found: ${jid}`);

      // Idempotent dedupe by event_id.
      const insertEvent = await client.query(
        `
        INSERT INTO processed_events (event_id, junction_id, sequence_no, payload)
        VALUES ($1, $2, $3, $4::jsonb)
        ON CONFLICT (event_id) DO NOTHING
        RETURNING event_id
        `,
        [eid, jid, seq, JSON.stringify(payload)]
      );

      if (insertEvent.rowCount === 0) {
        const existing = await client.query('SELECT * FROM processed_events WHERE event_id = $1', [eid]);
        await client.query('COMMIT');
        return { duplicate: true, event: existing.rows[0], junction: row, laneQueues: await getLaneQueues(pool, jid) };
      }

      // Out-of-order handling: do not let an old sequence regress last_sequence_no.
      const outOfOrder = seq <= Number(row.last_sequence_no || 0);
      const nextLastSeq = Math.max(Number(row.last_sequence_no || 0), seq);
      const occurredAtIso = occurredAt ? new Date(occurredAt).toISOString() : new Date().toISOString();

      // Queue mutation (safe). Never below 0.
      if (type === 'VEHICLE_DETECTED') {
        await client.query(
          `
          UPDATE lane_queues
          SET
            queue_count = queue_count + 1,
            oldest_arrival_at = COALESCE(oldest_arrival_at, $4::timestamptz),
            updated_at = NOW()
          WHERE junction_id = $1 AND direction = $2 AND vehicle_type = $3
          `,
          [jid, direction, vType, occurredAtIso]
        );
      } else {
        // VEHICLE_CLEARED
        await client.query(
          `
          UPDATE lane_queues
          SET
            queue_count = GREATEST(0, queue_count - 1),
            oldest_arrival_at = CASE
              WHEN GREATEST(0, queue_count - 1) = 0 THEN NULL
              ELSE oldest_arrival_at
            END,
            updated_at = NOW()
          WHERE junction_id = $1 AND direction = $2 AND vehicle_type = $3
          `,
          [jid, direction, vType]
        );
      }

      let updatedRow = row;
      // Always advance last_sequence_no monotonically; never regress.
      if (nextLastSeq !== Number(row.last_sequence_no || 0)) {
        const { rows } = await client.query(
          `UPDATE junctions SET last_sequence_no = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
          [jid, nextLastSeq]
        );
        updatedRow = normalizeJunctionRow(rows[0]);
      }

      await writeAuditLog(client, {
        junctionId: jid,
        eventType: type,
        mode: updatedRow.mode,
        direction,
        details: {
          event_id: eid,
          sequence_no: seq,
          out_of_order: outOfOrder,
          vehicle_type: vType,
          occurred_at: occurredAtIso,
          last_sequence_no_before: row.last_sequence_no,
          last_sequence_no_after: updatedRow.last_sequence_no,
        },
      });

      // Emergency preemption on detection for inactive phase (even during MANUAL).
      let finalRow = updatedRow;
      if (type === 'VEHICLE_DETECTED' && vType === 'EMERGENCY') {
        const targetPhase = makePhaseFromDirection(direction);
        const domain = rowToDomainState(updatedRow);
        const nextState = applyCommand(
          domain,
          { type: COMMAND_TYPES.EMERGENCY_PREEMPTION, direction, phase: targetPhase, requestedAtMs: nowMs() },
          nowMs()
        );
        const patch = domainStateToDbPatch(nextState, updatedRow, {
          controller_status: updatedRow.controller_status,
          pending_command_id: updatedRow.pending_command_id,
        });
        const before = updatedRow;
        finalRow = await applyDbPatch(client, jid, patch);
        await emitStateChangeAudit(client, before, finalRow, 'EMERGENCY_PREEMPTION', {
          event_id: eid,
          direction,
          targetPhase,
        }, direction);
        await syncTimersForRow(finalRow);
      } else {
        // On clear/detect in AUTOMATIC mode, we may reschedule when idle.
        const sched = await maybeScheduleAutomaticIfIdle(client, finalRow);
        finalRow = sched.row;
      }

      await client.query('COMMIT');
      await syncTimersForRow(finalRow);
      return {
        duplicate: false,
        outOfOrder,
        event: { event_id: eid, junction_id: jid, sequence_no: seq },
        junction: finalRow,
        laneQueues: await getLaneQueues(pool, jid),
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });
}

export async function handleJunctionCommand(junctionId, command) {
  if (!command || typeof command !== 'object') throw new Error('command is required');
  const type = command.type;

  if (![COMMAND_TYPES.MANUAL_GREEN_REQUEST, COMMAND_TYPES.RETURN_TO_AUTOMATIC].includes(type)) {
    throw new Error(`Unsupported command type: ${type}`);
  }
  if (type === COMMAND_TYPES.MANUAL_GREEN_REQUEST) {
    if (!['NS', 'EW'].includes(command.phase)) throw new Error('phase must be NS or EW');
  }

  return withJunctionLock(junctionId, async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const row = await getJunctionRowForUpdate(client, junctionId);
      if (!row) throw new Error(`Junction not found: ${junctionId}`);

      const prev = row;
      const domain = rowToDomainState(row);
      const now = nowMs();
      const nextState = applyCommand(domain, { ...command, requestedAtMs: command.requestedAtMs ?? now }, now);
      const patch = domainStateToDbPatch(nextState, row, {
        controller_status: row.controller_status,
        pending_command_id: row.pending_command_id,
      });
      let updated = await applyDbPatch(client, junctionId, patch);

      await emitStateChangeAudit(client, prev, updated, 'COMMAND_APPLIED', {
        command,
        forceAudit: true,
      }, null);

      // When a command causes desired signals to change, issue a controller command and start ACK timeout.
      const desiredChanged = JSON.stringify(prev.desired_signals) !== JSON.stringify(updated.desired_signals);
      let commandId = null;
      if (desiredChanged) {
        const issued = await recordControllerCommandAndAckTimeout(client, updated, `command:${type}`);
        updated = issued.updated;
        commandId = issued.commandId;
      }

      await client.query('COMMIT');
      await syncTimersForRow(updated);
      return { junction: updated, commandId, laneQueues: await getLaneQueues(pool, junctionId) };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });
}

export async function handleControllerAck({ junctionId, commandId, outcome, actualSignals, delayMs = 0, sequenceNo }) {
  if (!junctionId) throw new Error('junctionId is required');
  if (!commandId) throw new Error('commandId is required');
  if (!Object.values(CONTROLLER_OUTCOMES).includes(outcome)) {
    throw new Error(`outcome must be one of ${Object.values(CONTROLLER_OUTCOMES).join(', ')}`);
  }

  // Optional simulated controller delay (non-blocking for server; this request awaits intentionally to simulate).
  const ms = Number(delayMs || 0);
  if (ms > 0) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  return withJunctionLock(junctionId, async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const row = await getJunctionRowForUpdate(client, junctionId);
      if (!row) throw new Error(`Junction not found: ${junctionId}`);

      // Clear pending ack timer for this command id (if any).
      clearTimerMap(ackTimers, commandId);

      if (row.pending_command_id && row.pending_command_id !== commandId) {
        // Stale/unknown ack - record but do not corrupt state.
        await writeAuditLog(client, {
          junctionId,
          eventType: 'CONTROLLER_ACK_IGNORED',
          mode: row.mode,
          direction: null,
          details: { reason: 'COMMAND_ID_MISMATCH', expected: row.pending_command_id, got: commandId, outcome },
        });
        await client.query('COMMIT');
        return { ignored: true, junction: row, laneQueues: await getLaneQueues(pool, junctionId) };
      }

      const prev = row;
      const domain = rowToDomainState(row);
      const reportedSignals = actualSignals ?? (outcome === CONTROLLER_OUTCOMES.ACK ? row.desired_signals : row.actual_signals);
      const nextState = applyControllerReport(
        domain,
        { outcome, actualSignals: reportedSignals, sequenceNo, recovered: false },
        nowMs()
      );

      let controllerStatus = 'ONLINE';
      if (outcome === CONTROLLER_OUTCOMES.NACK) controllerStatus = 'NACK';
      if (outcome === CONTROLLER_OUTCOMES.OFFLINE) controllerStatus = 'OFFLINE';
      if (outcome === CONTROLLER_OUTCOMES.TIMEOUT) controllerStatus = 'TIMEOUT';
      if (nextState.mode === MODES.DEGRADED) {
        // Divergence or bad outcome => degraded and offline-ish.
        controllerStatus = outcome === CONTROLLER_OUTCOMES.ACK ? 'DIVERGED' : controllerStatus;
      }

      const patch = domainStateToDbPatch(nextState, row, {
        controller_status: controllerStatus,
        pending_command_id: null,
      });
      const updated = await applyDbPatch(client, junctionId, patch);

      await emitStateChangeAudit(client, prev, updated, 'CONTROLLER_ACK', {
        commandId,
        outcome,
        actualSignals: reportedSignals,
      });

      await client.query('COMMIT');
      await syncTimersForRow(updated);
      return { ignored: false, junction: updated, laneQueues: await getLaneQueues(pool, junctionId) };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });
}

export async function markControllerTimeout(junctionId, commandId) {
  return withJunctionLock(junctionId, async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const row = await getJunctionRowForUpdate(client, junctionId);
      if (!row) {
        await client.query('COMMIT');
        return null;
      }
      if (row.pending_command_id !== commandId) {
        await client.query('COMMIT');
        return row;
      }

      const prev = row;
      const domain = rowToDomainState(row);
      const nextState = applyControllerReport(domain, { outcome: CONTROLLER_OUTCOMES.TIMEOUT }, nowMs());
      const patch = domainStateToDbPatch(nextState, row, {
        controller_status: 'TIMEOUT',
        pending_command_id: null,
      });
      const updated = await applyDbPatch(client, junctionId, patch);
      await emitStateChangeAudit(client, prev, updated, 'CONTROLLER_ACK_TIMEOUT', { commandId, timeoutMs: 3000 });
      await client.query('COMMIT');
      await syncTimersForRow(updated);
      return updated;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });
}

export async function processTransitionIfDue(junctionId) {
  return withJunctionLock(junctionId, async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const row = await getJunctionRowForUpdate(client, junctionId);
      if (!row) {
        await client.query('COMMIT');
        return null;
      }

      const expiresMs = toMs(row.transition_expires_at);
      if (!expiresMs || nowMs() < expiresMs) {
        await client.query('COMMIT');
        await syncTimersForRow(row);
        return row;
      }
      if (row.transition_state === 'IDLE') {
        await client.query('COMMIT');
        clearTimerMap(transitionTimers, junctionId);
        return row;
      }

      const prev = row;
      const domain = rowToDomainState(row);
      const nextState = tick(domain, nowMs());
      let patch = domainStateToDbPatch(nextState, row, {
        controller_status: row.controller_status,
        pending_command_id: row.pending_command_id,
      });
      let updated = await applyDbPatch(client, junctionId, patch);
      await emitStateChangeAudit(client, prev, updated, 'TRANSITION_TICK', {
        dueAt: row.transition_expires_at,
        firedAt: new Date().toISOString(),
      });

      // If desired changed due to transition (YELLOW->ALL_RED or ALL_RED->GREEN), issue controller command + ACK timeout.
      const desiredChanged = JSON.stringify(prev.desired_signals) !== JSON.stringify(updated.desired_signals);
      if (desiredChanged) {
        const issued = await recordControllerCommandAndAckTimeout(client, updated, `transition:${prev.transition_state}->${updated
.transition_state}`);
        updated = issued.updated;
      }

      // If transition completed and mode is AUTOMATIC, re-evaluate scheduling.
      if (updated.transition_state === 'IDLE' && updated.mode === MODES.AUTOMATIC) {
        const sched = await maybeScheduleAutomaticIfIdle(client, updated);
        updated = sched.row;
      }

      await client.query('COMMIT');
      await syncTimersForRow(updated);
      return updated;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });
}

export async function expireManualIfDue(junctionId) {
  return withJunctionLock(junctionId, async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const row = await getJunctionRowForUpdate(client, junctionId);
      if (!row) {
        await client.query('COMMIT');
        return null;
      }
      const manualExpires = toMs(row.manual_expires_at);
      if (!manualExpires || nowMs() < manualExpires) {
        await client.query('COMMIT');
        await syncTimersForRow(row);
        return row;
      }
      if (row.mode !== MODES.MANUAL) {
        // Clear stale manual expiry.
        const { rows } = await client.query(
          `UPDATE junctions SET manual_expires_at = NULL, updated_at = NOW() WHERE id = $1 RETURNING *`,
          [junctionId]
        );
        await client.query('COMMIT');
        const updated = normalizeJunctionRow(rows[0]);
        await syncTimersForRow(updated);
        return updated;
      }
      if (row.transition_state !== TRANSITION_STATES.IDLE) {
        // Don't yank mode mid-transition; reschedule check.
        await client.query('COMMIT');
        scheduleManualExpiryTimer(junctionId, manualExpires);
        return row;
      }

      const prev = row;
      const { rows } = await client.query(
        `
        UPDATE junctions
        SET mode = 'AUTOMATIC', manual_expires_at = NULL, updated_at = NOW()
        WHERE id = $1
        RETURNING *
        `,
        [junctionId]
      );
      let updated = normalizeJunctionRow(rows[0]);
      await emitStateChangeAudit(client, prev, updated, 'MANUAL_EXPIRED', { expiredAt: row.manual_expires_at });

      const sched = await maybeScheduleAutomaticIfIdle(client, updated);
      updated = sched.row;

      await client.query('COMMIT');
      await syncTimersForRow(updated);
      return updated;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });
}

export async function getJunctionHistory(junctionId, filters = {}) {
  const { event_type, direction, mode, limit = 100 } = filters;
  const clauses = ['junction_id = $1'];
  const values = [junctionId];
  let i = 2;
  if (event_type) { clauses.push(`event_type = $${i++}`); values.push(event_type); }
  if (direction) { clauses.push(`direction = $${i++}`); values.push(direction); }
  if (mode) { clauses.push(`mode = $${i++}`); values.push(mode); }
  values.push(Math.min(Number(limit) || 100, 500));

  const { rows } = await pool.query(
    `
    SELECT id, junction_id, event_type, mode, direction, details, created_at
    FROM audit_logs
    WHERE ${clauses.join(' AND ')}
    ORDER BY created_at DESC, id DESC
    LIMIT $${i}
    `,
    values
  );
  return rows;
}

export async function resumeTimersOnBoot() {
  const { rows } = await pool.query('SELECT * FROM junctions');
  for (const row of rows) {
    await syncTimersForRow(normalizeJunctionRow(row));
  }
  return { scheduled: rows.length };
}
