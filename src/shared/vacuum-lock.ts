// src/shared/vacuum-lock.ts — "a vacuum owns the data dir": nothing may start the worker while it runs (#1628).
//
// `captain-memo vacuum` stops the worker and re-packs / VACUUMs the stores under an exclusive lock for minutes (the
// 5 Dec 2026 re-pack ran past 50 min). On 5 Dec the worker came back mid-vacuum twice — both times the UserPromptSubmit
// reclaim (hook.log /inject/context failures at 22:29:27.8Z and 22:47:01.7Z, each ~1.1 s before systemd's "Started":
// two confirm probes 1 s apart, then restartWorker) — and crash-looped on "database is locked" under Restart=always.
// A `systemctl --user mask --runtime` did not help: the runtime mask sits below ~/.config/systemd/user in the unit
// search path, so LoadState stayed "loaded".
//
// The October guard (a .vacuum-in-progress file + ConditionPathExists=! in a hand-edited unit, never in this repo)
// blocked starts on a file's mere EXISTENCE, so a vacuum that died left the worker down for good (Oct 28). This lock is
// held only while its process lives: a killed vacuum (`timeout` exit 124 on 5 Dec) stops blocking at once.
//
// Who reads it: the worker entrypoint waits (polling, no DB opened) while it is live; every self-heal / auto-update path
// skips its start/restart and says "memory paused: maintenance (vacuum) running" instead of reporting a failure.
import { openSync, closeSync, readFileSync, unlinkSync, writeSync } from 'fs';
import { hostname } from 'os';
import { join } from 'path';
import { DATA_DIR } from './paths.ts';

export const VACUUM_LOCK_PATH = join(DATA_DIR, '.vacuum.lock');

/** One plain line for every place that skips a start because of the lock. */
export const VACUUM_PAUSED_LINE = 'memory paused: maintenance (vacuum) running';

/** `start`: the holder's start time (procStart), so a reused pid is not mistaken for it; absent without /proc. */
export interface VacuumLock { pid: number; started_at: string; host: string; start?: number }

/** When `pid` started, in clock ticks since boot (field 22 of /proc/<pid>/stat, counted after the last ')' since the
 *  command name may hold spaces), or null without /proc (Windows, macOS). */
export function procStart(pid: number): number | null {
  try {
    const s = readFileSync(`/proc/${pid}/stat`, 'utf-8');
    const v = Number(s.slice(s.lastIndexOf(')') + 2).split(' ')[19]);
    return Number.isFinite(v) ? v : null;
  } catch { return null; }
}

/** Is `pid` (started at `start`) the process that wrote the lock? Only ESRCH means gone (EPERM is a live process we may
 *  not signal). Identity by start time, not command line: `captain-memo upgrade` holds this lock too (its vacuum phase),
 *  and a word match would either miss it or take a reused pid running `apt upgrade` for it.
 *  ponytail: pid reuse — this box burns ~400k pids an hour; without /proc (or a lock with no start) liveness alone, so a
 *  reused pid there holds the worker until that process exits. */
export function vacuumPidAlive(pid: number, start?: number): boolean {
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') return false; }
  if (start === undefined) return true;
  const now = procStart(pid);
  return now === null || now === start;
}

/** The LIVE lock, or null: absent, unreadable, written on another host (its pid cannot be checked here), or its
 *  process is gone. `path` and `alive` are injectable for tests. */
export function readVacuumLock(path: string = VACUUM_LOCK_PATH, alive: (pid: number, start?: number) => boolean = vacuumPidAlive): VacuumLock | null {
  try {
    const l = JSON.parse(readFileSync(path, 'utf-8')) as VacuumLock;
    return Number.isInteger(l.pid) && l.pid > 0 && l.host === hostname() && alive(l.pid, l.start ?? undefined) ? l : null;
  } catch { return null; }
}

/** Take the lock for this process. A stale lock (dead holder, torn file) is replaced once; a live one is returned
 *  as `holder` and nothing is written. O_EXCL create, so two vacuums starting together cannot both win a FREE lock.
 *  ponytail: replacing a STALE one is read-then-unlink, so two vacuums starting within the same moment over a dead
 *  vacuum's lock can both win; rename-and-compare is the fix if that ever happens. No data dir: nothing to vacuum, so
 *  nothing to lock (the command then reports every file missing). */
export function acquireVacuumLock(path: string = VACUUM_LOCK_PATH, alive: (pid: number, start?: number) => boolean = vacuumPidAlive): { ok: true } | { ok: false; holder: VacuumLock } {
  const start = procStart(process.pid);
  const body = JSON.stringify({ pid: process.pid, started_at: new Date().toISOString(), host: hostname(), ...(start !== null ? { start } : {}) } satisfies VacuumLock);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      try { writeSync(fd, body); } finally { closeSync(fd); }
      return { ok: true };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true };
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const holder = readVacuumLock(path, alive);
      if (holder) return { ok: false, holder };
      try { unlinkSync(path); } catch { /* another vacuum took it first: the next create says so */ }
    }
  }
  const holder = readVacuumLock(path, alive);
  if (holder) return { ok: false, holder };
  throw new Error(`cannot take the vacuum lock ${path}`);
}

/** Drop the lock, only if this process holds it. Never throws. */
export function releaseVacuumLock(path: string = VACUUM_LOCK_PATH): void {
  try {
    if ((JSON.parse(readFileSync(path, 'utf-8')) as VacuumLock).pid === process.pid) unlinkSync(path);
  } catch { /* gone or not ours */ }
}

/** For the worker entrypoint, BEFORE any store opens: while a vacuum is live, wait (log once) instead of opening a DB,
 *  so a start from Restart=always, a hook or a human neither crash-loops on "database is locked" nor races the vacuum.
 *  Re-checks liveness every poll, so a vacuum that is killed releases the worker within one poll. */
export async function waitWhileVacuumRuns(
  log: (line: string) => void,
  path: string = VACUUM_LOCK_PATH,
  pollMs = 2_000,
  alive: (pid: number, start?: number) => boolean = vacuumPidAlive,
): Promise<void> {
  let logged = false;
  for (let l = readVacuumLock(path, alive); l; l = readVacuumLock(path, alive)) {
    if (!logged) { log(`${VACUUM_PAUSED_LINE} (pid ${l.pid} since ${l.started_at}) — waiting for it before opening any database`); logged = true; }
    await new Promise((res) => setTimeout(res, pollMs));
  }
  if (logged) log('vacuum finished — starting');
}
