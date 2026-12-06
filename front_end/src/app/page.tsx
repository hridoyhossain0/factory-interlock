'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import IntersectionView from '@/components/IntersectionView';
import ControlPanel from '@/components/ControlPanel';
import HistoryPanel from '@/components/HistoryPanel';
import {
  API_BASE,
  createJunction,
  getHistory,
  getJunction,
  listJunctions,
  makeEventId,
  postTelemetryEvent,
  sendControllerAck,
  sendManualCommand,
} from '@/lib/api';
import type { AuditLogEntry, Direction, JunctionDetail, Phase, VehicleType } from '@/lib/types';

type StressResult = { name: string; ok: boolean; detail: string };

const DEFAULT_HISTORY_EVENT_TYPES = [
  'VEHICLE_DETECTED',
  'VEHICLE_CLEARED',
  'COMMAND_APPLIED',
  'CONTROLLER_COMMAND_ISSUED',
  'CONTROLLER_ACK',
  'CONTROLLER_ACK_TIMEOUT',
  'CONTROLLER_ACK_IGNORED',
  'TRANSITION_TICK',
  'AUTO_SCHEDULE_TRANSITION',
  'EMERGENCY_PREEMPTION',
  'MANUAL_EXPIRED',
  'CRASH_RECOVERY',
  'JUNCTION_CREATED',
];

function errMsg(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}

