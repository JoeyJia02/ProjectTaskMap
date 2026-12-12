import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ProjectStore } from '../src/store/index.js';
// @ts-expect-error Runtime scripts execute directly in Node and have no declarations.
import { dailyBackup, dailySchedule } from '../scripts/daily-backup.mjs';

const cli = fileURLToPath(new URL('../scripts/backup.mjs', import.meta.url));
const exec = promisify(execFile);
const day = (n: number) => new Date(2026, 0, n, 0, 3);
let root: string, source: string, store: ProjectStore, projectId: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'taskmap-daily-'));
  source = join(root, 'synthetic.sqlite');
  store = new ProjectStore(source);
  projectId = store.bind('owner', { bindingKey: 'one', name: 'First' }).state.projectId;
});
afterEach(() => {
  store.close();
  if (dirname(root) !== resolve(tmpdir()) || !basename(root).startsWith('taskmap-daily-')) throw new Error('Unexpected fixture path.');
  rmSync(root, { recursive: true, force: true });
});

describe('daily SQLite backup', () => {
  it('captures WAL writes in a standalone restorable file once per local day despite overlapping runs', async () => {
    expect(statSync(source + '-wal').size).toBeGreaterThan(0);
    const first = store.get('owner', projectId);
    const pair = await Promise.all([dailyBackup(root, source, day(1)), dailyBackup(root, source, day(1))]);
    expect(pair.filter((job: { created: boolean }) => job.created)).toHaveLength(1);
    const { sourceId } = pair[0];
    const daily = join(root, 'data', 'backups', sourceId);
    const dir = join(daily, '2026-01-01');
    expect(readdirSync(dir).sort()).toEqual(['task-map.sqlite', 'verified.json']);
    const second = store.bind('owner', { bindingKey: 'one', name: 'Second' }).state;
    expect(await dailyBackup(root, source, day(1))).toMatchObject({ created: false, status: 'verified' });
    expect(await dailyBackup(root, source, day(2))).toMatchObject({ created: true, status: 'verified' });
    for (const [date, expected] of [['2026-01-01', first], ['2026-01-02', second]] as const) {
      const destination = join(root, date + '.sqlite');
      copyFileSync(join(daily, date, 'task-map.sqlite'), destination);
      const restored = new ProjectStore(destination);
      try {
        expect(restored.get('owner', projectId)).toEqual(expected);
        expect(restored.history('owner', projectId)[0].state).toEqual(expected);
      } finally { restored.close(); }
    }
    expect(store.get('owner', projectId)).toEqual(second);
  });

  it('keeps 14 verified days per source while preserving unrelated, edited and manual files', async () => {
    const { sourceId } = await dailyBackup(root, source, day(1));
    const dir = join(root, 'data', 'backups', sourceId);
    const changed = join(dir, '2026-01-01', 'task-map.sqlite');
    writeFileSync(changed, 'preserve this replacement');
    await expect(dailyBackup(root, source, day(1))).rejects.toThrow(/verified/);
    mkdirSync(join(dir, '2026-01-09'));
    writeFileSync(join(dir, '2026-01-09', 'task-map.sqlite'), 'user file');
    writeFileSync(join(dir, 'manual.sqlite'), 'manual backup');
    const other = join(root, 'other.sqlite');
    new ProjectStore(other).close();
    const otherJob = await dailyBackup(root, other, day(1));
    for (let n = 2; n <= 17; n++) if (n !== 9) await dailyBackup(root, source, day(n));
    expect(existsSync(join(dir, '2026-01-02'))).toBe(false);
    expect(existsSync(join(dir, '2026-01-03'))).toBe(true);
    expect(readdirSync(dir)).toHaveLength(14 + 3);
    expect(readFileSync(changed, 'utf8')).toBe('preserve this replacement');
    expect(readFileSync(join(dir, '2026-01-09', 'task-map.sqlite'), 'utf8')).toBe('user file');
    expect(readFileSync(join(dir, 'manual.sqlite'), 'utf8')).toBe('manual backup');
    expect(existsSync(join(root, 'data', 'backups', otherJob.sourceId, '2026-01-01', 'task-map.sqlite'))).toBe(true);
  });

  it('never publishes inconsistent history, removes partial output and permits retry after repair', async () => {
    const { sourceId } = await dailyBackup(root, source, day(1));
    const dir = join(root, 'data', 'backups', sourceId);
    const writer = new DatabaseSync(source);
    try {
      writer.exec('UPDATE projects SET version = 99');
      await expect(dailyBackup(root, source, day(2))).rejects.toThrow();
      expect(readdirSync(dir)).toEqual(['2026-01-01']);
      writer.exec('UPDATE projects SET version = 0');
      expect(await dailyBackup(root, source, day(2))).toMatchObject({ created: true });
    } finally { writer.close(); }
  });

  it('uses the configured database and keeps deployment details out of CLI output', async () => {
    const run = () => exec(process.execPath, [cli, '--daily'], {
      cwd: root, env: { ...process.env, TASK_MAP_DB: source }, timeout: 8000,
    });
    const result = JSON.parse((await run()).stdout);
    expect(result).toMatchObject({ status: 'verified', created: true });
    expect(JSON.parse((await run()).stdout)).toMatchObject({ status: 'verified', created: false });
    writeFileSync(join(root, '.env'), 'TASK_MAP_DB=synthetic-missing-file.sqlite\nTASK_MAP_OWNER_SECRET=synthetic-private-value\n');
    await expect(run()).rejects.toMatchObject({ stderr: expect.not.stringMatching(/synthetic-missing-file|synthetic-private-value/) });
    expect(existsSync(join(root, 'synthetic-missing-file.sqlite'))).toBe(false);
  });

  it('does not block subsequent checks and limits failure retries to once per hour', async () => {
    let release!: () => void;
    const run = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }))
      .mockRejectedValueOnce(new Error('private detail')).mockResolvedValue(undefined);
    const check = dailySchedule(run);
    const start = check(day(1));
    expect(start.report.status).toBe('checking');
    await Promise.resolve();
    expect(check(day(1)).running).toBe(start.running);
    release(); await start.running;
    expect(check(day(1)).report.status).toBe('verified');
    expect(run).toHaveBeenCalledTimes(1);
    const next = check(day(2));
    await next.running;
    expect(next.report.status).toBe('failed');
    expect(JSON.stringify(next.report)).not.toContain('private detail');
    expect(check(new Date(day(2).getTime() + 60000)).running).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(2);
    const retry = check(new Date(day(2).getTime() + 3600000));
    await retry.running;
    expect(retry.report.status).toBe('verified');
    expect(run).toHaveBeenCalledTimes(3);
  });
});
