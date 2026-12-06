# Factory Interlock

`factory-interlock` is a safety-first factory junction traffic/interlock system:

- **Backend (`back_end/`)**: Node.js + Express (ESM) + raw PostgreSQL (`pg`, no ORM). Contains a framework-agnostic domain engine for scheduling and signal-state transitions, plus a service layer that owns SQL transactions, timers, recovery, and audit logging.
- **Frontend (`front_end/`)**: Next.js (App Router) + TypeScript + Tailwind CSS Operator Console that polls the backend every 1s and calls the real API (no mock mode).

The system enforces a hard safety invariant: **North/South and East/West can never be GREEN at the same time**, and every phase switch uses a mandatory clearance sequence.

---

## 1) Quick Start & Verification Guide

### Prerequisites
- Node.js (LTS recommended) + npm
- PostgreSQL 14+ (local or remote)

### PostgreSQL setup
1. Ensure PostgreSQL is running.
2. Create the database (default name used by the project):

```sql
CREATE DATABASE factory_interlock;
```

The backend applies `back_end/src/db/schema.sql` on startup (`initDatabase()`) and idempotently seeds:
- `junction_a` (`Junction A`, `AUTOMATIC`, `active_phase='NS'`, `transition_state='IDLE'`, `controller_status='ONLINE'`, `last_sequence_no=0`, desired/actual `{"NS":"GREEN","EW":"RED"}`)
- 16 lane queue rows for `junction_a` (`NORTH/SOUTH/EAST/WEST` × `EMERGENCY/TRUCK/FORKLIFT/EMPLOYEE_VEHICLE`, `queue_count=0`)

### Backend environment (`back_end/.env`)
Create `back_end/.env` (or copy from `.env.example`):

```env
PORT=4000
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/factory_interlock
```

Notes:
- `dotenv` is loaded in `back_end/src/db/pool.js` before the `pg.Pool` is created.
- The backend throws a clear error if `DATABASE_URL` is missing/empty (prevents the `SASL ... client password must be a string` failure mode).

### Frontend environment (`front_end/.env.local`)
Create `front_end/.env.local`:

```env
NEXT_PUBLIC_API_URL=http://localhost:4000
```

### Start the backend (API on `http://localhost:4000`)
```bash
cd back_end
npm install
npm run dev
```

Backend startup order (`back_end/src/server.js`):
1. `initDatabase()` (apply schema + seed)
2. `recoverJunctionsOnBoot()` (safe crash recovery)
3. `resumeTimersOnBoot()` (reschedule persisted timers)
4. `app.listen(PORT || 4000)`

Health check:
```bash
curl http://localhost:4000/api/health
```

### Start the frontend (Operator Console on `http://localhost:3000`)
```bash
cd front_end
npm install
npm run dev
```

Open `http://localhost:3000`. The console polls the backend every 1 second and shows a red banner when the backend is offline or rejects a request.

### Run backend tests (Vitest)
```bash
cd back_end
npm test
```

Covers domain scheduling/state-machine rules (no conflicting greens, 5s yellow + 2s all-red clearance, emergency preemption during manual, priority order, starvation protection, degraded/divergence handling).

### Run frontend typecheck
```bash
cd front_end
npx --no-install tsc --noEmit -p tsconfig.json
```

### Sample `curl` checks (end-to-end)

> The examples below assume the backend is running on `http://localhost:4000` and `jq` is optional.

#### 1. List junctions / inspect seeded junction
```bash
curl http://localhost:4000/api/junctions
curl http://localhost:4000/api/junctions/junction_a
```

#### 2. Create `junction_b`
```bash
curl -X POST http://localhost:4000/api/junctions \
  -H "Content-Type: application/json" \
  -d '{"id":"junction_b","name":"Junction B","mode":"AUTOMATIC","activePhase":"NS"}'
```

#### 3. Telemetry ingestion (idempotency by `event_id`)
First send (accepted / processed):
```bash
curl -X POST http://localhost:4000/api/telemetry/events \
  -H "Content-Type: application/json" \
  -d '{
    "event_id":"evt-demo-1",
    "junction_id":"junction_a",
    "sequence_no":1,
    "event_type":"VEHICLE_DETECTED",
    "direction":"NORTH",
    "vehicle_type":"TRUCK",
    "timestamp":"2026-12-06T10:00:00.000Z"
  }'
```