export default function Page() {
  const [junctions, setJunctions] = useState<JunctionDetail[]>([]);
  const [selectedId, setSelectedId] = useState<string>('junction_a');
  const [selected, setSelected] = useState<JunctionDetail | null>(null);
  const [history, setHistory] = useState<AuditLogEntry[]>([]);
  const [eventType, setEventType] = useState('');
  const [directionFilter, setDirectionFilter] = useState('');
  const [modeFilter, setModeFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [stressResults, setStressResults] = useState<StressResult[] | null>(null);
  const [nowMs, setNowMs] = useState(Date.now());

  // create form
  const [newId, setNewId] = useState('junction_b');
  const [newName, setNewName] = useState('Junction B');
  const [newMode, setNewMode] = useState<'AUTOMATIC' | 'MANUAL'>('AUTOMATIC');
  const [newPhase, setNewPhase] = useState<Phase>('NS');

  const seqRef = useRef<Record<string, number>>({});
  const pollRef = useRef(false);
  const selectedIdRef = useRef(selectedId);
  const filtersRef = useRef({ eventType, directionFilter, modeFilter });

  useEffect(() => { selectedIdRef.current = selectedId; }, [selectedId]);
  useEffect(() => { filtersRef.current = { eventType, directionFilter, modeFilter }; }, [eventType, directionFilter, modeFilter]);

  // local ticking clock for countdown rendering
  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 250);
    return () => clearInterval(t);
  }, []);

  const nextSeq = useCallback((junctionId: string, serverLast?: number) => {
    const current = seqRef.current[junctionId] ?? 0;
    const base = Math.max(current, Number(serverLast || 0));
    const next = base + 1;
    seqRef.current[junctionId] = next;
    return next;
  }, []);

  const syncSeqFromJunction = useCallback((j: JunctionDetail | null) => {
    if (!j) return;
    const id = j.junction.id;
    const serverLast = Number(j.junction.last_sequence_no || 0);
    const current = seqRef.current[id] ?? 0;
    if (serverLast > current) seqRef.current[id] = serverLast;
  }, []);

  const refreshAll = useCallback(async (opts?: { silent?: boolean }) => {
    if (pollRef.current) return;
    pollRef.current = true;
    const silent = !!opts?.silent;
    if (!silent) setLoading((v) => v && true);
    try {
      const [listRes, detailRes] = await Promise.all([
        listJunctions(),
        getJunction(selectedIdRef.current),
      ]);
      setJunctions(listRes.junctions);
      setSelected(detailRes);
      syncSeqFromJunction(detailRes);
      setError(null);

      // keep selectedId valid
      if (listRes.junctions.length > 0 && !listRes.junctions.some((j) => j.junction.id === selectedIdRef.current)) {
        const fallback = listRes.junctions[0].junction.id;
        setSelectedId(fallback);
        selectedIdRef.current = fallback;
      }

      const f = filtersRef.current;
      const h = await getHistory(selectedIdRef.current, {
        event_type: f.eventType || undefined,
        direction: (f.directionFilter as Direction) || undefined,
        mode: f.modeFilter || undefined,
      });
      setHistory(h.history);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setLoading(false);
      pollRef.current = false;
    }
  }, [syncSeqFromJunction]);

  const refreshHistoryOnly = useCallback(async () => {
    const id = selectedIdRef.current;
    if (!id) return;
    setHistoryLoading(true);
    try {
      const f = filtersRef.current;
      const h = await getHistory(id, {
        event_type: f.eventType || undefined,
        direction: (f.directionFilter as Direction) || undefined,
        mode: f.modeFilter || undefined,
      });
      setHistory(h.history);
      setError(null);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  // initial + polling every 1s (no reload)
  useEffect(() => {
    void refreshAll();
    const t = setInterval(() => { void refreshAll({ silent: true }); }, 1000);
    return () => clearInterval(t);
  }, [refreshAll]);

  // when junction/filter changes, refresh history promptly
  useEffect(() => {
    void refreshHistoryOnly();
  }, [selectedId, eventType, directionFilter, modeFilter, refreshHistoryOnly]);

  const withBusy = useCallback(async (key: string, fn: () => Promise<void>) => {
    setBusyKey(key);
    setNotice(null);
    try {
      await fn();
      setError(null);
      await refreshAll({ silent: true });
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusyKey(null);
    }
  }, [refreshAll]);

  const onSendTelemetry = useCallback(async ({ direction, vehicleType, eventType: evtType }: { direction: Direction; vehicleType: VehicleType; eventType: 'VEHICLE_DETECTED' | 'VEHICLE_CLEARED' }) => {
    const j = selected;
    if (!j) return;
    await withBusy(`tel-${evtType}-${direction}-${vehicleType}`, async () => {
      const seq = nextSeq(j.junction.id, j.junction.last_sequence_no);
      await postTelemetryEvent({
        event_id: makeEventId('ui'),
        junction_id: j.junction.id,
        sequence_no: seq,
        event_type: evtType,
        direction,
        vehicle_type: vehicleType,
        timestamp: new Date().toISOString(),
      });
      setNotice(`${evtType} sent for ${vehicleType} ${direction} (seq ${seq}).`);
    });
  }, [selected, withBusy, nextSeq]);

  const onManual = useCallback(async (phase: Phase | 'AUTO') => {
    const j = selected;
    if (!j) return;
    const key = phase === 'AUTO' ? 'manual-auto' : `manual-${phase.toLowerCase()}`;
    await withBusy(key, async () => {
      if (phase === 'AUTO') {
        await sendManualCommand(j.junction.id, { type: 'RETURN_TO_AUTOMATIC' });
        setNotice('RETURN_TO_AUTOMATIC command sent.');
      } else {
        const res = await sendManualCommand(j.junction.id, { type: 'MANUAL_GREEN_REQUEST', phase });
        setNotice(`MANUAL_GREEN_REQUEST (${phase}) sent.${res.commandId ? ` Pending command: ${res.commandId}` : ''}`);
      }
    });
  }, [selected, withBusy]);

  const onControllerAck = useCallback(async (outcome: 'ACK' | 'NACK' | 'OFFLINE' | 'DELAYED_ACK') => {
    const j = selected;
    if (!j) return;
    await withBusy(outcome === 'DELAYED_ACK' ? 'ack-delayed' : outcome.toLowerCase(), async () => {
      const commandId = j.junction.pending_command_id;
      if (!commandId) throw new Error('No pending command to acknowledge for this junction.');
      const isDelayed = outcome === 'DELAYED_ACK';
      await sendControllerAck({
        junctionId: j.junction.id,
        commandId,
        outcome: isDelayed ? 'ACK' : outcome,
        actualSignals: (outcome === 'ACK' || isDelayed) ? j.junction.desired_signals : undefined,
        delayMs: isDelayed ? 2000 : 0,
      });
      setNotice(`${isDelayed ? 'Delayed ACK (2s)' : outcome} sent for ${commandId}.`);
    });
  }, [selected, withBusy]);

  const onStressTest = useCallback(async () => {
    const j = selected;
    if (!j) return;
    await withBusy('stress', async () => {
      const base = Math.max(seqRef.current[j.junction.id] ?? 0, Number(j.junction.last_sequence_no || 0));
      const seq1 = base + 1;
      const seq2 = base + 2;
      const seq3 = base + 3;
      const seq4 = base + 4;
      seqRef.current[j.junction.id] = base + 4;

      const tasks: Array<Promise<StressResult>> = [
        postTelemetryEvent({
          event_id: makeEventId('stress-truck'),
          junction_id: j.junction.id,
          sequence_no: seq1,
          event_type: 'VEHICLE_DETECTED',
          direction: 'NORTH',
          vehicle_type: 'TRUCK',
          timestamp: new Date().toISOString(),
        }).then(() => ({ name: 'Truck arrival (NORTH)', ok: true, detail: `seq ${seq1}` }))
          .catch((e) => ({ name: 'Truck arrival (NORTH)', ok: false, detail: errMsg(e) })),

        postTelemetryEvent({
          event_id: makeEventId('stress-emergency'),
          junction_id: j.junction.id,
          sequence_no: seq2,
          event_type: 'VEHICLE_DETECTED',
          direction: 'EAST',
          vehicle_type: 'EMERGENCY',
          timestamp: new Date().toISOString(),
        }).then(() => ({ name: 'Emergency vehicle (EAST)', ok: true, detail: `seq ${seq2}` }))
          .catch((e) => ({ name: 'Emergency vehicle (EAST)', ok: false, detail: errMsg(e) })),

        sendManualCommand(j.junction.id, { type: 'MANUAL_GREEN_REQUEST', phase: 'NS' })
          .then((r) => ({ name: 'Manual override (NS)', ok: true, detail: r.commandId ? `command ${r.commandId}` : 'accepted' }))
          .catch((e) => ({ name: 'Manual override (NS)', ok: false, detail: errMsg(e) })),

        postTelemetryEvent({
          event_id: makeEventId('stress-forklift'),
          junction_id: j.junction.id,
          sequence_no: seq3,
          event_type: 'VEHICLE_DETECTED',
          direction: 'SOUTH',
          vehicle_type: 'FORKLIFT',
          timestamp: new Date().toISOString(),
        }).then(() => ({ name: 'Forklift arrival (SOUTH)', ok: true, detail: `seq ${seq3}` }))
          .catch((e) => ({ name: 'Forklift arrival (SOUTH)', ok: false, detail: errMsg(e) })),

        postTelemetryEvent({
          event_id: makeEventId('stress-cleared'),
          junction_id: j.junction.id,
          sequence_no: seq4,
          event_type: 'VEHICLE_CLEARED',
          direction: 'NORTH',
          vehicle_type: 'TRUCK',
          timestamp: new Date().toISOString(),
        }).then(() => ({ name: 'Vehicle cleared (NORTH TRUCK)', ok: true, detail: `seq ${seq4}` }))
          .catch((e) => ({ name: 'Vehicle cleared (NORTH TRUCK)', ok: false, detail: errMsg(e) })),
      ];

      const results = await Promise.all(tasks);
      setStressResults(results);
      const okCount = results.filter((r) => r.ok).length;
      setNotice(`Stress test finished: ${okCount}/5 requests succeeded (fired in parallel).`);
    });
  }, [selected, withBusy]);

  const onCreateJunction = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    await withBusy('create-junction', async () => {
      const payload = { id: newId.trim(), name: newName.trim(), mode: newMode, activePhase: newPhase };
      if (!payload.id || !payload.name) throw new Error('Junction id and name are required.');
      const created = await createJunction(payload);
      setNotice(`Junction created: ${created.junction.name} (${created.junction.id}).`);
      setSelectedId(created.junction.id);
      selectedIdRef.current = created.junction.id;
    });
  }, [newId, newName, newMode, newPhase, withBusy]);

  const eventTypeOptions = useMemo(() => {
    const fromHistory = Array.from(new Set(history.map((h) => h.event_type).filter(Boolean)));
    return Array.from(new Set([...DEFAULT_HISTORY_EVENT_TYPES, ...fromHistory])).sort();
  }, [history]);

  const selectedSummary = selected?.junction;

  return (
    <main className="min-h-screen bg-[#f4f6f3]">
      <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6">
        <header className="mb-5 flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm lg:flex-row lg:items-end lg:justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.18em] text-emerald-700">Factory Interlock</p>
            <h1 className="mt-1 text-2xl font-bold tracking-tight text-slate-900">Operator Console</h1>
            <p className="mt-1 text-sm text-slate-600">
              Real-time junction monitoring and safe control. Backend: <span className="font-mono text-xs">{API_BASE}</span>
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="rounded-full bg-slate-100 px-3 py-1 text-slate-700">Auto-refresh: 1s</span>
            <span className={`rounded-full px-3 py-1 ${error ? 'bg-red-100 text-red-800' : 'bg-emerald-100 text-emerald-800'}`}>
              {error ? 'Backend issue detected' : 'Connected'}
            </span>
          </div>
        </header>

        {error && (
          <div className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            <div className="font-semibold">Backend / request error</div>
            <div className="mt-1  wrap-break-word">{error}</div>
            <div className="mt-1 text-xs text-red-700">The console will keep retrying automatically. Make sure the backend is running on {API_BASE}.</div>
          </div>
        )}
        {notice && !error && (
          <div className="mb-4 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
            {notice}
          </div>
        )}

        <div className="mb-4 grid gap-4 lg:grid-cols-[1.2fr_0.8fr]">
          <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
            <h2 className="text-lg font-semibold text-slate-900">Junction Management</h2>
            <p className="text-sm text-slate-500">Switch the active junction or create a new one.</p>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <label className="text-xs text-slate-600">
                Active junction
                <select
                  value={selectedId}
                  onChange={(e) => setSelectedId(e.target.value)}
                  className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                >
                  {junctions.length === 0 && <option value={selectedId}>{selectedId}</option>}
                  {junctions.map((j) => (
                    <option key={j.junction.id} value={j.junction.id}>
                      {j.junction.name} ({j.junction.id})
                    </option>
                  ))}
                </select>
              </label>
              <div className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
                <div><span className="text-slate-500">Selected:</span> <span className="font-medium text-slate-800">{selectedSummary?.name || selectedId}</span></div>
                <div className="mt-1"><span className="text-slate-500">Mode:</span> {selectedSummary?.mode || '-'} · <span className="text-slate-500">Controller:</span> {selectedSummary?.controller_status || '-'}</div>
              </div>
            </div>

            <form onSubmit={onCreateJunction} className="mt-4 border-t border-slate-100 pt-4">
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
                <label className="text-xs text-slate-600">
                  Junction ID
                  <input value={newId} onChange={(e) => setNewId(e.target.value)} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm" placeholder="junction_b" required />
                </label>
                <label className="text-xs text-slate-600">
                  Name
                  <input value={newName} onChange={(e) => setNewName(e.target.value)} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm" placeholder="Junction B" required />
                </label>
                <label className="text-xs text-slate-600">
                  Mode
                  <select value={newMode} onChange={(e) => setNewMode(e.target.value as 'AUTOMATIC' | 'MANUAL')} className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm">
                    <option value="AUTOMATIC">AUTOMATIC</option>
                    <option value="MANUAL">MANUAL</option>
                  </select>
                </label>
                <label className="text-xs text-slate-600">
                  Active phase
                  <select value={newPhase} onChange={(e) => setNewPhase(e.target.value as Phase)} className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm">
                    <option value="NS">NS</option>
                    <option value="EW">EW</option>
                  </select>
                </label>
                <div className="flex items-end">
                  <button type="submit" disabled={!!busyKey} className="w-full rounded-lg bg-slate-900 px-3 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50">
                    {busyKey === 'create-junction' ? 'Creating...' : 'Create Junction'}
                  </button>
                </div>
              </div>
            </form>
          </div>

          <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
            <h2 className="text-lg font-semibold text-slate-900">Stress Test Result</h2>
            <p className="text-sm text-slate-500">Shows the outcome of the 5 parallel requests.</p>
            {!stressResults ? (
              <div className="mt-3 rounded-lg bg-slate-50 p-3 text-sm text-slate-600">No stress test run yet. Use the button in the control panel.</div>
            ) : (
              <ul className="mt-3 space-y-2">
                {stressResults.map((r, i) => (
                  <li key={`${r.name}-${i}`} className={`rounded-lg border px-3 py-2 text-sm ${r.ok ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-red-200 bg-red-50 text-red-900'}`}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">{r.name}</span>
                      <span className={`text-xs font-semibold ${r.ok ? 'text-emerald-700' : 'text-red-700'}`}>{r.ok ? 'OK' : 'FAILED'}</span>
                    </div>
                    <div className="mt-0.5  wrap-break-word text-xs opacity-90">{r.detail}</div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        <div className="grid gap-4 xl:grid-cols-[1.1fr_0.9fr]">
          {selected ? (
            <IntersectionView data={selected} nowMs={nowMs} />
          ) : (
            <div className="rounded-2xl border border-slate-200 bg-white p-6 text-sm text-slate-600 shadow-sm">
              {loading ? 'Loading junction...' : 'No junction data available. Create one or check backend connection.'}
            </div>
          )}

          <ControlPanel
            junction={selected}
            busyKey={busyKey}
            onSendTelemetry={onSendTelemetry}
            onManual={onManual}
            onControllerAck={onControllerAck}
            onStressTest={onStressTest}
          />
        </div>

        <div className="mt-4">
          <HistoryPanel
            entries={history}
            loading={historyLoading && history.length === 0}
            eventType={eventType}
            direction={directionFilter}
            mode={modeFilter}
            eventTypeOptions={eventTypeOptions}
            onEventTypeChange={setEventType}
            onDirectionChange={setDirectionFilter}
            onModeChange={setModeFilter}
            onRefresh={() => void refreshHistoryOnly()}
          />
        </div>

        <footer className="mt-4 pb-2 text-[11px] text-slate-500">
          Telemetry events use <code>VEHICLE_DETECTED</code> / <code>VEHICLE_CLEARED</code> with unique <code>event_id</code> and monotonic <code>sequence_no</code> (matching backend validation).
        </footer>
      </div>
    </main>
  );
}
