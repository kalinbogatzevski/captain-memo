// tests/unit/shared/vacuum-lock.test.ts — the lock `captain-memo vacuum` holds so nothing starts the worker mid-vacuum (#1628).
// Every call gets an explicit temp path: the default lives in the real DATA_DIR.
import { test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'fs';
import { tmpdir, hostname } from 'os';
import { join } from 'path';
import { readVacuumLock, acquireVacuumLock, releaseVacuumLock, waitWhileVacuumRuns, procStart } from '../../../src/shared/vacuum-lock.ts';

let dir: string;
let lock: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'vacuum-lock-')); lock = join(dir, '.vacuum.lock'); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const put = (pid: number, host = hostname()) => writeFileSync(lock, JSON.stringify({ pid, started_at: '2026-12-05T00:00:00.000Z', host }));
const dead = () => false;

test('absent → no lock', () => {
  expect(readVacuumLock(lock)).toBeNull();
});

test('own pid → live (default liveness check)', () => {
  put(process.pid);
  expect(readVacuumLock(lock)).toMatchObject({ pid: process.pid });
});

test('stale pid (holder dead) → not live, and acquire replaces it', () => {
  put(999_999_999);
  expect(readVacuumLock(lock)).toBeNull();               // ESRCH: no such process
  put(4242);
  expect(readVacuumLock(lock, dead)).toBeNull();
  expect(acquireVacuumLock(lock, dead)).toEqual({ ok: true });
  expect(JSON.parse(readFileSync(lock, 'utf-8')).pid).toBe(process.pid);
});

test('a live holder is recognised by pid AND start time, whatever its command line (upgrade holds it too); a reused pid is not', () => {
  const sleeper = Bun.spawn(['sleep', '30']);   // a command line without the word "vacuum", as `captain-memo upgrade` has
  try {
    const start = procStart(sleeper.pid);
    if (start === null) return;                  // no /proc here: liveness alone, covered above
    writeFileSync(lock, JSON.stringify({ pid: sleeper.pid, started_at: 'x', host: hostname(), start }));
    expect(readVacuumLock(lock)).toMatchObject({ pid: sleeper.pid });
    writeFileSync(lock, JSON.stringify({ pid: sleeper.pid, started_at: 'x', host: hostname(), start: start - 1 }));
    expect(readVacuumLock(lock)).toBeNull();    // same pid, another process: a dead vacuum's pid reused
  } finally { sleeper.kill(); }
});

test('acquire records our start time; no data dir → nothing to lock', () => {
  expect(acquireVacuumLock(lock)).toEqual({ ok: true });
  expect(JSON.parse(readFileSync(lock, 'utf-8')).start).toBe(procStart(process.pid) ?? undefined);
  expect(acquireVacuumLock(join(dir, 'missing', '.vacuum.lock'))).toEqual({ ok: true });
});

test('torn file or another host → not live', () => {
  writeFileSync(lock, '{"pid":');
  expect(readVacuumLock(lock)).toBeNull();
  put(process.pid, 'some-other-host');
  expect(readVacuumLock(lock)).toBeNull();
});

test('a live holder → acquire refuses and leaves its lock alone', () => {
  put(4242);
  const r = acquireVacuumLock(lock, () => true);
  expect(r).toMatchObject({ ok: false, holder: { pid: 4242 } });
  expect(JSON.parse(readFileSync(lock, 'utf-8')).pid).toBe(4242);
});

test('release drops only our own lock', () => {
  put(4242);
  releaseVacuumLock(lock);
  expect(existsSync(lock)).toBe(true);
  rmSync(lock);
  expect(acquireVacuumLock(lock)).toEqual({ ok: true });
  releaseVacuumLock(lock);
  expect(existsSync(lock)).toBe(false);
});

test('worker wait: returns at once with no lock, waits (logging once) while live, resumes when the holder dies', async () => {
  const logs: string[] = [];
  await waitWhileVacuumRuns((l) => logs.push(l), lock, 1);
  expect(logs).toEqual([]);
  put(4242);
  let polls = 0;
  await waitWhileVacuumRuns((l) => logs.push(l), lock, 1, () => ++polls < 4);
  expect(polls).toBe(4);
  expect(logs).toHaveLength(2);
  expect(logs[0]).toContain('memory paused: maintenance (vacuum) running (pid 4242');
  expect(logs[1]).toBe('vacuum finished — starting');
});