Replay the **same** `event_id` (deduped; no double-count):
```bash
curl -X POST http://localhost:4000/api/telemetry/events \
  -H "Content-Type: application/json" \
  -d '{
    "event_id":"evt-demo-1",
    "junction_id":"junction_a",
    "sequence_no":1,
    "event_type":"VEHICLE_DETECTED",
    "direction":"NORTH",
    "vehicle_type":"TRUCK",
    "timestamp":"2026-12-06T10:00:00.000Z"
  }'
```

Expected: response contains `"duplicate": true` on the replay.

#### 4. Negative-queue clamping (`VEHICLE_CLEARED` never goes below 0)
Send a clear event for a lane that is already empty (use a unique `event_id` and a higher `sequence_no`):
```bash
curl -X POST http://localhost:4000/api/telemetry/events \
  -H "Content-Type: application/json" \
  -d '{
    "event_id":"evt-clear-empty-1",
    "junction_id":"junction_a",
    "sequence_no":2,
    "event_type":"VEHICLE_CLEARED",
    "direction":"WEST",
    "vehicle_type":"EMPLOYEE_VEHICLE",
    "timestamp":"2026-12-06T10:00:05.000Z"
  }'
```

Then verify the queue count is clamped at 0:
```bash
curl http://localhost:4000/api/junctions/junction_a
```

(Inspect `laneQueues` for `WEST` / `EMPLOYEE_VEHICLE` -> `queue_count` should remain `0`.)

#### 5. Manual command + controller ACK (optional smoke)
Request manual green for EW:
```bash
curl -X POST http://localhost:4000/api/junctions/junction_a/commands \
  -H "Content-Type: application/json" \
  -d '{"type":"MANUAL_GREEN_REQUEST","phase":"EW"}'
```

The response includes `commandId` when a controller command was issued. ACK it:
```bash
curl -X POST http://localhost:4000/api/controller/ack \
  -H "Content-Type: application/json" \
  -d '{
    "junctionId":"junction_a",
    "commandId":"<COMMAND_ID_FROM_PREVIOUS_RESPONSE>",
    "outcome":"ACK",
    "actualSignals":{"NS":"YELLOW","EW":"RED"}
  }'
```

#### 6. Filterable history
```bash
curl "http://localhost:4000/api/junctions/junction_a/history?event_type=VEHICLE_DETECTED&direction=NORTH&mode=AUTOMATIC"
```

---

## 2) Section 1 — Architecture & Concurrency Strategy

### Domain separation (clean boundaries)

#### 1. Framework-agnostic domain engine (`back_end/src/domain/`)
- **No Express, no `pg`, no timers, no SQL.**
- Pure functions over plain state objects.
- Files:
  - `scheduler.js`: queue normalization + scoring (`calculatePhaseScores`) and phase helpers.
  - `stateMachine.js`: safety invariants, command application, transition ticking, controller outcome handling (`applyCommand`, `tick`, `applyControllerReport`, etc.).

This makes the safety logic unit-testable with Vitest (`back_end/tests/domain.test.js`) without a database or HTTP server.

#### 2. Raw SQL persistence / service layer (`back_end/src/services/junctionService.js`)
- Owns **all** PostgreSQL reads/writes (`pg` pool), transactions, and runtime timers.
- Translates DB rows <-> domain state (`rowToDomainState`, `domainStateToDbPatch`).
- Persists:
  - junction runtime state (`junctions`)
  - lane queues (`lane_queues`)
  - dedupe ledger (`processed_events`)
  - audit/event history (`audit_logs`)
- Emits controller command records and schedules ACK timeouts.
- Enforces idempotency and safe queue updates in SQL.

#### 3. Transport layer (`back_end/src/routes/api.js`, `back_end/src/server.js`)
- Express router validates requests with **zod** and maps HTTP <-> service calls.
- Centralized JSON error handler returns 4xx with error details.
- `server.js` wires middleware/CORS/JSON parsing, mounts `/api`, and performs startup init/recovery/timer resync before listening.

#### 4. Operator console UI (`front_end/`)
- Next.js App Router + TypeScript + Tailwind.
- `src/lib/api.ts` is a thin typed API client (matches backend field names/payloads).
- `src/app/page.tsx` orchestrates polling and user actions; components render live state, controls, and history.
- No backend modifications were required for the UI.

### Concurrency strategy (race-condition protection)

The backend protects per-junction consistency with **two layers**:

