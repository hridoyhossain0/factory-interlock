'use client';

import type { JunctionDetail, Direction, VehicleType } from '@/lib/types';

const DIRECTIONS: Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
const VEHICLE_TYPES: VehicleType[] = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'];

function signalColor(signal: string) {
  if (signal === 'GREEN') return 'bg-green-500 shadow-green-300/60';
  if (signal === 'YELLOW') return 'bg-yellow-400 shadow-yellow-200/70';
  return 'bg-red-500 shadow-red-300/60';
}

function modeBadge(mode: string) {
  const map: Record<string, string> = {
    AUTOMATIC: 'bg-emerald-100 text-emerald-800 border-emerald-300',
    MANUAL: 'bg-blue-100 text-blue-800 border-blue-300',
    EMERGENCY: 'bg-red-100 text-red-800 border-red-300',
    DEGRADED: 'bg-amber-100 text-amber-900 border-amber-300',
  };
  return map[mode] || 'bg-slate-100 text-slate-800 border-slate-300';
}

function controllerBadge(status: string) {
  const s = status?.toUpperCase();
  if (s === 'ONLINE') return 'bg-emerald-100 text-emerald-800 border-emerald-300';
  if (s === 'OFFLINE' || s === 'TIMEOUT' || s === 'NACK') return 'bg-red-100 text-red-800 border-red-300';
  return 'bg-amber-100 text-amber-900 border-amber-300';
}

function phaseForDirection(dir: Direction) {
  return dir === 'NORTH' || dir === 'SOUTH' ? 'NS' : 'EW';
}

function fmtCountdown(ms: number | null) {
  if (ms == null) return null;
  const s = Math.max(0, ms / 1000);
  return s.toFixed(1);
}

function vehicleLabel(v: VehicleType) {
  return v === 'EMPLOYEE_VEHICLE' ? 'EMP' : v === 'FORKLIFT' ? 'FORK' : v === 'EMERGENCY' ? 'EMERG' : 'TRUCK';
}

