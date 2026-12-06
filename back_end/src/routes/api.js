import { Router } from 'express';
import { z } from 'zod';
import {
  createJunction,
  getJunctionById,
  getJunctionHistory,
  handleControllerAck,
  handleJunctionCommand,
  ingestTelemetryEvent,
  listJunctions,
} from '../services/junctionService.js';

const router = Router();

const directionSchema = z.enum(['NORTH', 'SOUTH', 'EAST', 'WEST']);
const vehicleTypeSchema = z.enum(['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE']);
const modeSchema = z.enum(['AUTOMATIC', 'MANUAL']);
const phaseSchema = z.enum(['NS', 'EW']);

const createJunctionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  mode: modeSchema.optional(),
  activePhase: phaseSchema.optional(),
});

const telemetrySchema = z.object({
  event_id: z.string().min(1).optional(),
  eventId: z.string().min(1).optional(),
  junction_id: z.string().min(1).optional(),
  junctionId: z.string().min(1).optional(),
  sequence_no: z.number().int().nonnegative().optional(),
  sequenceNo: z.number().int().nonnegative().optional(),
  event_type: z.enum(['VEHICLE_DETECTED', 'VEHICLE_CLEARED']).optional(),
  eventType: z.enum(['VEHICLE_DETECTED', 'VEHICLE_CLEARED']).optional(),
  direction: directionSchema,
  vehicle_type: vehicleTypeSchema.optional(),
  vehicleType: vehicleTypeSchema.optional(),
  timestamp: z.string().optional(),
  occurredAt: z.string().optional(),
}).refine((v) => (v.event_id || v.eventId) && (v.junction_id || v.junctionId) && (v.event_type || v.eventType) && (v.vehicle_type || v.vehicleType) && (v.sequence_no !== undefined || v.sequenceNo !== undefined), {
  message: 'event_id/eventId, junction_id/junctionId, sequence_no/sequenceNo, event_type/eventType, vehicle_type/vehicleType are required',
});

const commandSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('MANUAL_GREEN_REQUEST'),
    phase: phaseSchema,
    requestedAtMs: z.number().optional(),
  }),
  z.object({
    type: z.literal('RETURN_TO_AUTOMATIC'),
  }),
]);

const ackSchema = z.object({
  junctionId: z.string().min(1),
  commandId: z.string().min(1),
  outcome: z.enum(['ACK', 'NACK', 'OFFLINE', 'TIMEOUT']),
  actualSignals: z.object({
    NS: z.enum(['GREEN', 'YELLOW', 'RED']),
    EW: z.enum(['GREEN', 'YELLOW', 'RED']),
  }).optional(),
  delayMs: z.number().int().min(0).max(30000).optional(),
  sequenceNo: z.number().int().nonnegative().optional(),
});

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

router.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'factory-interlock-backend', now: new Date().toISOString() });
});

router.get('/junctions', asyncHandler(async (_req, res) => {
  const junctions = await listJunctions();
  res.json({ junctions });
}));

router.get('/junctions/:id', asyncHandler(async (req, res) => {
  const data = await getJunctionById(req.params.id);
  if (!data) return res.status(404).json({ error: 'Junction not found' });
  res.json(data);
}));

router.post('/junctions', asyncHandler(async (req, res) => {
  const parsed = createJunctionSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid request body', details: parsed.error.flatten() });
  const created = await createJunction(parsed.data);
  res.status(201).json(created);
}));

router.post('/telemetry/events', asyncHandler(async (req, res) => {
  const parsed = telemetrySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid telemetry payload', details: parsed.error.flatten() });
  const result = await ingestTelemetryEvent(parsed.data);
  res.status(result.duplicate ? 200 : 201).json(result);
}));

router.post('/junctions/:id/commands', asyncHandler(async (req, res) => {
  const parsed = commandSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid command', details: parsed.error.flatten() });
  const result = await handleJunctionCommand(req.params.id, parsed.data);
  res.json(result);
}));

router.post('/controller/ack', asyncHandler(async (req, res) => {
  const parsed = ackSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid ack payload', details: parsed.error.flatten() });
  const result = await handleControllerAck(parsed.data);
  res.json(result);
}));

router.get('/junctions/:id/history', asyncHandler(async (req, res) => {
  const filters = {
    event_type: typeof req.query.event_type === 'string' ? req.query.event_type : undefined,
    direction: typeof req.query.direction === 'string' ? req.query.direction : undefined,
    mode: typeof req.query.mode === 'string' ? req.query.mode : undefined,
    limit: typeof req.query.limit === 'string' ? req.query.limit : undefined,
  };
  const history = await getJunctionHistory(req.params.id, filters);
  res.json({ junctionId: req.params.id, history });
}));

// Error handler (API)
router.use((err, _req, res, _next) => {
  const status = err.message?.includes('not found') ? 404 : 400;
  res.status(status).json({ error: err.message || 'Internal server error' });
});

export default router;