1. **In-process per-junction async mutex** (`withJunctionLock` in `junctionService.js`)
   - A promise-tail lock per `junctionId` serializes concurrent operations in the same Node process.
   - Prevents interleaving of read/compute/write sequences for the same junction (telemetry, commands, timer ticks, ACKs).

2. **PostgreSQL transaction + row lock** (`BEGIN ... SELECT ... FOR UPDATE ... COMMIT/ROLLBACK`)
   - Mutating operations load the junction row with `SELECT ... FROM junctions WHERE id = $1 FOR UPDATE`.
   - Ensures correctness across multiple processes/instances (and protects against stale writes).
   - Queue updates and audit inserts happen inside the same transaction as the state mutation.

### Idempotency and ordering

- **Telemetry dedupe by `event_id`**:
  - `processed_events.event_id` is a primary key.
  - Ingestion uses `INSERT ... ON CONFLICT (event_id) DO NOTHING`.
  - Duplicate events return `{ duplicate: true }` and do **not** mutate queues/state again.

- **Monotonic `sequence_no` / `last_sequence_no`**:
  - `junctions.last_sequence_no` is advanced with `max(current, incoming)` (never regresses).
  - Out-of-order events are still recorded (and can be marked in audit details as `out_of_order`) but cannot move sequence state backward.

- **Safe queue decrement**:
  - `VEHICLE_CLEARED` uses `GREATEST(0, queue_count - 1)` and clears `oldest_arrival_at` when count reaches 0.
  - `queue_count` also has a DB `CHECK (queue_count >= 0)` constraint.

### Non-blocking timers + persisted expiry timestamps

The service uses `setTimeout` for runtime wakeups, but **persists deadlines in PostgreSQL** so restarts can recover:

- Transition deadlines: `transition_expires_at` (YELLOW/ALL_RED phases)
- Manual override expiry: `manual_expires_at`
- Controller ACK timeout: in-memory 3s timer per pending command (safe fallback on restart is crash recovery to `DEGRADED` + `ALL_RED` if state is uncertain)

Timer handlers are async and non-blocking:
- no request handler sleeps for business timing
- delayed ACK simulation (`delayMs`) is an explicit API feature for testing only
- timers are `unref()`'d where supported
- on boot, `resumeTimersOnBoot()` re-schedules transition/manual timers from persisted DB timestamps

---

## 3) Section 2 — Scheduling & State Machine

### Exact scoring formula (per lane queue entry)

For each queue entry (direction + vehicle type) with a non-negative count:

```text
Score = (QueueCount * PriorityWeight) + (WaitSeconds * 1.5) + StarvationBonus
```

Where:
- `QueueCount` = vehicles waiting in that lane/type queue
- `PriorityWeight`:
  - `EMERGENCY = 100`
  - `TRUCK = 25`
  - `FORKLIFT = 10`
  - `EMPLOYEE_VEHICLE = 3`
- `WaitSeconds * 1.5` = linear wait pressure (`WAIT_SCORE_PER_SECOND = 1.5`)
- `StarvationBonus = +40` **only when** `WaitSeconds >= 15` **and** `QueueCount > 0`

Phase scores are sums over directions:
- `NS = NORTH + SOUTH`
- `EW = EAST + WEST`

`scheduler.js` computes both totals and a per-entry breakdown (`calculatePhaseScores(queues, nowMs)`).

### Priority order and starvation protection
- Strict priority order is encoded by weights: `EMERGENCY > TRUCK > FORKLIFT > EMPLOYEE_VEHICLE`.
- Starvation protection: aging queues gain +1.5 score/sec, and long-waiting non-empty queues (`>= 15s`) get a +40 bonus.
- Automatic scheduling tie-break is deterministic: **keep current phase** on score tie (prevents flapping).

### Safety invariants and transition rules (state machine)

Core invariants (`stateMachine.js`):
- **No conflicting greens**: `NS` and `EW` may never both be `GREEN` (`areSignalsConflictFree`).
- **Clients send intents/commands only** (e.g. manual request / return-to-auto / emergency preemption), never raw signal states.
- **`desired_signals` and `actual_signals` are separate**.
- **No direct `GREEN -> GREEN` phase switch**.

Mandatory clearance sequence for a phase switch:
1. `GREEN -> YELLOW` (active phase turns yellow) for **5000ms**
2. `YELLOW -> ALL_RED` for **2000ms**
3. `ALL_RED -> GREEN` for the target phase (only after clearance completes)

