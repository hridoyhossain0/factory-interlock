'use client';

import type { AuditLogEntry, Direction, Mode } from '@/lib/types';

const DIRECTIONS: Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
const MODES: Mode[] = ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED'];

function fmtTime(iso: string) {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

function summarizeDetails(details: unknown): string {
  if (details == null) return '';
  if (typeof details === 'string') return details;
  try {
    const s = JSON.stringify(details);
    return s.length > 140 ? s.slice(0, 137) + '...' : s;
  } catch {
    return String(details);
  }
}

export default function HistoryPanel({
  entries,
  loading,
  eventType,
  direction,
  mode,
  eventTypeOptions,
  onEventTypeChange,
  onDirectionChange,
  onModeChange,
  onRefresh,
}: {
  entries: AuditLogEntry[];
  loading: boolean;
  eventType: string;
  direction: string;
  mode: string;
  eventTypeOptions: string[];
  onEventTypeChange: (v: string) => void;
  onDirectionChange: (v: string) => void;
  onModeChange: (v: string) => void;
  onRefresh: () => void;
}) {
  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Filterable Audit & Event History</h2>
          <p className="text-sm text-slate-500">Live audit log for the selected junction (auto-refreshes).</p>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
        >
          Refresh
        </button>
      </div>

      <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
        <label className="text-xs text-slate-600">
          Event type
          <select
            value={eventType}
            onChange={(e) => onEventTypeChange(e.target.value)}
            className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-2 text-sm text-slate-900"
          >
            <option value="">All event types</option>
            {eventTypeOptions.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </label>
        <label className="text-xs text-slate-600">
          Direction
          <select
            value={direction}
            onChange={(e) => onDirectionChange(e.target.value)}
            className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-2 text-sm text-slate-900"
          >
            <option value="">All directions</option>
            {DIRECTIONS.map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
        </label>
        <label className="text-xs text-slate-600">
          Mode
          <select
            value={mode}
            onChange={(e) => onModeChange(e.target.value)}
            className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-2 text-sm text-slate-900"
          >
            <option value="">All modes</option>
            {MODES.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        </label>
      </div>

      <div className="mt-3 overflow-auto rounded-xl border border-slate-200">
        <table className="min-w-full divide-y divide-slate-200 text-sm">
          <thead className="bg-slate-50">
            <tr>
              <th className="px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-slate-600">Time</th>
              <th className="px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-slate-600">Event</th>
              <th className="px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-slate-600">Mode</th>
              <th className="px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-slate-600">Direction</th>
              <th className="px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-slate-600">Details</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 bg-white">
            {loading && entries.length === 0 ? (
              <tr><td className="px-3 py-6 text-center text-slate-500" colSpan={5}>Loading history...</td></tr>
            ) : entries.length === 0 ? (
              <tr><td className="px-3 py-6 text-center text-slate-500" colSpan={5}>No audit entries match the current filters.</td></tr>
            ) : (
              entries.map((e) => (
                <tr key={e.id} className="align-top">
                  <td className="whitespace-nowrap px-3 py-2 text-xs text-slate-600">{fmtTime(e.created_at)}</td>
                  <td className="px-3 py-2">
                    <span className="inline-flex rounded-md bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-800">{e.event_type}</span>
                  </td>
                  <td className="px-3 py-2 text-xs text-slate-700">{e.mode || '-'}</td>
                  <td className="px-3 py-2 text-xs text-slate-700">{e.direction || '-'}</td>
                  <td className="px-3 py-2 font-mono text-[11px] text-slate-600">{summarizeDetails(e.details)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      <div className="mt-2 text-[11px] text-slate-500">Showing {entries.length} entries (latest first).</div>
    </div>
  );
}
