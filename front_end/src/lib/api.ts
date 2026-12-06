import type {
  ApiError,
  Direction,
  HistoryResponse,
  JunctionDetail,
  JunctionListResponse,
  Phase,
  TelemetryPayload,
  VehicleType,
} from './types';

const API_BASE = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers || {}),
      },
      cache: 'no-store',
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Network error';
    throw new Error(`Cannot reach backend at ${API_BASE}. ${msg}`);
  }

  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  if (!res.ok) {
    const e = (data || {}) as ApiError;
    const detailText = e.details ? ` (${JSON.stringify(e.details)})` : '';
    throw new Error((e.error || `Request failed (${res.status})`) + detailText);
  }
  return data as T;
}

export function getHealth() {
  return request<{ ok: boolean; service: string; now: string }>('/api/health');
}

export function listJunctions() {
  return request<JunctionListResponse>('/api/junctions');
}

export function getJunction(id: string) {
  return request<JunctionDetail>(`/api/junctions/${encodeURIComponent(id)}`);
}

export function createJunction(payload: { id: string; name: string; mode?: 'AUTOMATIC' | 'MANUAL'; activePhase?: Phase }) {
  return request<JunctionDetail>('/api/junctions', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function postTelemetryEvent(payload: TelemetryPayload) {
  return request<{ duplicate: boolean; junction: JunctionDetail['junction']; laneQueues: JunctionDetail['laneQueues'] }>(
    '/api/telemetry/events',
    { method: 'POST', body: JSON.stringify(payload) }
  );
}

export function sendManualCommand(junctionId: string, command: { type: 'MANUAL_GREEN_REQUEST'; phase: Phase } | { type: 'RETURN_TO_AUTOMATIC' }) {
  return request<{ junction: JunctionDetail['junction']; commandId: string | null; laneQueues: JunctionDetail['laneQueues'] }>(
    `/api/junctions/${encodeURIComponent(junctionId)}/commands`,
    { method: 'POST', body: JSON.stringify(command) }
  );
}

export function sendControllerAck(payload: {
  junctionId: string;
  commandId: string;
  outcome: 'ACK' | 'NACK' | 'OFFLINE' | 'TIMEOUT';
  actualSignals?: { NS: 'GREEN' | 'YELLOW' | 'RED'; EW: 'GREEN' | 'YELLOW' | 'RED' };
  delayMs?: number;
}) {
  return request<{ ignored: boolean; junction: JunctionDetail['junction']; laneQueues: JunctionDetail['laneQueues'] }>(
    '/api/controller/ack',
    { method: 'POST', body: JSON.stringify(payload) }
  );
}

export function getHistory(
  junctionId: string,
  filters: { event_type?: string; direction?: Direction | ''; mode?: string } = {}
) {
  const params = new URLSearchParams();
  if (filters.event_type) params.set('event_type', filters.event_type);
  if (filters.direction) params.set('direction', filters.direction);
  if (filters.mode) params.set('mode', filters.mode);
  if (!params.has('limit')) params.set('limit', '100');
  const qs = params.toString();
  return request<HistoryResponse>(`/api/junctions/${encodeURIComponent(junctionId)}/history${qs ? `?${qs}` : ''}`);
}

export function makeEventId(prefix = 'evt') {
  // unique enough for UI-triggered telemetry; backend dedupes by event_id
  const rand = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${prefix}_${rand}`;
}

export { API_BASE };
