// Shared helpers for the four hook scripts.
//
// Hook contract: Claude Code spawns the hook process, writes a JSON payload
// to stdin, and reads the hook's stdout. Errors should NEVER cause the hook
// to print stack traces — fail-open is the contract. The script's job is to
// pass through (UserPromptSubmit appends the envelope; others just log).
//
// To make "fail-open" debuggable, all hooks log unhandled errors to
// ~/.captain-memo/logs/hook.log via logHookError below; CAPTAIN_MEMO_HOOK_DEBUG=1
// also tees them to stderr.

import { appendFileSync, mkdirSync, statSync, renameSync, existsSync } from 'fs';
import { homedir } from 'os';
import { join, resolve, isAbsolute } from 'path';
import { fileURLToPath } from 'url';
import { DEFAULT_WORKER_PORT } from '../shared/paths.ts';
import { detectRepoRootSync } from '../worker/branch.ts';
import { loadWorkerEnv, workerEnvLoadedKeys } from '../shared/worker-env.ts';
import { workerInstalled } from '../shared/install-state.ts';
import { folderProjectKey, projectKey } from '../shared/project-key.ts';
import { workerAuthHeaders } from '../shared/worker-auth.ts';
import { redactedHead } from '../worker/capture/shared.ts';

const HOOK_LOG_DIR = join(homedir(), '.captain-memo', 'logs');
const HOOK_LOG_FILE = join(HOOK_LOG_DIR, 'hook.log');
const HOOK_LOG_ROTATE_BYTES = 10 * 1024 * 1024; // 10 MB

/** The dispatcher entry this process was launched through (`bun <bundle or bin/captain-memo-hook.ts> <Event>`), absolute; null
 *  when a handler module was run directly. Re-running THAT file with another event name is the one argv that exists both in
 *  the committed bundle and in a source checkout. */
export function hookEntryPath(entry: string | undefined = process.argv[1]): string | null {
  return entry && /(?:^|[\\/])captain-memo-hook(?:\.(?:js|ts))?$/.test(entry) ? resolve(entry) : null;
}

/** True when a hook module was executed directly, including Bun on Windows. */
export function isMainModule(meta: ImportMeta): boolean {
  // Bun flattens every imported hook module into the distributable dispatcher.
  // Inside that bundle each module sees the entry's `import.meta.main=true`, so
  // without this exclusion all six handlers race to consume the same stdin.
  // The dispatcher entry calls its selected handler explicitly.
  const entry = process.argv[1];
  if (hookEntryPath(entry)) return false;
  if (meta.main) return true;
  if (!entry) return false;
  try {
    const actual = resolve(entry);
    const expected = resolve(fileURLToPath(meta.url));
    return process.platform === 'win32'
      ? actual.toLowerCase() === expected.toLowerCase()
      : actual === expected;
  } catch {
    return false;
  }
}

function rotateIfNeeded(): void {
  try {
    if (!existsSync(HOOK_LOG_FILE)) return;
    const sz = statSync(HOOK_LOG_FILE).size;
    if (sz < HOOK_LOG_ROTATE_BYTES) return;
    // Single-step rollover (lossy is fine for debug logs): hook.log → hook.log.1
    renameSync(HOOK_LOG_FILE, HOOK_LOG_FILE + '.1');
  } catch {
    // rotation failure is non-fatal — keep going on the original file
  }
}

export function logHookError(event: string, err: unknown): void {
  try {
    mkdirSync(HOOK_LOG_DIR, { recursive: true });
    rotateIfNeeded();
    const e = err as Error;
    const line = `${new Date().toISOString()} [${event}] ${e?.name ?? 'Error'}: ${e?.message ?? String(err)}\n${e?.stack ?? ''}\n`;
    appendFileSync(HOOK_LOG_FILE, line);
    if (process.env.CAPTAIN_MEMO_HOOK_DEBUG === '1') {
      process.stderr.write(line);
    }
  } catch {
    // last-ditch — fs failed; nothing left to do without violating the hook contract.
  }
}

