import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pool from './pool.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DIRECTIONS = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
const VEHICLE_TYPES = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'];

export async function initDatabase() {
  const schemaPath = path.join(__dirname, 'schema.sql');
  const schemaSql = await fs.readFile(schemaPath, 'utf8');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(schemaSql);

    await client.query(
      `
      INSERT INTO junctions (
        id,
        name,
        mode,
        desired_signals,
        actual_signals,
        active_phase,
        transition_state,
        controller_status,
        last_sequence_no,
        updated_at
      )
      VALUES (
        $1,
        $2,
        'AUTOMATIC',
        $3::jsonb,
        $4::jsonb,
        'NS',
        'IDLE',
        'ONLINE',
        0,
        NOW()
      )
      ON CONFLICT (id) DO NOTHING
      `,
      [
        'junction_a',
        'Junction A',
        JSON.stringify({ NS: 'GREEN', EW: 'RED' }),
        JSON.stringify({ NS: 'GREEN', EW: 'RED' }),
      ]
    );

    for (const direction of DIRECTIONS) {
      for (const vehicleType of VEHICLE_TYPES) {
        await client.query(
          `
          INSERT INTO lane_queues (
            junction_id,
            direction,
            vehicle_type,
            queue_count,
            oldest_arrival_at,
            updated_at
          )
          VALUES ($1, $2, $3, 0, NULL, NOW())
          ON CONFLICT (junction_id, direction, vehicle_type) DO NOTHING
          `,
          ['junction_a', direction, vehicleType]
        );
      }
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export default initDatabase;
