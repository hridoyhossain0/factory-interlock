import path from 'node:path';
import dotenv from 'dotenv';
import pg from 'pg';

dotenv.config({ path: path.resolve(import.meta.dirname, '../../.env') });

const { Pool } = pg;
const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error(
    'DATABASE_URL is missing or empty. Set it in back_end/.env (e.g. postgresql://postgres:postgres@localhost:5432/factory_interlock).'
  );
}

export const pool = new Pool({ connectionString });

export default pool;
