import { DatabaseSync, backup } from 'node:sqlite';
import { resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { dailyBackup } from './daily-backup.mjs';

const destination = process.argv[2];
if (destination === '--daily') {
  try {
    // Mirror the PC launchers' database selection. Never log deployment
    // configuration, exception details, credentials, or any task contents.
    const configured = existsSync('.env') ? parseEnv(readFileSync('.env', 'utf8')).TASK_MAP_DB : undefined;
    const source = resolve(configured ?? process.env.TASK_MAP_DB ?? 'data/task-map.sqlite');
    console.log(JSON.stringify(await dailyBackup(process.cwd(), source)));
  } catch {
    console.error('Daily Task Map backup failed. Check the source, backup folder and available disk space.');
    process.exitCode = 1;
  }
} else {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const source = resolve(process.env.TASK_MAP_DB ?? 'data/task-map.sqlite');
  if (!destination || existsSync(destination) || resolve(destination) === source) throw new Error('Pass a NEW backup file path; existing files will not be overwritten.');
  const db = new DatabaseSync(source, { readOnly: true });
  try { await backup(db, destination); console.log(`Created consistent SQLite backup: ${resolve(destination)}`); }
  finally { db.close(); }
}
