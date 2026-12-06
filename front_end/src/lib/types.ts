export type Direction = 'NORTH' | 'SOUTH' | 'EAST' | 'WEST';
export type VehicleType = 'EMERGENCY' | 'TRUCK' | 'FORKLIFT' | 'EMPLOYEE_VEHICLE';
export type Phase = 'NS' | 'EW';
export type Signal = 'GREEN' | 'YELLOW' | 'RED';
export type Mode = 'AUTOMATIC' | 'MANUAL' | 'EMERGENCY' | 'DEGRADED';
export type TransitionState = 'IDLE' | 'YELLOW' | 'ALL_RED' | 'TO_YELLOW' | 'TO_ALL_RED' | 'TO_GREEN' | string;
export type ControllerStatus = 'ONLINE' | 'OFFLINE' | 'DEGRADED' | 'PENDING' | 'NACK' | 'TIMEOUT' | 'DIVERGED' | string;

export interface Signals {
  NS: Signal;
  EW: Signal;
}

export interface Junction {
  id: string;
  name: string;
  mode: Mode;
  desired_signals: Signals;
  actual_signals: Signals;
  active_phase: Phase;
  transition_state: TransitionState;
  transition_target_phase: Phase | null;
  transition_expires_at: string | null;
  manual_expires_at: string | null;
  controller_status: ControllerStatus;
  pending_command_id: string | null;
  last_sequence_no: number;
  updated_at: string;
}

export interface LaneQueue {
  direction: Direction;
  vehicle_type: VehicleType;
  queue_count: number;
  oldest_arrival_at: string | null;
  updated_at: string;
}

export interface JunctionDetail {
  junction: Junction;
  laneQueues: LaneQueue[];
}

export interface JunctionListResponse {
  junctions: JunctionDetail[];
}

export interface AuditLogEntry {
  id: number;
  junction_id: string;
  event_type: string;
  mode: string | null;
  direction: string | null;
  details: unknown;
  created_at: string;
}

export interface HistoryResponse {
  junctionId: string;
  history: AuditLogEntry[];
}

export interface ApiError {
  error: string;
  details?: unknown;
}

export type TelemetryEventType = 'VEHICLE_DETECTED' | 'VEHICLE_CLEARED';

export interface TelemetryPayload {
  event_id: string;
  junction_id: string;
  sequence_no: number;
  event_type: TelemetryEventType;
  direction: Direction;
  vehicle_type: VehicleType;
  timestamp: string;
}
