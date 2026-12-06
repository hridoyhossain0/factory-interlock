CREATE TABLE IF NOT EXISTS junctions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'AUTOMATIC',
  desired_signals JSONB NOT NULL,
  actual_signals JSONB NOT NULL,
  active_phase TEXT NOT NULL DEFAULT 'NS',
  transition_state TEXT NOT NULL DEFAULT 'IDLE',
  transition_target_phase TEXT,
  transition_expires_at TIMESTAMPTZ,
  manual_expires_at TIMESTAMPTZ,
  controller_status TEXT NOT NULL DEFAULT 'ONLINE',
  pending_command_id TEXT,
  last_sequence_no BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS lane_queues (
  junction_id TEXT REFERENCES junctions(id) ON DELETE CASCADE,
  direction TEXT NOT NULL,
  vehicle_type TEXT NOT NULL,
  queue_count INT NOT NULL DEFAULT 0 CHECK (queue_count >= 0),
  oldest_arrival_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (junction_id, direction, vehicle_type)
);

CREATE TABLE IF NOT EXISTS processed_events (
  event_id TEXT PRIMARY KEY,
  junction_id TEXT REFERENCES junctions(id) ON DELETE CASCADE,
  sequence_no BIGINT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGSERIAL PRIMARY KEY,
  junction_id TEXT REFERENCES junctions(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  mode TEXT NOT NULL,
  direction TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
