import { createHash } from 'node:crypto';
import {
  createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const keep = 14;
const snapshot = 'task-map.sqlite';
const receipt = 'verified.json';
const format = 'project-task-map-daily-v1';

export function localDay(now) {
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-');
}

// The watcher never waits for a busy database. Restarting the watcher rechecks
// the on-disk receipt, while failed jobs are retried at most hourly.
export function dailySchedule(run) {
  let report, running, retryAfter = 0;
  return (now = new Date()) => {
    const day = localDay(now);
    if (!running && report?.day === day && (report.status === 'verified' || now.getTime() < retryAfter)) return { report };
    if (!running) {
      report = { day, status: 'checking' };
      running = Promise.resolve().then(run).then(() => {
        report.status = 'verified';
      }).catch(() => {
        retryAfter = now.getTime() + 3600000;
        report.status = 'failed';
        report.retryAt = new Date(retryAfter).toISOString();
      }).finally(() => { running = undefined; });
    }
    return { report, running };
  };
}

function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw new Error('Backup directory cannot be a link.');
  return path;
}

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function verified(dir, sourceId, day) {
  try {
    if (!lstatSync(dir).isDirectory() || readdirSync(dir).length !== 2) return false;
    for (const file of [snapshot, receipt]) {
      const stat = lstatSync(join(dir, file));
      if (!stat.isFile() || stat.nlink !== 1) return false;
    }
    const info = JSON.parse(readFileSync(join(dir, receipt), 'utf8'));
    return info.format === format && info.sourceId === sourceId && info.day === day
      && info.sha256 === await digest(join(dir, snapshot));
  } catch { return false; }
}

async function createSnapshot(source, file) {
  const { DatabaseSync, backup } = await import('node:sqlite');
  const live = new DatabaseSync(source, { readOnly: true });
  try { await backup(live, file); }
  finally { live.close(); }
  // Only the private copy is writable. Make it a standalone file even when
  // the source uses WAL, then reopen and validate the snapshot itself.
  const copy = new DatabaseSync(file);
  try {
    copy.exec('PRAGMA journal_mode = DELETE');
    if (copy.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok'
      || copy.prepare('PRAGMA foreign_key_check').get()
      || copy.prepare(`SELECT 1 FROM projects p
        LEFT JOIN bindings b ON b.project_id = p.project_id AND b.owner_id = p.owner_id
        LEFT JOIN history h ON h.project_id = p.project_id AND h.version = p.version
        WHERE b.project_id IS NULL OR h.state_json IS NOT p.state_json OR NOT json_valid(p.state_json)
        LIMIT 1`).get()) throw new Error('Invalid snapshot.');
  } finally { copy.close(); }
}

function removeFiles(dir, names) {
  if (!lstatSync(dir).isDirectory()) throw new Error('Expected a local backup directory.');
  for (const name of names) {
    const file = join(dir, name);
    if (existsSync(file)) unlinkSync(file);
  }
  rmdirSync(dir);
}

export async function dailyBackup(root, database, now = new Date()) {
  const day = localDay(now);
  const source = realpathSync(database);
  if (!lstatSync(source).isFile()) throw new Error('Source is not a file.');
  const sourceId = createHash('sha256').update(source).digest('hex').slice(0, 16);
  const data = privateDirectory(join(root, 'data'));
  const backups = privateDirectory(join(data, 'backups'));
  const dir = privateDirectory(join(backups, sourceId));
  const target = join(dir, day);
  let created = false;
  if (!existsSync(target)) {
    const staging = mkdtempSync(join(dir, '.pending-'));
    try {
      const file = join(staging, snapshot);
      await createSnapshot(source, file);
      const info = { format, sourceId, day, sha256: await digest(file) };
      writeFileSync(join(staging, receipt), JSON.stringify(info) + '\n', { mode: 0o600, flag: 'wx' });
      // Publish a complete pair in one rename. Another maintenance run may
      // already have published today's checked snapshot while we were copying.
      try { renameSync(staging, target); created = true; }
      catch (error) { if (!existsSync(target)) throw error; }
    } finally {
      if (!created) removeFiles(staging, [receipt, snapshot, snapshot + '-wal', snapshot + '-shm', snapshot + '-journal']);
    }
  }
  if (!created && !await verified(target, sourceId, day)) throw new Error('Existing backup could not be verified.');

  // Ignore unrecognized directories and never prune a manually edited or
  // replaced backup. Only the two files listed in our receipt may be removed.
  const older = readdirSync(dir).filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date) && date < day);
  if (older.length >= keep) {
    let retained = 1; // Today's verified snapshot.
    for (const date of older.sort().reverse()) {
      const candidate = join(dir, date);
      if (!await verified(candidate, sourceId, date)) continue;
      if (++retained > keep) removeFiles(candidate, [receipt, snapshot]);
    }
  }
  return { day, sourceId, created, status: 'verified' };
}