export default function IntersectionView({
  data,
  nowMs,
}: {
  data: JunctionDetail;
  nowMs: number;
}) {
  const { junction, laneQueues } = data;
  const desired = junction.desired_signals;
  const actual = junction.actual_signals;

  const queueMap = new Map<string, number>();
  for (const q of laneQueues) queueMap.set(`${q.direction}|${q.vehicle_type}`, q.queue_count);

  const transitionMs = junction.transition_expires_at ? new Date(junction.transition_expires_at).getTime() - nowMs : null;
  const manualMs = junction.manual_expires_at ? new Date(junction.manual_expires_at).getTime() - nowMs : null;
  const showTransitionCountdown = junction.transition_state === 'YELLOW' || junction.transition_state === 'ALL_RED';
  const transitionLabel =
    junction.transition_state === 'YELLOW' ? 'YELLOW clearance' : junction.transition_state === 'ALL_RED' ? 'ALL_RED clearance' : 'Transition';

  const renderApproach = (dir: Direction, positionClass: string) => {
    const phase = phaseForDirection(dir);
    const d = desired[phase];
    const a = actual[phase];
    const diverged = d !== a;
    const total = VEHICLE_TYPES.reduce((sum, vt) => sum + (queueMap.get(`${dir}|${vt}`) || 0), 0);
    return (
      <div className={`rounded-xl border border-slate-200 bg-white/90 p-3 shadow-sm ${positionClass}`}>
        <div className="flex items-center justify-between gap-2">
          <div className="font-semibold text-slate-800">{dir}</div>
          <div className="text-xs text-slate-500">Phase {phase} · Total {total}</div>
        </div>
        <div className="mt-2 flex items-center gap-4">
          <div className="flex items-center gap-2">
            <span className="text-[11px] uppercase tracking-wide text-slate-500 w-12">Desired</span>
            <span className={`inline-block h-4 w-4 rounded-full shadow ${signalColor(d)}`} title={`Desired ${d}`} />
            <span className="text-xs font-medium text-slate-700">{d}</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[11px] uppercase tracking-wide text-slate-500 w-10">Actual</span>
            <span className={`inline-block h-4 w-4 rounded-full shadow ${signalColor(a)}`} title={`Actual ${a}`} />
            <span className="text-xs font-medium text-slate-700">{a}</span>
          </div>
        </div>
        {diverged && <div className="mt-1 text-[11px] font-medium text-amber-700">Signal divergence detected</div>}
        <div className="mt-2 grid grid-cols-2 gap-1.5">
          {VEHICLE_TYPES.map((vt) => (
            <div key={vt} className="flex items-center justify-between rounded bg-slate-50 px-2 py-1 text-[11px]">
              <span className="text-slate-600">{vehicleLabel(vt)}</span>
              <span className={`font-semibold ${(queueMap.get(`${dir}|${vt}`) || 0) > 0 ? 'text-slate-900' : 'text-slate-400'}`}>
                {queueMap.get(`${dir}|${vt}`) || 0}
              </span>
            </div>
          ))}
        </div>
      </div>
    );
  };

  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Live Intersection & Telemetry</h2>
          <p className="text-sm text-slate-500">{junction.name} ({junction.id}) · Active phase <span className="font-medium text-slate-700">{junction.active_phase}</span></p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-semibold ${modeBadge(junction.mode)}`}>
            Mode: {junction.mode}
          </span>
          <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-semibold ${controllerBadge(junction.controller_status)}`}>
            Controller: {junction.controller_status}
          </span>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap gap-3 text-xs">
        <div className="rounded-lg bg-slate-50 px-3 py-2 text-slate-700">
          <span className="text-slate-500">Transition:</span>{' '}
          <span className="font-semibold">{junction.transition_state}</span>
          {junction.transition_target_phase ? <span className="text-slate-500"> → {junction.transition_target_phase}</span> : null}
        </div>
        {showTransitionCountdown && (
          <div className={`rounded-lg px-3 py-2 font-medium ${junction.transition_state === 'YELLOW' ? 'bg-yellow-50 text-yellow-800' : 'bg-red-50 text-red-800'}`}>
            {transitionLabel}: {fmtCountdown(transitionMs)}s
          </div>
        )}
        {junction.mode === 'MANUAL' && junction.manual_expires_at && (
          <div className="rounded-lg bg-blue-50 px-3 py-2 font-medium text-blue-800">
            Manual expires in: {fmtCountdown(manualMs)}s
          </div>
        )}
        {junction.pending_command_id && (
          <div className="rounded-lg bg-violet-50 px-3 py-2 text-violet-800">
            Pending cmd: <span className="font-mono text-[11px]">{junction.pending_command_id}</span>
          </div>
        )}
      </div>

      <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-3 md:grid-rows-3">
        <div className="md:col-start-2 md:row-start-1">{renderApproach('NORTH', 'h-full')}</div>
        <div className="md:col-start-1 md:row-start-2">{renderApproach('WEST', 'h-full')}</div>
        <div className="md:col-start-2 md:row-start-2 flex items-center justify-center">
          <div className="relative flex h-full min-h-[180px] w-full items-center justify-center rounded-2xl border border-slate-200 bg-slate-100">
            <div className="absolute h-full w-16 rounded bg-slate-300/70" />
            <div className="absolute h-16 w-full rounded bg-slate-300/70" />
            <div className="relative z-10 rounded-xl border border-slate-300 bg-white px-4 py-3 text-center shadow">
              <div className="text-[10px] uppercase tracking-wider text-slate-500">Intersection</div>
              <div className="mt-1 text-sm font-semibold text-slate-800">{junction.active_phase} phase</div>
              <div className="mt-1 text-[11px] text-slate-500">Seq #{junction.last_sequence_no}</div>
            </div>
          </div>
        </div>
        <div className="md:col-start-3 md:row-start-2">{renderApproach('EAST', 'h-full')}</div>
        <div className="md:col-start-2 md:row-start-3">{renderApproach('SOUTH', 'h-full')}</div>
      </div>
    </div>
  );
}
