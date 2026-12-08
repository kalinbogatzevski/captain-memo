// src/worker/cli-session-usage.ts
//
// Per-session rows for the AI CLIs other than Claude Code: Codex, opencode and Gemini. Same shape as a Claude row
// (NativeSessionUsage), tagged with `cli`, so /sessions/usage and the fleet board can list them beside Claude's.
//
// ROWS ONLY. These never enter the native totals (nativeUsageTotals, allTimeTotals): those keep meaning "Claude Code",
// and a per-CLI breakdown is a separate decision.
//
// Every figure is normalised to the Claude meaning, so a row reads the same whatever CLI wrote it:
//   input_tokens          fresh input, cache reads EXCLUDED (Codex and Gemini count cached input inside input)
//   cache_creation_tokens cache writes
//   cache_read_tokens     cache reads
//   output_tokens         output INCLUDING reasoning/thinking (opencode and Gemini count it apart)
// Window figures come from each record's own timestamp, never from file mtime.
//
// Liveness is activity only: a session appears while it wrote within the window. Claude Code's runtime registry
// (~/.claude/sessions) has no equivalent for these CLIs.

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'fs';
import { readFile } from 'fs/promises';
import { Database } from 'bun:sqlite';
import { homedir } from 'os';
import { basename, join } from 'path';
import { codexHomeDir } from '../shared/codex-home.ts';
import { loadGeminiSession } from './capture/gemini-source.ts';
import type { NativeSessionUsage } from './native-session-usage.ts';

export type CliSessionUsage = NativeSessionUsage & { cli: 'codex' | 'opencode' | 'gemini' };

interface Sum { input: number; cacheCreation: number; cacheRead: number; output: number }
interface Ev extends Sum { ts: number }

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const zero = (): Sum => ({ input: 0, cacheCreation: 0, cacheRead: 0, output: 0 });
/** One turn of the event loop: a long read hands the writer thread back between files and between 1 MiB pieces. */
const tick = (): Promise<void> => new Promise((res) => setImmediate(res));

/** How long an accumulator may go unlisted before a call drops it. Longer than a 5-min refresh, so the 365-day read is
 *  never evicted by the 30-min poll between its runs; evicting it cost a 4.9-7.5 s synchronous re-read every 5 min
 *  (cold 7.5 s wall / 7.2 s CPU, warm 22 ms, this host, 7 Dec 2026).
 *  MEASURED 8 Dec 2026 (1 ms setInterval probe started before the read, a fresh process per run, 365-day read, this host):
 *  longest gap 1,615-1,991 ms before the sliced Gemini .json scan (2 runs: the one 34 MB chat; the next gaps, 195-203 ms and
 *  144-156 ms, match the 3.1 and 2.0 MB chats, 157 and 113 ms timed apart), 80-94 ms after it (3 runs; target under 100 ms,
 *  met with 6-20 ms to spare). Cold wall 4.8-4.9 s
 *  then, 4.0-4.4 s now (no line pass); warm 30-36 ms wall, 8-9 ms gap. The 34 MB chat alone: 1.67 s wall, 1,673 ms gap then;
 *  1.26-1.33 s, 73-81 ms now, and that gap is its largest single message (2.2 MB: 17 ms to scan, 64 ms to decode and parse; a
 *  message is never split, so it is the floor). Gemini pointed at an empty dir: 55-67 ms (Codex pieces, opencode sessions). The
 *  rows are the same before and after (43 Gemini sessions: 15,910,568 fresh input, 109,472,243 cache read, 576,553 output).
 *  Resident heap the 365-day accumulators keep (7 Dec; heapUsed after Bun.gc(true), before and after the first read):
 *  0.7 MB to 1.9 MB, 146 rows. */
const CLI_IDLE_MS = 20 * 60_000;

function row(cli: CliSessionUsage['cli'], id: string, evs: Ev[], lastMs: number, windowMs: number, now: number,
  extra: { cwd?: string | undefined; model?: string | undefined; effort?: string | undefined; parent?: string | undefined }): CliSessionUsage {
  const life = zero(), win = zero();
  for (const e of evs) {
    life.input += e.input; life.cacheCreation += e.cacheCreation; life.cacheRead += e.cacheRead; life.output += e.output;
    if (now - e.ts <= windowMs) { win.input += e.input; win.cacheCreation += e.cacheCreation; win.cacheRead += e.cacheRead; win.output += e.output; }
  }
  return {
    cli, session_id: id.slice(0, 64),
    input_tokens: life.input, output_tokens: life.output, cache_creation_tokens: life.cacheCreation, cache_read_tokens: life.cacheRead,
    window_fresh_tokens: win.input + win.cacheCreation, window_output_tokens: win.output, window_cache_read_tokens: win.cacheRead,
    last_activity_epoch_ms: Math.round(lastMs),
    ...(extra.parent ? { parentSessionId: extra.parent.slice(0, 64) } : {}),
    ...(extra.cwd ? { cwd: extra.cwd } : {}),
    ...(extra.model ? { model: extra.model.slice(0, 64) } : {}),
    ...(extra.effort ? { effort: extra.effort.slice(0, 16) } : {}),
  } as CliSessionUsage;
}

