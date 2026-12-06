'use client';

import { useMemo, useState } from 'react';
import type { Direction, JunctionDetail, Phase, VehicleType } from '@/lib/types';

const DIRECTIONS: Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
const VEHICLE_TYPES: VehicleType[] = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'];

export default function ControlPanel({
  junction,
  busyKey,
  onSendTelemetry,
  onManual,
  onControllerAck,
  onStressTest,
}: {
  junction: JunctionDetail | null;
  busyKey: string | null;
  onSendTelemetry: (args: { direction: Direction; vehicleType: VehicleType; eventType: 'VEHICLE_DETECTED' | 'VEHICLE_CLEARED' }) => Promise<void>;
  onManual: (phase: Phase | 'AUTO') => Promise<void>;
  onControllerAck: (outcome: 'ACK' | 'NACK' | 'OFFLINE' | 'DELAYED_ACK') => Promise<void>;
  onStressTest: () => Promise<void>;
}) {
  const [direction, setDirection] = useState<Direction>('NORTH');
  const [vehicleType, setVehicleType] = useState<VehicleType>('TRUCK');

  const pending = junction?.junction.pending_command_id ?? null;
  const disabled = !junction || !!busyKey;

  const status = useMemo(() => {
    if (!junction) return 'No junction selected';
    if (busyKey) return `Working: ${busyKey}`;
    return 'Ready';
  }, [junction, busyKey]);

  const btn = (label: string, onClick: () => void, key: string, tone = 'slate') => {
    const tones: Record<string, string> = {
      slate: 'bg-slate-800 hover:bg-slate-700 text-white',
      green: 'bg-emerald-600 hover:bg-emerald-500 text-white',
      red: 'bg-red-600 hover:bg-red-500 text-white',
      amber: 'bg-amber-500 hover:bg-amber-400 text-slate-900',
      blue: 'bg-blue-600 hover:bg-blue-500 text-white',
      violet: 'bg-violet-600 hover:bg-violet-500 text-white',
    };
    const isBusy = busyKey === key;
    return (
      <button
        type="button"
        disabled={disabled || (key === 'ack-pending' && !pending)}
        onClick={onClick}
        className={`rounded-lg px-3 py-2 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${tones[tone] || tones.slate}`}
      >
        {isBusy ? 'Working…' : label}
      </button>
    );
  };

  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Operator Control & Simulation</h2>
          <p className="text-sm text-slate-500">Send telemetry, manual commands, and controller responses.</p>
        </div>
        <div className="rounded-md bg-slate-50 px-2 py-1 text-xs text-slate-600">{status}</div>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-200 p-3">
          <h3 className="text-sm font-semibold text-slate-800">Telemetry Simulation</h3>
          <div className="mt-3 grid grid-cols-2 gap-2">
            <label className="text-xs text-slate-600">
              Direction
              <select
                className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-2 text-sm text-slate-900"
                value={direction}
                onChange={(e) => setDirection(e.target.value as Direction)}
                disabled={!junction}
              >
                {DIRECTIONS.map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
            </label>
            <label className="text-xs text-slate-600">
              Vehicle type
              <select
                className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-2 text-sm text-slate-900"
                value={vehicleType}
                onChange={(e) => setVehicleType(e.target.value as VehicleType)}
                disabled={!junction}
              >
                {VEHICLE_TYPES.map((v) => <option key={v} value={v}>{v}</option>)}
              </select>
            </label>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            {btn('Trigger Vehicle Arrival (DETECTED)', () => void onSendTelemetry({ direction, vehicleType, eventType: 'VEHICLE_DETECTED' }), `tel-det-${direction}-${vehicleType}`, 'green')}
            {btn('Trigger VEHICLE_CLEARED', () => void onSendTelemetry({ direction, vehicleType, eventType: 'VEHICLE_CLEARED' }), `tel-clr-${direction}-${vehicleType}`, 'amber')}
          </div>
          <p className="mt-2 text-[11px] text-slate-500">Each event is sent with a unique <code>event_id</code> and a monotonic <code>sequence_no</code> for the selected junction.</p>
        </div>

        <div className="rounded-xl border border-slate-200 p-3">
          <h3 className="text-sm font-semibold text-slate-800">Manual Override</h3>
          <p className="mt-1 text-xs text-slate-500">Request a safe phase change (controller will be asked to ACK). Manual requests expire automatically after 60s.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {btn('MANUAL_GREEN_REQUEST NS', () => void onManual('NS'), 'manual-ns', 'blue')}
            {btn('MANUAL_GREEN_REQUEST EW', () => void onManual('EW'), 'manual-ew', 'blue')}
            {btn('RETURN_TO_AUTOMATIC', () => void onManual('AUTO'), 'manual-auto', 'slate')}
          </div>
          <div className="mt-4 border-t border-slate-100 pt-3">
            <h3 className="text-sm font-semibold text-slate-800">Controller Simulator</h3>
            <p className="mt-1 text-xs text-slate-500">Respond to the junction's pending command. Use "Delayed ACK" to simulate latency (2s).</p>
            <div className="mt-2 text-xs text-slate-600">
              Pending command: <span className="font-mono">{pending || '(none)'}</span>
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              {btn('ACK', () => void onControllerAck('ACK'), 'ack', 'green')}
              {btn('Delayed ACK', () => void onControllerAck('DELAYED_ACK'), 'ack-delayed', 'violet')}
              {btn('NACK', () => void onControllerAck('NACK'), 'nack', 'amber')}
              {btn('OFFLINE', () => void onControllerAck('OFFLINE'), 'offline', 'red')}
            </div>
          </div>
        </div>
      </div>

      <div className="mt-4 rounded-xl border border-dashed border-slate-300 bg-slate-50 p-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-800">Concurrent Stress Test</h3>
            <p className="text-xs text-slate-600">Fires 5 parallel requests with unique event IDs: Truck arrival, Emergency vehicle, Manual override, Forklift arrival, Vehicle cleared.</p>
          </div>
          <button
            type="button"
            disabled={disabled}
            onClick={() => void onStressTest()}
            className="rounded-lg bg-rose-600 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busyKey === 'stress' ? 'Running…' : 'Run Concurrent Stress Test (5 parallel)'}
          </button>
        </div>
      </div>
    </div>
  );
}
