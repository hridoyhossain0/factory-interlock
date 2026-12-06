import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'node:path';
import apiRouter from './routes/api.js';
import { initDatabase } from './db/init.js';
import { recoverJunctionsOnBoot } from './db/recovery.js';
import { resumeTimersOnBoot } from './services/junctionService.js';

dotenv.config({ path: path.resolve(import.meta.dirname, '../.env') });

const app = express();
const port = Number(process.env.PORT) || 4000;

app.use(cors());
app.use(express.json({ limit: '1mb' }));

app.use('/api', apiRouter);

app.get('/', (_req, res) => {
  res.json({ ok: true, message: 'Factory Interlock backend is running' });
});

async function start() {
  await initDatabase();
  const recovery = await recoverJunctionsOnBoot();
  if (recovery.recoveredCount > 0) {
    console.warn(`[boot] Crash recovery applied to ${recovery.recoveredCount} junction(s).`);
  }
  await resumeTimersOnBoot();

  app.listen(port, () => {
    console.log(`[server] Listening on http://localhost:${port}`);
  });
}

start().catch((err) => {
  console.error('[server] Failed to start:', err);
  process.exit(1);
});