// ── Codex ────────────────────────────────────────────────────────────────────────────────────────────────────────
// ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl (or $CODEX_HOME/sessions). Per thread:
//   session_meta (the FIRST one: a subagent file repeats its parent's as line 2)  payload.id, payload.cwd,
//     payload.thread_source === 'subagent' with payload.source.subagent.thread_spawn.parent_thread_id
//   turn_context  payload.model, payload.effort, every turn (both can change mid-session)
//   event_msg/token_count  payload.info.{total_token_usage, last_token_usage}; total is cumulative per thread, last is
//     per API call. Consecutive events repeat a total, and a resume resets it, so: skip an event whose total equals the
//     previous one, then sum `last`. Checked against all 77 token-bearing rollouts on the dev captain (2026-11-23):
//     equal to the sum of each segment's final total in every one. cached_input_tokens is INSIDE input_tokens, and
//     output_tokens already includes reasoning (last_usage_includes_reasoning).
// INCREMENTAL, per file: a live rollout can reach 64 MB, so each call reads only what was appended since the last.
// Measured on the dev captain (2026-11-23, 94 rollouts + 48 Gemini chats, one of 34 MB), all three readers together:
// a 30-minute window 18 ms cold / 9 ms warm; a 400-day window 4.7 s cold (once per worker), 20 ms warm.

interface CodexAcc {
  offset: number; size: number;
  id?: string; cwd?: string; parent?: string; model?: string; effort?: string;
  prevTotal: number; evs: Ev[];
  /** The `now` of the last call that listed this file: CLI_IDLE_MS counts from here. */
  seenMs: number;
}
const CODEX = new Map<string, CodexAcc>();
const K_META = Buffer.from('"session_meta"'), K_TURN = Buffer.from('"turn_context"'), K_TOK = Buffer.from('"token_count"');
const READ_PIECE = 1 << 20;

function codexDigest(buf: Buffer, a: CodexAcc): number {
  const end = buf.lastIndexOf(10);
  if (end < 0) return 0;
  for (let pos = 0; pos <= end;) {
    const nl = buf.indexOf(10, pos);
    const line = buf.subarray(pos, nl);
    pos = nl + 1;
    const meta = a.id === undefined && line.includes(K_META);
    if (!meta && !line.includes(K_TURN) && !line.includes(K_TOK)) continue;
    let r: { timestamp?: string; type?: string; payload?: Record<string, any> };
    try { r = JSON.parse(line.toString('utf8')); } catch { continue; }
    const p = r.payload ?? {};
    if (r.type === 'session_meta' && a.id === undefined) {
      if (typeof p.id === 'string') a.id = p.id;
      if (typeof p.cwd === 'string' && p.cwd) a.cwd = p.cwd;
      const par = p.source?.subagent?.thread_spawn?.parent_thread_id;
      if (p.thread_source === 'subagent' && typeof par === 'string') a.parent = par;
    } else if (r.type === 'turn_context') {
      if (typeof p.model === 'string' && p.model) a.model = p.model;
      if (typeof p.effort === 'string' && p.effort) a.effort = p.effort;
    } else if (r.type === 'event_msg' && p.type === 'token_count' && p.info) {
      const total = n(p.info.total_token_usage?.total_tokens);
      if (total === a.prevTotal) continue;   // a repeated report of the same call
      a.prevTotal = total;
      const u = p.info.last_token_usage ?? {};
      const cached = n(u.cached_input_tokens);
      const ts = Date.parse(r.timestamp ?? '');
      a.evs.push({ ts: Number.isFinite(ts) ? ts : 0, input: Math.max(0, n(u.input_tokens) - cached),
        cacheCreation: n(u.cache_write_input_tokens), cacheRead: cached, output: n(u.output_tokens) });
    }
  }
  return end + 1;
}