The domain enforces this via `startClearanceToPhase(...)` + `tick(...)` (time-based, deterministic).

### `desired_signals` vs `actual_signals` and `DEGRADED` handling

- `desired_signals` = what the system commands the controller to display.
- `actual_signals` = what the controller reports/applies.
- On state-changing commands/transitions, the backend issues a controller command record (`CONTROLLER_COMMAND_ISSUED`), stores a pending command ID, and starts a 3s ACK timeout.

`applyControllerReport(...)` / service ACK handling:
- `ACK` with matching signals keeps the junction healthy (`ONLINE`).
- `ACK` with mismatched `actualSignals` => **`DEGRADED`** (`SIGNAL_DIVERGENCE`) and controller status marked diverged.
- `NACK` => `DEGRADED`.
- `OFFLINE` => `DEGRADED` / offline status.
- `TIMEOUT` (explicit or 3s timer) => `DEGRADED` / timeout status.

The UI shows both desired and actual signals side-by-side so operators can see divergence immediately.

### Emergency preemption vs manual override arbitration/expiration

- **Manual request** (`MANUAL_GREEN_REQUEST`, phase `NS|EW`):
  - Sets mode to `MANUAL`
  - Stores a manual expiry (`manual_expires_at`, 60s)
  - Still uses the safe clearance sequence when switching phases

- **Emergency preemption** (`VEHICLE_DETECTED` with `vehicle_type='EMERGENCY'`):
  - Computes target phase from direction (`NORTH/SOUTH -> NS`, `EAST/WEST -> EW`)
  - **Overrides MANUAL mode immediately** (emergency wins)
  - Clears manual request
  - **Still uses the same safe clearance sequence** (no unsafe jump to green)

- **Return to automatic** (`RETURN_TO_AUTOMATIC`):
  - Clears manual request and returns mode to `AUTOMATIC` (without forcing an unsafe mid-transition jump)

- **Manual expiration**:
  - When manual expiry is due and junction is idle, service/domain returns to `AUTOMATIC` and re-runs automatic scheduling.
  - If expiry is due mid-transition, the transition is allowed to finish safely and expiry is rechecked.

---

## 4) Section 3 — Crash Recovery Protocol

### What is persisted in PostgreSQL

`back_end/src/db/schema.sql` defines:

- `junctions`
  - identity/mode (`id`, `name`, `mode`)
  - desired vs actual signals (`desired_signals`, `actual_signals` JSONB)
  - phase/transition state (`active_phase`, `transition_state`, `transition_target_phase`)
  - persisted deadlines (`transition_expires_at`, `manual_expires_at`)
  - controller tracking (`controller_status`, `pending_command_id`)
  - sequencing (`last_sequence_no`, `updated_at`)

- `lane_queues`
  - per-junction/per-direction/per-vehicle queue counts
  - `oldest_arrival_at` for wait-time scoring
  - non-negative count constraint

- `processed_events`
  - `event_id` PK for idempotent telemetry dedupe
  - payload + sequence number for audit/debug/replay analysis

- `audit_logs`
  - append-only operational history (event type, mode, direction, JSON details, timestamp)
  - used by the UI history panel and for recovery/timeout/transition traceability

### Boot recovery (`recoverJunctionsOnBoot()`)

On startup (`server.js`), after DB init and before listening:
1. `recoverJunctionsOnBoot()` (`back_end/src/db/recovery.js`) scans all junctions (`SELECT ... FOR UPDATE` in a transaction).
2. It detects unsafe/uncertain states, including:
   - mid-transition states (`YELLOW`, `ALL_RED`, or `TO_*` variants)
   - desired/actual signal divergence
   - controller status `OFFLINE`
3. For each affected junction it conservatively forces a safe state:
   - `desired_signals = {"NS":"RED","EW":"RED"}`
   - `actual_signals = {"NS":"RED","EW":"RED"}`
   - `mode = 'DEGRADED'`
   - `transition_state = 'IDLE'`
   - clears `transition_target_phase`, `transition_expires_at`, `manual_expires_at`, `pending_command_id`
   - sets `controller_status = 'OFFLINE'`
4. It inserts an `audit_logs` row with `event_type='CRASH_RECOVERY'` containing before/after details.
5. It commits the transaction (or rolls back on error).