const WORKER_BASE = `http://localhost:${process.env.CAPTAIN_MEMO_WORKER_PORT ?? DEFAULT_WORKER_PORT}`;

/** Read all of stdin synchronously (Bun supports this via Bun.stdin). */
export async function readStdinJson<T = unknown>(): Promise<T> {
  const text = await Bun.stdin.text();
  if (!text || !text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    throw new Error(`hook: failed to parse stdin JSON: ${(err as Error).message}`);
  }
}

/** Write a string to stdout, no trailing newline added (caller controls).
 *  Uses process.stdout.write (Node-compatible, synchronous-ish path) instead
 *  of Bun.write — the latter returns a Promise we'd have to await everywhere
 *  to guarantee the buffer flushes before process exit. With pipes (Claude
 *  Code's hook protocol), unawaited Bun.write can leave bytes in a buffer
 *  that the parent never reads. */
export function writeStdout(s: string): void {
  process.stdout.write(s);
}

export interface FetchWithTimeoutOptions {
  method?: 'GET' | 'POST';
  body?: unknown;
  timeoutMs: number;
}

export interface FetchResult<T> {
  ok: boolean;
  status: number;
  body: T | null;
  timedOut: boolean;
  errorMessage: string | null;
}

/**
 * Bounded fetch — returns a structured result, NEVER throws.
 * Used by every hook so a worker outage cannot block Claude Code.
 */
export async function workerFetch<T>(
  path: string,
  opts: FetchWithTimeoutOptions,
): Promise<FetchResult<T>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    const init: RequestInit = {
      method: opts.method ?? 'GET',
      signal: controller.signal,
      headers: { ...workerAuthHeaders(), ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}) },
    };
    if (opts.body !== undefined) {
      init.body = JSON.stringify(opts.body);
    }
    const res = await fetch(`${WORKER_BASE}${path}`, init);
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      return { ok: false, status: res.status, body: null, timedOut: false, errorMessage: `${res.status}: ${txt}` };
    }
    const body = await res.json() as T;
    return { ok: true, status: res.status, body, timedOut: false, errorMessage: null };
  } catch (err) {
    const e = err as Error;
    const timedOut = e.name === 'AbortError' || /aborted/i.test(e.message);
    return { ok: false, status: 0, body: null, timedOut, errorMessage: e.message };
  } finally {
    clearTimeout(timer);
  }
}

/** Build a log message for a failed workerFetch result, or null if it succeeded.
 *  Pure (no I/O) so it is unit-testable; logWorkerFailure() does the logging. */
export function workerFailureMessage(path: string, res: FetchResult<unknown>): string | null {
  if (res.ok) return null;
  const detail = res.timedOut ? 'timed out' : (res.errorMessage ?? `status ${res.status}`);
  return `worker ${path} failed: ${detail}`;
}

/** Log a non-OK workerFetch result via logHookError (no-op when ok). This is the
 *  missing half of the fail-open contract (shared.ts top comment): hooks stay
 *  fail-open, but a worker outage is now WRITTEN to hook.log instead of vanishing.
 *  Discarding the workerFetch result is exactly how a silent freeze hides — the
 *  same failure mode as the v0.2.3 dispatch regression, only undebuggable. */
export function logWorkerFailure(event: string, path: string, res: FetchResult<unknown>): void {
  // Refused, with no worker installed here (#1752): that is "not installed", which the banner and the MCP tools already
  // say, not an outage. Logging it wrote a line per hook event. The install check runs only on a refused call.
  if (!res.ok && res.status === 0 && !res.timedOut && !workerInstalled()) return;
  const msg = workerFailureMessage(path, res);
  if (msg) logHookError(event, new Error(msg));
}

/** How a work-board advisory words a peer claim the worker marked stale (no heartbeat past the ceiling), or ''
 *  for a live one. Claims refresh on edits only, so stale means no recent edit, not ended: a session that is reading
 *  or testing refreshes nothing (2026-09-30: a live one read as "probably ended" and its work was overwritten). */