async function readCodex(windowMs: number, now: number, env: Record<string, string | undefined>): Promise<CliSessionUsage[]> {
  const root = join(codexHomeDir(homedir(), env), 'sessions');
  const files: Array<{ p: string; size: number; mtime: number }> = [];
  const walk = (d: string): void => {
    let names: string[];
    try { names = readdirSync(d); } catch { return; }
    for (const name of names) {
      const p = join(d, name);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p);
      else if (name.startsWith('rollout-') && name.endsWith('.jsonl') && now - st.mtimeMs <= windowMs) files.push({ p, size: st.size, mtime: st.mtimeMs });
    }
  };
  walk(root);
  const out: CliSessionUsage[] = [];
  for (const f of files) {
    let a = CODEX.get(f.p);
    if (!a || f.size < a.size) { a = { offset: 0, size: 0, prevTotal: -1, evs: [], seenMs: now }; CODEX.set(f.p, a); }   // new, or rewritten
    a.seenMs = now;
    if (f.size > a.offset) {
      let fd: number | undefined;
      try {
        fd = openSync(f.p, 'r');
        while (a.offset < f.size) {
          // A line longer than one piece grows the read until it holds a whole line.
          let len = Math.min(READ_PIECE, f.size - a.offset), used = 0;
          for (;;) {
            const buf = Buffer.alloc(len);
            readSync(fd, buf, 0, len, a.offset);
            used = codexDigest(buf, a);
            if (used > 0 || a.offset + len >= f.size) break;
            len = Math.min(len * 2, f.size - a.offset);
          }
          if (used === 0) break;   // a trailing partial line: the next call reads it whole
          a.offset += used;
          await tick();   // after the offset moved: the writer thread is blocked for one piece at most
        }
      } catch { /* unreadable now: keep what was read */ } finally { if (fd !== undefined) closeSync(fd); }
    }
    a.size = f.size;
    await tick();
    const id = a.id ?? /([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/i.exec(f.p)?.[1];
    if (!id) continue;
    out.push(row('codex', id, a.evs, f.mtime, windowMs, now, { cwd: a.cwd, model: a.model, effort: a.effort, parent: a.parent }));
  }
  for (const [k, a] of CODEX) if (now - a.seenMs > CLI_IDLE_MS) CODEX.delete(k);   // unlisted for CLI_IDLE_MS: forget it
  return out;
}

// ── opencode ─────────────────────────────────────────────────────────────────────────────────────────────────────
// ~/.local/share/opencode/opencode.db (SQLite, opened read-only). session.model is JSON {id, providerID, variant}; the
// variant is opencode's reasoning setting. Assistant messages carry data.tokens {input, output, reasoning,
// cache:{read, write}} and data.time.created; input already excludes the cache read (checked on ae, 2026-11-23).

/** session id → its assistant-message events, as of the session's time_updated: messages are re-read only when it moves. */
const OPENCODE = new Map<string, { updated: number; evs: Ev[]; lastModel?: string | undefined; seenMs: number }>();

async function readOpencode(windowMs: number, now: number, env: Record<string, string | undefined>): Promise<CliSessionUsage[]> {
  const path = env.CAPTAIN_MEMO_CAPTURE_OPENCODE_DB ?? join(homedir(), '.local', 'share', 'opencode', 'opencode.db');
  if (!existsSync(path)) return [];
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    const sessions = db.query('SELECT id, parent_id, directory, model, time_updated FROM session WHERE time_updated >= ?')
      .all(now - windowMs) as Array<{ id: string; parent_id: string | null; directory: string | null; model: string | null; time_updated: number }>;
    const msgs = db.query('SELECT data FROM message WHERE session_id = ?');
    const out: CliSessionUsage[] = [];
    for (const s of sessions) {
      const hit = OPENCODE.get(s.id);
      const evs: Ev[] = hit?.updated === s.time_updated ? hit.evs : [];
      let lastModel: string | undefined = hit?.updated === s.time_updated ? hit.lastModel : undefined;
      if (hit?.updated !== s.time_updated) for (const { data } of msgs.all(s.id) as Array<{ data: string }>) {
        let m: { role?: string; modelID?: string; providerID?: string; tokens?: Record<string, any>; time?: { created?: number } };
        try { m = JSON.parse(data); } catch { continue; }
        if (m.role !== 'assistant' || !m.tokens) continue;
        if (m.modelID) lastModel = m.providerID ? `${m.providerID}/${m.modelID}` : m.modelID;
        evs.push({ ts: n(m.time?.created), input: n(m.tokens.input), cacheCreation: n(m.tokens.cache?.write),
          cacheRead: n(m.tokens.cache?.read), output: n(m.tokens.output) + n(m.tokens.reasoning) });
      }
      OPENCODE.set(s.id, { updated: s.time_updated, evs, lastModel, seenMs: now });
      let sm: { id?: string; providerID?: string; variant?: string } = {};
      try { sm = s.model ? JSON.parse(s.model) : {}; } catch { /* malformed: model from the messages */ }
      const model = lastModel ?? (sm.id ? (sm.providerID ? `${sm.providerID}/${sm.id}` : sm.id) : undefined);
      out.push(row('opencode', s.id, evs, s.time_updated, windowMs, now,
        { cwd: s.directory ?? undefined, model, effort: sm.variant, parent: s.parent_id ?? undefined }));
      await tick();
    }
    for (const [k, v] of OPENCODE) if (now - v.seenMs > CLI_IDLE_MS) OPENCODE.delete(k);   // unlisted for CLI_IDLE_MS: forget it
    return out;
  } catch { return []; } finally { db?.close(); }
}