This is intentionally conservative: after an uncertain restart, **ALL_RED + DEGRADED** is safer than guessing and possibly creating conflicting greens.

### Timer resync (`resumeTimersOnBoot()`)

After recovery, `resumeTimersOnBoot()` reloads junction rows and reschedules non-blocking timers from persisted timestamps:
- transition timers from `transition_expires_at` (when in `YELLOW`/`ALL_RED`)
- manual expiry timers from `manual_expires_at` (when in `MANUAL`)

This preserves the “timers + persisted deadlines” model across restarts without blocking the server.

---

## 5) Section 4 — Assumptions / Questions / Requirement Issues

### Concrete assumptions made (and where reflected)

- **Telemetry event naming**: backend and UI use `VEHICLE_DETECTED` / `VEHICLE_CLEARED` (not `VEHICLE_ARRIVED`). The API schema and UI payloads are aligned to this.
- **Manual override TTL**: 60 seconds (`MANUAL_REQUEST_DURATION_MS = 60_000`) from command application; stored as `manual_expires_at`.
- **Transition timing**: fixed `YELLOW = 5000ms`, `ALL_RED = 2000ms` (domain constants; persisted deadline used for recovery/resume).
- **Controller ACK timeout**: 3 seconds (`scheduleAckTimeout(..., 3000)`) after a controller command is issued. Timeout marks degraded/timeout state.
- **Out-of-order `sequence_no` behavior**: accepted; event is deduped by `event_id`; `last_sequence_no` only moves forward (`max`). Old/late sequences do not regress state.
- **Duplicate telemetry**: duplicates are detected by `processed_events.event_id` and do not re-apply queue mutations.
- **Queue decrement safety**: `VEHICLE_CLEARED` clamps at zero (`GREATEST(0, queue_count - 1)`), so negative queues cannot occur.
- **Emergency precedence**: emergency preemption overrides manual mode but still passes through safe clearance (no direct jump to conflicting/unsafe green).
- **Controller ACK simulation**: API supports optional `delayMs` (0..30000) for delayed ACK testing; UI uses a 2s delayed ACK button.
- **Scheduler tie-break**: score tie keeps the current phase to avoid oscillation.
- **Single-process timer ownership**: timers are in-process; persisted expiry timestamps + boot resync provide restart safety. (Multi-instance leader election would be a future improvement.)

### Design trade-offs

- **Raw SQL + small service layer** (instead of ORM): more explicit transactions/locking and easier to reason about for concurrency/idempotency rules.
- **Domain purity** over convenience: domain has no DB/HTTP/timer side effects, which simplifies correctness testing but requires mapping code in the service layer.
- **Conservative crash recovery** (ALL_RED + DEGRADED): favors safety over availability after uncertain restarts.
- **1s polling UI** (instead of SSE/WebSockets): simpler to implement/debug and acceptable for a demo/operator console; less efficient/real-time than push.

### Requirement interpretation notes / minor gaps to be aware of

- The problem statement mentions “transition timers” broadly; the implementation persists transition/manual deadlines and resyncs them on boot. ACK timeout uses an in-memory timer (safe fallback is recovery to degraded on uncertain restart).
- The backend stores transition states as `IDLE/YELLOW/ALL_RED` (with target/expiry fields) while still satisfying the required clearance semantics; the recovery logic also recognizes `TO_*` variants defensively.
- No authentication/authorization is implemented (operator console is assumed trusted/local for this exercise).

---

## 6) Section 5 — Implementation Status & Next Steps

### Implemented and verified

**Backend**
- Raw `pg` + Express ESM backend with `.env` loading and `DATABASE_URL` validation before pool creation.
- Schema + idempotent seed for `junction_a` and 16 lane queues.
- Framework-agnostic domain scheduler/state machine with Vitest coverage (9 passing tests).
- Raw-SQL service layer with:
  - per-junction async mutex + `FOR UPDATE` transactions
  - telemetry dedupe (`event_id` PK + `ON CONFLICT DO NOTHING`)
  - monotonic `last_sequence_no`
  - safe queue decrement clamping
  - non-blocking timers for transition/manual expiry/ACK timeout
  - audit logging for commands/transitions/acks/recovery