export function staleNote(peer: { stale?: boolean; age_s?: number }): string {
  if (!peer.stale) return '';
  const ago = typeof peer.age_s === 'number' ? `${Math.round(peer.age_s / 60)}m` : 'a while';
  return `stale: no edit for ${ago}, may be reading or ended`;
}

/** Coerce hook-time CWD → project_id for non-installed flows. Honors $CAPTAIN_MEMO_PROJECT_ID, but only when
 *  the session's own environment set it: worker.env carries CAPTAIN_MEMO_PROJECT_ID=default (the worker's corpus
 *  id, written by every install), and the MCP server seeds its env from that file, so honoring it there filed
 *  every todo_add from every project as "default".
 *  The default is the cwd's folder name. CAPTAIN_MEMO_PROJECT_KEY=repo opts into resolving the git repository. */
export function resolveProjectId(cwd: string | undefined): string {
  if (process.env.CAPTAIN_MEMO_PROJECT_ID && !workerEnvLoadedKeys().has('CAPTAIN_MEMO_PROJECT_ID')) return process.env.CAPTAIN_MEMO_PROJECT_ID;
  // MCP loads worker.env at startup. Hook processes load only this setting when they need a project ID.
  if (process.env.CAPTAIN_MEMO_PROJECT_KEY === undefined) loadWorkerEnv('CAPTAIN_MEMO_PROJECT_KEY');
  return process.env.CAPTAIN_MEMO_PROJECT_KEY === 'repo' ? projectKey(cwd) : folderProjectKey(cwd);
}

/** Truncate any string to ≤ N codepoints, preserving a trailing marker. */
export function clamp(s: string, max: number): string {
  if (typeof s !== 'string') return '';
  // Spread iterates Unicode codepoints, not UTF-16 code units — so a multi-byte
  // emoji or surrogate pair is treated as ONE element, not two. Without this,
  // slice() could cut between the high/low surrogates and produce an ill-formed
  // string that breaks JSON.stringify.
  const points = [...s];
  if (points.length <= max) return s;
  return points.slice(0, max - 1).join('') + '…';
}

/** Compact-stringify any object/value for tool_input/tool_response summaries. Redacted BEFORE the cut: a token the
 *  cut lands in would keep a head too short for the worker's redactor to match (16 of 61 offsets at 1500 leaked).
 *  Cost in the hook process, measured 2026-11-23 on a host at load ~35: the redactor bundle adds 19 KB (147 -> 167 KB)
 *  and ~5-9 ms to load, the first call ~3.5-4 ms (regex compile), each further call ~0.15 ms, a 6 MB value ~0.2 ms
 *  (only a window is redacted); against a ~200-250 ms hook start. */
export function summarize(value: unknown, max = 1500): string {
  try {
    return clamp(redactedHead(typeof value === 'string' ? value : JSON.stringify(value), max), max);
  } catch {
    return '[unserializable]';
  }
}

/** work_set `files` as the board compares them: absolute. The hook claims absolute paths and the overlap check is
 *  plain string logic, so a relative "hr/rpc.php" matched nothing, ever (2026-09-30: two sessions' declared claims
 *  on the same file were invisible to each other). Relative = relative to this session's repository root, else its
 *  cwd. A process whose cwd is '/' has no session directory, so its paths pass through unchanged. */
export function absoluteClaimFiles(files: unknown[], cwd: string): unknown[] {
  if (!cwd || cwd === '/' || files.every((f) => typeof f !== 'string' || isAbsolute(f))) return files;
  const base = detectRepoRootSync(cwd) ?? cwd;
  // resolve() drops a trailing '/', which the overlap check reads as "this directory and everything under it".
  return files.map((f) => (typeof f === 'string' && !isAbsolute(f) ? resolve(base, f.trim() === '' || f.trim() === '.' ? '**' : f) + (/[\\/]$/.test(f) ? '/' : '') : f));
}