// ── Gemini ───────────────────────────────────────────────────────────────────────────────────────────────────────
// ~/.gemini/tmp/<project>/chats/session-*.json[l]. A gemini message carries `model`, `timestamp` and
// tokens {input, output, cached, thoughts, tool, total}, per request (not cumulative); cached is INSIDE input,
// thoughts are outside output. Gemini records no effort. The project folder is a slug (newer CLIs, mapped back to a
// path by ~/.gemini/projects.json) or a sha256 of the path (older ones, not reversible: no cwd then).

/** path → what its last parse found. A .json session is one JSON document, so a change means a whole re-parse:
 *  measured 1.4 s for a real 34 MB chat (2026-11-23). So a file is re-parsed only when it changed, and one past
 *  GEMINI_BIG_BYTES at most once per GEMINI_BIG_REPARSE_MS: its row lags by up to that long, the writer thread is not
 *  blocked on every poll. A .json of GEMINI_SLICE_BYTES or more is read async and scanned one message at a time, with a
 *  yield every GEMINI_YIELD_MS (loadGeminiDocument). Before that the cold 365-day read held the loop 1.6-2.3 s on this host's
 *  34 MB chat (a sync read, a line pass that matches nothing, one whole-document JSON.parse; 7-8 Dec; the Codex pieces
 *  held it at most 85 ms); now 73-81 ms, its largest message, in 1.3 s of wall time (see CLI_IDLE_MS).
 *  ponytail: whole-file parse; a .jsonl offset reader would remove the lag if big live chats
 *  become common (Gemini CLI writes .jsonl since late 2026). */
const GEMINI = new Map<string, { sig: string; parsedAt: number; seenMs: number; sid?: string | undefined; evs: Ev[]; model?: string | undefined }>();
const GEMINI_BIG_BYTES = 4 << 20;
const GEMINI_BIG_REPARSE_MS = 5 * 60_000;
/** A .json this size or more is read async and scanned in slices (loadGeminiDocument), the rest take loadGeminiSession. Its
 *  old path cost 50-66 ms per MB on this host (8 Dec: 157 ms for 3.1 MB, 113 for 2.0, 86 for 1.3), so under 1 MiB it holds
 *  the loop about 66 ms at most. With the cutoff at GEMINI_BIG_BYTES (4 MiB) the 365-day read still had a 187-189 ms gap (3 runs),
 *  the 3.1 MB chat; with this one it has 80-94 ms. */
const GEMINI_SLICE_BYTES = 1 << 20;
/** The scan yields every this long (the longest gap is then this plus one message's parse). */
const GEMINI_YIELD_MS = 5;

type GeminiDoc = ReturnType<typeof loadGeminiSession>;
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object';

/** End (exclusive) of the JSON value that starts at b[i]: a string-aware brace-depth scan. A malformed value comes back as
 *  a slice JSON.parse rejects. */
function valueEnd(b: Buffer, i: number): number {
  let depth = 0;
  for (; i < b.length; i++) {
    const c = b[i]!;
    if (c === 0x22) {   // a string: skip to its closing quote, a backslash takes the next byte with it
      for (i++; i < b.length && b[i] !== 0x22; i++) if (b[i] === 0x5c) i++;
      if (depth === 0) return i + 1;
    } else if (c === 0x7b || c === 0x5b) depth++;
    else if (c === 0x7d || c === 0x5d) { if (depth === 0) return i; if (--depth === 0) return i + 1; }
    else if (depth === 0 && (c === 0x2c || c <= 0x20)) return i;   // a bare number or literal ends at a comma or a space
  }
  return i;
}