- Boot recovery to safe `ALL_RED` + `DEGRADED` and timer resync.
- Zod-validated API endpoints:
  - `GET /api/health`
  - `GET /api/junctions`
  - `GET /api/junctions/:id`
  - `POST /api/junctions`
  - `POST /api/telemetry/events`
  - `POST /api/junctions/:id/commands`
  - `POST /api/controller/ack`
  - `GET /api/junctions/:id/history`

**Frontend**
- Manual Next.js App Router + TypeScript + Tailwind setup (no `create-next-app` scaffold dependency at runtime).
- Operator Console with:
  - live intersection visualization (desired vs actual signals, queues, mode/controller badges, transition countdown)
  - telemetry submission (`VEHICLE_DETECTED` / `VEHICLE_CLEARED`) with unique `event_id` and monotonic per-junction `sequence_no`
  - manual controls (`MANUAL_GREEN_REQUEST` NS/EW, `RETURN_TO_AUTOMATIC`)
  - controller simulation (`ACK`/`NACK`/`OFFLINE`/Delayed ACK)
  - concurrent 5-request stress test with per-request result display
  - filterable audit/event history
  - junction switcher + create-junction form
  - loading/disabled states and backend-offline/rejection error banner
  - 1s polling (no page reload)

**Verification completed in this workspace**
- Backend: `npm test` (Vitest) passed.
- Frontend: `npx --no-install tsc --noEmit -p tsconfig.json` passed.

### Not yet verified (recommended manual smoke test)
- Live PostgreSQL-backed end-to-end runtime flow (start backend + frontend together), including timer progression and crash-recovery behavior during a real restart.

### Future improvements
- Replace 1s polling with **SSE/WebSockets** for push-based live updates.
- Add a **real controller adapter** (e.g. MQTT/Modbus bridge) instead of simulated ACK endpoint.
- Add **multi-junction corridor coordination** (green wave / offset scheduling / shared constraints).
- Add **integration tests** (API + PostgreSQL) and fault-injection tests (mid-transition kill/restart, duplicate/out-of-order telemetry bursts).
- Add auth/RBAC/audit actor identity for operator actions.
- Add metrics/observability (Prometheus/OpenTelemetry) and structured logs.
- Support horizontal scaling with distributed lock/leader election for timer ownership.

---

## 7) Section 6 — AI/Tool Usage

### How OpenCode (in VS Code) was used

OpenCode was used as the coding agent inside VS Code to accelerate implementation while keeping the architecture aligned with the assignment constraints:

- **Backend scaffolding and refactor**: generated the raw `pg`/Express ESM structure, schema/init scripts, zod-validated routes, and service-layer transaction/timer flow.
- **Domain modeling**: implemented a framework-agnostic scheduler and state machine (pure functions) so safety rules could be tested without Express/DB.
- **Concurrency/recovery design**: implemented per-junction mutex + `SELECT ... FOR UPDATE` transaction pattern, event dedupe (`event_id`), monotonic sequence handling, and boot recovery/timer resync.
- **Frontend build-out**: created the Next.js App Router + TS + Tailwind setup manually and built the Operator Console components wired to the real backend contract.
- **Debugging/fixes**: used OpenCode to inspect API contracts, patch a frontend `page.tsx` corruption during editing, and re-run typecheck until clean.
- **Documentation**: produced this README from the actual implementation (scripts, env vars, endpoints, constants, and recovery behavior).

### Manual verification performed

- Ran backend unit tests: `cd back_end && npm test` (Vitest domain tests passed).
- Ran frontend typecheck: `cd front_end && npx --no-install tsc --noEmit -p tsconfig.json` (passed).
- Reviewed source files for contract/behavior alignment (`api.js`, `junctionService.js`, domain modules, DB schema/recovery/init, frontend API client/page/components).

### Suggested operator smoke test (manual)

1. Start PostgreSQL and backend, then frontend.
2. Confirm `/api/health` and junction list load in UI.
3. Send `VEHICLE_DETECTED` and `VEHICLE_CLEARED` events; verify queue increments/clamps.
4. Replay the same telemetry `event_id` via `curl` to confirm dedupe.
5. Trigger manual NS/EW and observe 5s yellow + 2s all-red clearance countdown.
6. Run the “Concurrent Stress Test” and confirm per-request outcomes.
7. Simulate ACK/NACK/OFFLINE/delayed ACK and observe `desired` vs `actual` / degraded behavior.
8. Restart backend mid-transition to confirm crash recovery forces safe `ALL_RED` + `DEGRADED` and logs `CRASH_RECOVERY`.