/** loadGeminiSession for one Gemini .json held in memory, without holding the event loop: the document is walked key by
 *  key, the "messages" array one element at a time (each its own JSON.parse), with a yield every GEMINI_YIELD_MS. What
 *  comes back is what loadGeminiSession returns, for the pretty-printed document the CLI writes. Its first line is a lone
 *  "{", and no later line is a whole JSON object, so loadGeminiSession's line pass matches nothing there and is skipped.
 *  Anything else (a compact or hand-edited file) takes loadGeminiSession itself, line pass and all.
 *  ponytail: the floor is the largest single message (2.2 MB here: 17 ms to scan, 64 ms to decode and parse); no yield inside
 *  one. Split the scan from the parse with a yield between them if a bigger message ever pushes the gap past 100 ms. */
export async function loadGeminiDocument(b: Buffer): Promise<GeminiDoc> {
  const nl = b.indexOf(10);
  if (nl < 0 || nl > 64 || b.toString('utf8', 0, nl).trim() !== '{') return loadGeminiSession(b);
  let i = 0, last = performance.now(), hasSid = false, sessionId: unknown;
  let messages: Array<Record<string, unknown>> = [];
  const ws = (): void => { while (b[i] === 0x20 || b[i] === 0x0a || b[i] === 0x0d || b[i] === 0x09) i++; };
  const eat = (c: number): void => { ws(); if (b[i++] !== c) throw new Error('malformed'); };
  const value = (): unknown => { ws(); const e = valueEnd(b, i); const v = JSON.parse(b.toString('utf8', i, e)); i = e; return v; };
  try {
    eat(0x7b);
    ws();
    if (b[i] === 0x7d) i++;
    else for (;;) {
      const key = value();
      if (typeof key !== 'string') throw new Error('malformed');
      eat(0x3a);
      ws();
      if (key === 'messages' && b[i] === 0x5b) {
        messages = [];
        eat(0x5b);
        ws();
        if (b[i] === 0x5d) i++;
        else for (;;) {
          const m = value();
          if (isObj(m)) messages.push(m);
          ws();
          if (b[i] !== 0x2c) { eat(0x5d); break; }
          i++;
          if (performance.now() - last >= GEMINI_YIELD_MS) { await tick(); last = performance.now(); }
        }
      } else {
        const v = value();
        if (key === 'sessionId') { hasSid = true; sessionId = v; } else if (key === 'messages') messages = [];   // not an array
      }
      ws();
      if (b[i] === 0x2c) { i++; continue; }
      eat(0x7d);
      break;
    }
    ws();
    if (i < b.length) return { messages: [] };   // text after the document
  } catch { return { messages: [] }; }
  return hasSid ? { sessionId: typeof sessionId === 'string' ? sessionId : undefined, messages } : { messages: [] };
}


/** The session id, model and per-request token events of one Gemini chat file; {} with no events when unreadable. A
 *  .json of GEMINI_SLICE_BYTES or more (its size at the stat) is read async and scanned in slices, never as one block. */
async function parseGeminiFile(p: string, size: number): Promise<{ sid?: string | undefined; evs: Ev[]; model?: string | undefined }> {
  let sess;
  try {
    sess = size >= GEMINI_SLICE_BYTES && p.endsWith('.json') ? await loadGeminiDocument(await readFile(p)) : loadGeminiSession(readFileSync(p));
  } catch { return { evs: [] }; }
  const evs: Ev[] = [];
  let model: string | undefined;
  for (const raw of sess.messages) {
    const m = raw as { type?: string; model?: string; timestamp?: string; tokens?: Record<string, unknown> };
    if (m.type !== 'gemini') continue;
    if (typeof m.model === 'string' && m.model) model = m.model;
    if (!m.tokens) continue;
    const cached = n(m.tokens.cached);
    const ts = Date.parse(m.timestamp ?? '');
    evs.push({ ts: Number.isFinite(ts) ? ts : 0, input: Math.max(0, n(m.tokens.input) - cached), cacheCreation: 0,
      cacheRead: cached, output: n(m.tokens.output) + n(m.tokens.thoughts) });
  }
  return { sid: sess.sessionId, evs, model };
}

async function readGemini(windowMs: number, now: number, env: Record<string, string | undefined>): Promise<CliSessionUsage[]> {
  const tmp = env.CAPTAIN_MEMO_CAPTURE_GEMINI_DIR ?? join(homedir(), '.gemini', 'tmp');
  let slugToPath = new Map<string, string>();
  try {
    const pj = JSON.parse(readFileSync(join(tmp, '..', 'projects.json'), 'utf8')) as { projects?: Record<string, string> };
    slugToPath = new Map(Object.entries(pj.projects ?? {}).map(([p, slug]) => [slug, p]));
  } catch { /* none: older CLI */ }
  let projects: string[];
  try { projects = readdirSync(tmp); } catch { return []; }
  // One session can span several files (a resume writes a new one with the same sessionId): merged per session.
  const bySid = new Map<string, { evs: Ev[]; last: number; cwd?: string | undefined; model?: string | undefined; modelAt: number }>();
  for (const proj of projects) {
    const chats = join(tmp, proj, 'chats');
    let names: string[];
    try { names = readdirSync(chats); } catch { continue; }
    for (const name of names) {
      if (!name.startsWith('session-') || !(name.endsWith('.json') || name.endsWith('.jsonl'))) continue;
      if (name.endsWith('.json') && names.includes(name + 'l')) continue;   // the .jsonl sibling is the live one
      const p = join(chats, name);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (now - st.mtimeMs > windowMs) continue;
      const sig = `${st.mtimeMs}:${st.size}`;
      let hit = GEMINI.get(p);
      const stale = !hit || (hit.sig !== sig && (st.size < GEMINI_BIG_BYTES || now - hit.parsedAt >= GEMINI_BIG_REPARSE_MS));
      if (stale) {
        hit = { sig, parsedAt: now, seenMs: now, ...await parseGeminiFile(p, st.size) };   // unreadable caches as empty: no retry every poll
        GEMINI.set(p, hit);
      }
      hit!.seenMs = now;
      await tick();
      let cwd = slugToPath.get(proj);
      if (!cwd) { try { cwd = readFileSync(join(tmp, proj, '.project_root'), 'utf8').trim() || undefined; } catch { /* hash folder */ } }
      const sid = hit!.sid ?? basename(name).replace(/\.jsonl?$/, '');
      const acc = bySid.get(sid) ?? { evs: [], last: 0, modelAt: -1 };
      acc.evs.push(...hit!.evs);
      if (st.mtimeMs > acc.modelAt && hit!.model) { acc.model = hit!.model; acc.modelAt = st.mtimeMs; }   // the newest file's model
      acc.last = Math.max(acc.last, st.mtimeMs);
      acc.cwd ??= cwd;
      bySid.set(sid, acc);
    }
  }
  for (const [k, v] of GEMINI) if (now - v.seenMs > CLI_IDLE_MS) GEMINI.delete(k);   // unlisted for CLI_IDLE_MS: forget it
  return [...bySid].map(([sid, a]) => row('gemini', sid, a.evs, a.last, windowMs, now, { cwd: a.cwd, model: a.model }));
}

/** Calls run one at a time: the readers yield between files and pieces, and two overlapping calls would interleave on one
 *  file's offset and count its events twice. */
let chain: Promise<unknown> = Promise.resolve();

/** Rows for every non-Claude CLI session active within the window, newest first. Never throws: a CLI whose store is
 *  missing or unreadable contributes nothing. */
export async function readCliSessionUsage(windowMs = 30 * 60_000, now = Date.now(), env: Record<string, string | undefined> = process.env): Promise<CliSessionUsage[]> {
  // A worker that owns no host sessions (a gateway device worker: same user, same HOME as the operator's captain) sets
  // this, or it would report the operator's Codex/opencode/Gemini sessions under its own captain id.
  if (env.CAPTAIN_MEMO_CLI_SESSION_ROWS === '0') return [];
  const run = chain.then(async () => {
    const out: CliSessionUsage[] = [];
    for (const read of [readCodex, readOpencode, readGemini]) {
      try { out.push(...await read(windowMs, now, env)); } catch { /* one CLI's failure never hides the others */ }
    }
    return out.sort((a, b) => b.last_activity_epoch_ms - a.last_activity_epoch_ms);
  });
  chain = run.catch(() => {});
  return run;
}

export function _resetCliUsageCache(): void { CODEX.clear(); OPENCODE.clear(); GEMINI.clear(); }
/** Test only: how many accumulators each reader holds. */
export function _cliAccCount(): { codex: number; opencode: number; gemini: number } {
  return { codex: CODEX.size, opencode: OPENCODE.size, gemini: GEMINI.size };
}
