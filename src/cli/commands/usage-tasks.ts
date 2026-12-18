// `captain-memo usage tasks` — tokens per FINISHED task, so similar tasks can be compared week over week (12 Dec 2026).
// Per-hour spend is useless for that (the work differs hour to hour); a unit of work is either a closed homework (the
// claiming session's tokens from todo_claim to todo_done) or a landed commit (the session's tokens from its previous commit,
// or its start, to this one). Read-only: Claude Code transcripts of every account, `git log/show` on the repos the commits
// landed in, and GET /homework/list for the homework topics. No worker change, no state written.
import { closeSync, openSync, readdirSync, readSync, statSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { claudeAccountDirs } from '../../shared/claude-accounts.ts';
import { modelKey } from '../../worker/native-session-usage.ts';
import { workerGetOptional } from '../client.ts';

// LIST PRICES, USD per million tokens: [input, output, cache read]. Cache writes are priced off input: 1.25x for the 5-minute
// TTL, 2x for the 1-hour TTL. Fast mode (usage.speed === 'fast') is 2x both ways on every model that has it.
// Source: the claude-api skill (bundled 2.1.341; its model table "cached: 2026-11-03", shared/models.md and
// shared/prompt-caching.md § Economics), read 12 Dec 2026. Keyed by model id without a date suffix.
// ponytail: Haiku 5.5's >100K-prompt tier ($0.50/$2.50) is not modelled; its rows are priced at the base tier.
export const PRICES: Record<string, readonly [input: number, output: number, cacheRead: number]> = {
  'claude-fable-5-2': [8, 40, 0.20], 'claude-mythos-5-2': [8, 40, 0.20],
  'claude-fable-5-1': [10, 50, 0.25], 'claude-mythos-5-1': [10, 50, 0.25],
  'claude-fable-5': [10, 50, 1.00],
  'claude-opus-5-5': [4, 20, 0.20], 'claude-opus-5': [5, 25, 0.50],
  'claude-opus-4-8': [5, 25, 0.50], 'claude-opus-4-7': [5, 25, 0.50], 'claude-opus-4-6': [5, 25, 0.50],
  'claude-sonnet-5-5': [2, 10, 0.10], 'claude-sonnet-5': [2, 10, 0.20], 'claude-sonnet-4-6': [3, 15, 0.30],
  'claude-haiku-5-5': [0.10, 0.50, 0.01], 'claude-haiku-4-5': [1, 5, 0.10],
};
const CW5_MULT = 1.25, CW1H_MULT = 2;

/** One assistant API response (deduped by message id + request id). */
export interface Turn { t: number; model: string; fast: boolean; input: number; cw5: number; cw1h: number; cacheRead: number; output: number }
interface ToolEvent { sid: string; t: number; tUse: number; cwd?: string; input: Record<string, unknown>; result: string }
export interface Scan {
  turns: Map<string, Turn[]>;            // session id (the parent's, for an agent transcript) -> its turns and its agents'
  account: Map<string, string>;          // session id -> account dir name
  claims: ToolEvent[]; dones: ToolEvent[]; commits: ToolEvent[];
  files: number; bytes: number;
}
export function emptyScan(): Scan { return { turns: new Map(), account: new Map(), claims: [], dones: [], commits: [], files: 0, bytes: 0 }; }

const K_USAGE = Buffer.from('"usage"'), K_ASSIST = Buffer.from('"type":"assistant"'), K_RESULT = Buffer.from('"tool_use_id"');
const K_CLAIM = Buffer.from('__todo_claim"'), K_DONE = Buffer.from('__todo_done"'), K_COMMIT = Buffer.from('git commit');
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGENT_FILE_RE = /^agent-[0-9a-f]+\.jsonl$/i;
const CHUNK = 8 << 20;

function num(v: unknown): number { return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0; }

type Rec = { type?: string | undefined; timestamp?: string | undefined; sessionId?: string | undefined; cwd?: string; requestId?: string;
  message?: { id?: string | undefined; model?: string | undefined; usage?: Record<string, unknown>; content?: unknown } };

/** The string value of `"key":"` at or after `from` in `s`, or undefined. Ids, models and stamps carry no escapes. */
function strAt(s: string, key: string, from: number): string | undefined {
  const k = `"${key}":"`;
  const i = s.indexOf(k, from);
  if (i < 0) return undefined;
  const j = s.indexOf('"', i + k.length);
  return j < 0 ? undefined : s.slice(i + k.length, j);
}

/** An assistant line without a full JSON.parse: inside `message` the model and id come before the content and usage after it,
 *  and the record's own fields (type, timestamp, requestId, sessionId) sit before `message` or after usage, so each is
 *  found by position and only the small usage object is parsed. A tool call's input can hold any key, so this is used only on lines without a tool call of interest,
 *  and anything off-shape returns null for the full parse. MEASURED 12 Dec 2026, 0.84 GB / 394 transcripts, warm cache:
 *  the full parse of every "usage" line cost 3.7 s (decode 1.2 + parse 2.5) of a 12.7 s scan. */
export function lightParse(line: Buffer): Rec | null {
  // The content between message's head and usage is the bulk of the line: decode only the head and the last 16 KB.
  if (line.length > 40_000) return lightParseStr(line.toString('latin1', 0, 4096) + '\u0000' + line.toString('latin1', line.length - 16_384));
  return lightParseStr(line.toString('latin1'));
}
function lightParseStr(s: string): Rec | null {
  const m = s.indexOf('"message":{');
  const u = s.lastIndexOf('"usage":{');
  if (m < 0 || u < m) return null;
  let depth = 0, end = -1;
  for (let i = u + 8; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 123) depth++;
    else if (c === 125 && --depth === 0) { end = i + 1; break; }
    else if (c === 34) { const q = s.indexOf('"', i + 1); if (q < 0) return null; i = q; }   // keys and enum strings: no escapes
  }
  if (end < 0) return null;
  // A record field sits before "message" (agent records write type/timestamp first) or after it (session records, from their
  // requestId on: message's own objects after usage, context_management and the like, carry a "type" of their own).
  const r = s.indexOf('"requestId":"', end);
  const after = r < 0 ? end : r;
  const field = (key: string): string | undefined => { const v = strAt(s, key, 0); return v !== undefined && s.indexOf(`"${key}":"`) < m ? v : strAt(s, key, after); };
  const type = field('type');
  if (type !== 'assistant') return type === undefined ? null : { type };
  let usage: Record<string, unknown>;
  try { usage = JSON.parse(s.slice(u + 8, end)); } catch { return null; }
  // No cwd: only a tool call of interest needs it, and those lines take the full parse.
  const requestId = field('requestId');
  return { type, timestamp: field('timestamp'), sessionId: field('sessionId'), ...(requestId !== undefined ? { requestId } : {}),
    message: { model: strAt(s, 'model', m), id: strAt(s, 'id', m), usage } };
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string') ? (c as { text: string }).text : '').join('\n');
  return '';
}

/** Read one transcript into `scan`. Only lines that can matter are parsed: an assistant line with "usage" (a turn, maybe a
 *  tool call), and a tool_result line while one of OUR tool calls in this file still waits for its result. `seen` dedupes
 *  turns across files (streaming repeats a message's usage on each of its content-block lines; a resumed session copies). */
export function scanFile(path: string, fileSid: string, account: string, sinceMs: number, scan: Scan, seen: Set<string>): void {
  const pending = new Map<string, { kind: 'claim' | 'done' | 'commit'; ev: ToolEvent }>();
  const onLine = (line: Buffer): void => {
    const assistant = line.includes(K_ASSIST) && line.includes(K_USAGE);
    let waitHit = false;
    if (!assistant) {
      if (pending.size === 0 || !line.includes(K_RESULT)) return;
      for (const id of pending.keys()) if (line.includes(id)) { waitHit = true; break; }
      if (!waitHit) return;
    }
    let d: Rec | null = null;
    if (!waitHit && !line.includes(K_CLAIM) && !line.includes(K_DONE) && !line.includes(K_COMMIT)) d = lightParse(line);
    if (!d) { try { d = JSON.parse(line.toString('utf8')) as Rec; } catch { return; } }
    const t = Date.parse(d.timestamp ?? '');
    if (!Number.isFinite(t)) return;
    const sid = d.sessionId && SESSION_ID_RE.test(d.sessionId) ? d.sessionId : fileSid;
    const content = Array.isArray(d.message?.content) ? d.message!.content as Array<Record<string, unknown>> : [];
    if (d.type === 'assistant') {
      const u = d.message?.usage;
      const key = `${d.message?.id ?? ''}\n${d.requestId ?? ''}`;
      if (u && t >= sinceMs && (key === '\n' || !seen.has(key))) {
        if (key !== '\n') seen.add(key);
        const cc = (u.cache_creation ?? {}) as Record<string, unknown>;
        const cwTotal = num(u.cache_creation_input_tokens);
        const cw1h = Math.min(num(cc.ephemeral_1h_input_tokens), cwTotal);
        const turn: Turn = { t, model: modelKey(d.message?.model), fast: u.speed === 'fast', input: num(u.input_tokens),
          cw5: cwTotal - cw1h, cw1h, cacheRead: num(u.cache_read_input_tokens), output: num(u.output_tokens) };
        if (turn.input + turn.cw5 + turn.cw1h + turn.cacheRead + turn.output > 0) {
          let arr = scan.turns.get(sid);
          if (!arr) { arr = []; scan.turns.set(sid, arr); }
          arr.push(turn);
          if (!scan.account.has(sid)) scan.account.set(sid, account);
        }
      }
      if (!(line.includes(K_CLAIM) || line.includes(K_DONE) || line.includes(K_COMMIT))) return;
      for (const c of content) {
        if (c.type !== 'tool_use' || typeof c.id !== 'string' || typeof c.name !== 'string') continue;
        const input = (c.input && typeof c.input === 'object' ? c.input : {}) as Record<string, unknown>;
        const kind = c.name.endsWith('__todo_claim') ? 'claim' : c.name.endsWith('__todo_done') ? 'done'
          : (c.name === 'Bash' && typeof input.command === 'string' && /\bgit\b[^\n|;&]*\bcommit\b/.test(input.command)) ? 'commit' : undefined;
        if (kind) pending.set(c.id, { kind, ev: { sid, t, tUse: t, ...(d.cwd ? { cwd: d.cwd } : {}), input, result: '' } });
      }
      return;
    }
    for (const c of content) {
      if (c.type !== 'tool_result' || typeof c.tool_use_id !== 'string') continue;
      const p = pending.get(c.tool_use_id);
      if (!p) continue;
      pending.delete(c.tool_use_id);
      if (c.is_error === true || t < sinceMs) continue;
      p.ev.t = t;
      p.ev.result = resultText(c.content);
      if (p.kind !== 'commit' && /^\s*(Error\b|\{\s*"error")/.test(p.ev.result)) continue;   // a refused claim/done
      (p.kind === 'claim' ? scan.claims : p.kind === 'done' ? scan.dones : scan.commits).push(p.ev);
    }
  };
  const nextHit = (data: Buffer, from: number): number => {
    let best = data.indexOf(K_USAGE, from);
    for (const id of pending.keys()) { const h = data.indexOf(id, from); if (h >= 0 && (best < 0 || h < best)) best = h; }
    return best;
  };
  let fd: number;
  try { fd = openSync(path, 'r'); } catch { return; }
  scan.files++;
  try {
    // One buffer per file, refilled behind the unfinished last line (copyWithin), doubled only for a line longer than it.
    // Measured 12 Dec 2026 (0.84 GB, 394 transcripts): a fresh buffer per read plus Buffer.concat of the tail cost 2.6 s.
    let buf = Buffer.allocUnsafe(CHUNK), filled = 0;
    for (;;) {
      if (filled === buf.length) { const big = Buffer.allocUnsafe(buf.length * 2); buf.copy(big, 0, 0, filled); buf = big; }
      const n = readSync(fd, buf, filled, buf.length - filled, null);
      if (n <= 0) break;
      scan.bytes += n;
      const data = buf.subarray(0, filled + n);
      const end = data.lastIndexOf(10);
      if (end < 0) { filled += n; continue; }
      // Jump from hit to hit instead of walking every line: only a line holding "usage" or the id of a tool call still waiting
      // for its result can matter, and three quarters of the bytes hold neither.
      for (let pos = 0, h: number; (h = nextHit(data, pos)) >= 0 && h < end;) {
        const nl = data.indexOf(10, h);
        let st = h;
        while (st > pos && data[st - 1] !== 10) st--;   // by hand: no backward search over the whole buffer
        onLine(data.subarray(st, nl));
        pos = nl + 1;
      }
      filled = data.length - end - 1;
      buf.copyWithin(0, end + 1, data.length);
    }
    const carry = buf.subarray(0, filled);
    if (carry.length) onLine(carry);
  } catch { /* unreadable mid-way: keep what was read */ } finally { closeSync(fd); }
}

function walkAgents(dir: string, sid: string, account: string, sinceMs: number, minMtime: number, scan: Scan, seen: Set<string>): void {
  let ents: Dirent[];
  try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { walkAgents(p, sid, account, sinceMs, minMtime, scan, seen); continue; }   // workflows/<wf>/
    if (!AGENT_FILE_RE.test(e.name)) continue;
    try { if (statSync(p).mtimeMs < minMtime) continue; } catch { continue; }
    scanFile(p, sid, account, sinceMs, scan, seen);
  }
}

/** Every transcript of every Claude account modified since `sinceMs` minus a day: sessions, their subagents, their workflows.
 *  MEASURED 12 Dec 2026, this host, bun 1.4.2, `--since 14d`: 2,531 transcripts, 7.80 GB, scan 127 s (whole command 194 s wall,
 *  the rest is git), on a host also running two workers. Where a scan's time goes (0.84 GB subset, warm cache, CPU profile):
 *  Buffer#indexOf for the hits ~3 s, readSync ~2 s, decoding ~2 s, JSON.parse ~1 s. A JS byte loop was 2x slower than
 *  Buffer#indexOf and a decoded string search 5x. Before the hit-to-hit walk, the light parse and the reused buffer, 168 s. */
export function scanTranscripts(sinceMs: number, roots = claudeAccountDirs().map((a) => ({ account: a.account, dir: join(a.dir, 'projects') }))): Scan {
  const scan = emptyScan(), seen = new Set<string>();
  const minMtime = sinceMs - 86_400_000;
  for (const root of roots) {
    let projects: Dirent[];
    try { projects = readdirSync(root.dir, { withFileTypes: true }); } catch { continue; }
    for (const pr of projects) {
      if (!pr.isDirectory()) continue;
      const pdir = join(root.dir, pr.name);
      let ents: Dirent[];
      try { ents = readdirSync(pdir, { withFileTypes: true }); } catch { continue; }
      for (const e of ents) {
        if (e.isFile() && e.name.endsWith('.jsonl') && SESSION_ID_RE.test(e.name.slice(0, -6))) {
          const p = join(pdir, e.name);
          try { if (statSync(p).mtimeMs < minMtime) continue; } catch { continue; }
          scanFile(p, e.name.slice(0, -6), root.account, sinceMs, scan, seen);
        } else if (e.isDirectory() && SESSION_ID_RE.test(e.name)) {
          walkAgents(join(pdir, e.name, 'subagents'), e.name, root.account, sinceMs, minMtime, scan, seen);
        }
      }
    }
  }
  for (const arr of scan.turns.values()) arr.sort((a, b) => a.t - b.t);
  return scan;
}

// ---------------------------------------------------------------------------------------------------------------- units

export type Size = 'S' | 'M' | 'L' | '-';
export interface Unit {
  type: 'commit' | 'homework'; at: number; start: number; account: string; session: string; kind: string; size: Size;
  ref: string; tokens: { input: number; cache_write: number; cache_read: number; output: number }; cost: number | null;
  unknownModels: string[];
  /** A commit: found by the sha in its output, or by the time window (a quiet `git commit -q`). */
  via?: 'sha' | 'window';
  /** A homework whose window overlaps another homework's in the same session (claimed and closed together). */
  overlapping?: boolean;
  /** The window spans more than LONG_WINDOW_MS of wall time: listed, but left out of the medians and p75. */
  long?: boolean;
}
/** What git says about a sha in a repo: full hash, committer time (ms), subject, changed lines (the S/M/L count). */
export interface CommitInfo { hash: string; ctMs: number; subject: string; lines: number }
export interface CommitLookup {
  bySha(repo: string, sha: string): CommitInfo | null;
  /** Commits reachable from the repo's HEAD whose committer time is in [fromMs, toMs]. */
  between(repo: string, fromMs: number, toMs: number): CommitInfo[];
}

export function sizeOf(lines: number): Size { return lines <= 50 ? 'S' : lines <= 400 ? 'M' : 'L'; }

const KINDS = new Set(['release', 'feat', 'fix', 'docs', 'chore', 'refactor', 'test']);
export function commitKind(subject: string): string {
  const m = /^([a-z]+)(\([^)]*\))?!?:/i.exec(subject.trim());
  const k = m?.[1]!.toLowerCase();
  return k && KINDS.has(k) ? k : 'other';
}

/** Lines that count toward size: not the bundled plugin (plugin/dist/**) and not lockfiles. */
const SIZE_EXCLUDE_RE = /(^|\/)plugin\/dist\/|(^|\/)(bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|composer\.lock|Cargo\.lock|Gemfile\.lock|poetry\.lock|go\.sum)$/;
export function numstatLines(numstat: string): number {
  let n = 0;
  for (const l of numstat.split('\n')) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(l);
    if (!m || SIZE_EXCLUDE_RE.test(m[3]!)) continue;
    n += (m[1] === '-' ? 0 : +m[1]!) + (m[2] === '-' ? 0 : +m[2]!);
  }
  return n;
}

// The repos git runs in come from transcript text, not from the user's choice, and a repo's own .git/config can name programs
// that even read-only commands run: log.showSignature + gpg.program on a signed commit (proved on git 2.47 by the test),
// diff.external / textconv drivers, core.fsmonitor, a lazy fetch in a partial clone (proved too). Command-line -c and the env
// win over it. Known limit: with no lazy fetch, a commit whose parent blob or tree a blobless/treeless clone lacks is not found.
// A bare repo is allowed: worktree hubs are bare, and the overrides above cover its config as they cover any .git/config.
const SAFE_GIT = ['-c', 'log.showSignature=false', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];
const NO_EXEC = ['--no-show-signature', '--no-ext-diff', '--no-textconv'];   // for log and show
function git(repo: string, args: string[]): string | null {
  const r = Bun.spawnSync(['git', ...SAFE_GIT, '-C', repo, ...args], { stdout: 'pipe', stderr: 'ignore', timeout: 15_000,
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '' } });
  return r.exitCode === 0 ? r.stdout.toString() : null;
}
const lookupCache = new Map<string, CommitInfo | null>();
function infoOf(repo: string, rev: string): CommitInfo | null {
  const key = `${repo}\n${rev}`;
  if (lookupCache.has(key)) return lookupCache.get(key)!;
  let info: CommitInfo | null = null;
  if (git(repo, ['cat-file', '-e', `${rev}^{commit}`]) !== null) {
    const head = git(repo, ['log', ...NO_EXEC, '-1', '--format=%H%x00%ct%x00%s', `${rev}^{commit}`, '--']);
    const [hash, ct, subject] = (head ?? '').trim().split('\0');
    const ns = hash ? git(repo, ['show', ...NO_EXEC, '--numstat', '--format=', hash]) : null;
    if (hash && ct && ns !== null) info = { hash, ctMs: +ct * 1000, subject: subject ?? '', lines: numstatLines(ns) };
  }
  lookupCache.set(key, info);
  return info;
}
export const gitLookup: CommitLookup = {
  bySha: infoOf,
  between(repo, fromMs, toMs) {
    const out = git(repo, ['log', ...NO_EXEC, 'HEAD', `--since=@${Math.floor(fromMs / 1000)}`, `--until=@${Math.ceil(toMs / 1000)}`, '--format=%H']);
    return (out ?? '').split('\n').filter(Boolean).map((h) => infoOf(repo, h)).filter((i): i is CommitInfo => i !== null);
  },
};

/** The repos a commit command ran in: for each `git … commit` in it, the dir in effect there (the session's cwd, moved by each
 *  `cd` before it, then by the commit's own `-C`s), then the cwd. A `cd` after the commit, or inside its message, is not asked.
 *  A commit in a form COMMIT_RE does not read (`timeout -k 5 60 git commit`, `xargs git commit`) still gets the dir in effect at
 *  the first segment that names git and commit, so an earlier `cd` is never lost; git verifies the sha there. */
const ARG = String.raw`(?:"[^"]*"|'[^']*'|\\.|[^\s"'\\])+`;   // one shell word
// No two quantifiers here may take the same character: `[<>]&?\S*` (both take '&') backtracked 2^n on n redirects behind an
// open quote (shellSegments then keeps the '&'s); 24 took 2.7 s. CD_MAX caps what a cd is tried on all the same.
const CD_RE = new RegExp(String.raw`^cd\s+(${ARG})(?:\s+\d*[<>]\S*)*$`);
const CD_MAX = 4096;
const SH_C_RE = /^(?:ba|z)?sh\s+-[^\Wc]*c\w*\s+('[^']*'|"[^"]*")$/;
const COMMIT_RE = new RegExp(String.raw`^(?:(?:then|else|elif|do|!|\{|time|command|exec|nohup|sudo|env|timeout\s+\S+|\w+=(?:${ARG})?)\s+)*`
  + String.raw`git((?:\s+(?:-C\s+(?:${ARG})|-c\s+(?:${ARG})|--[\w-]+(?:=\S+)?))*)\s+commit\b`);
export function candidateRepos(command: string, cwd: string | undefined): string[] {
  const out: string[] = [];
  let loose: string | undefined;
  const at = (base: string | undefined, p: string): string => {
    const q = p.replace(/"([^"]*)"|'([^']*)'|\\(.)/g, (_, a, b, c) => a ?? b ?? c).replace(/^~(?=\/|$)/, homedir());
    return isAbsolute(q) ? q : resolve(base ?? homedir(), q);
  };
  const walk = (cmd: string, dir: string | undefined): void => {
    for (const seg of shellSegments(cmd.replace(/\\\r?\n/g, ' '))) {
      const s = seg.trim();
      const cd = s.length <= CD_MAX ? CD_RE.exec(s) : null;
      if (cd) { dir = at(dir, cd[1]!); continue; }
      const sh = SH_C_RE.exec(s);
      if (sh) { walk(sh[1]!.slice(1, -1), dir); continue; }
      const m = COMMIT_RE.exec(s);
      if (!m) { if (/\bgit\b.*\bcommit\b/.test(s)) loose ??= dir; continue; }
      let d = dir;
      for (const c of m[1]!.matchAll(new RegExp(String.raw`-C\s+(${ARG})`, 'g'))) d = at(d, c[1]!);
      if (d) out.push(d);
    }
  };
  walk(command, cwd);
  if (!out.length && loose) out.push(loose);
  // Then the session's cwd: a commit made in a linked worktree that is gone since is still found from the main checkout
  // (a shared object store; 37 of 41 commits that 14 days of transcripts lost without it, 18 Dec 2026).
  if (cwd) out.push(cwd);
  return [...new Set(out)];
}

/** A command split at ; & | ( ) and newlines outside quotes.
 *  ponytail: no heredoc or $( ) nesting, so a `"` inside a heredoc message can misplace a later cd or commit, and a subshell's
 *  cd leaks past its `)`. git() is hardened for any dir; this only narrows which dirs get asked. */
function shellSegments(command: string): string[] {
  const out: string[] = [];
  let cur = '', q = '';
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === '\\' && q !== "'") { cur += c + (command[++i] ?? ''); continue; }
    if (q) { if (c === q) q = ''; } else if (c === '"' || c === "'") q = c;
    else if (';&|()\n'.includes(c)) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}

/** Shas a commit's output names: git's own `[branch sha] subject` line, and a bare `<sha> <subject>` line (a `-q` commit
 *  followed by `git log --oneline -1`, Kalin's usual form; also `<sha>\trefs/...` from a push). Verified by the caller. */
export function shasInResult(text: string): string[] {
  const out: string[] = [];
  for (const l of text.split('\n')) {
    const m = /^\[[^\]\n]*?\s([0-9a-f]{7,40})\]\s/.exec(l) ?? /^([0-9a-f]{7,40})\s/.exec(l);
    if (m) out.push(m[1]!);
  }
  return out;
}

export function priceTurn(turn: Turn): number | null {
  const p = PRICES[turn.model.replace(/-\d{8}$/, '')];
  if (!p) return null;
  const [inp, out, cr] = p;
  const usd = (turn.input * inp + turn.cw5 * inp * CW5_MULT + turn.cw1h * inp * CW1H_MULT + turn.cacheRead * cr + turn.output * out) / 1e6;
  return turn.fast ? usd * 2 : usd;
}

/** Sum a session's turns in (start, end]. */
export function windowTotals(turns: readonly Turn[], start: number, end: number): Pick<Unit, 'tokens' | 'cost' | 'unknownModels'> {
  const tokens = { input: 0, cache_write: 0, cache_read: 0, output: 0 };
  let cost: number | null = 0;
  const unknown = new Set<string>();
  for (const t of turns) {
    if (t.t <= start || t.t > end) continue;
    tokens.input += t.input; tokens.cache_write += t.cw5 + t.cw1h; tokens.cache_read += t.cacheRead; tokens.output += t.output;
    const c = priceTurn(t);
    if (c === null) { unknown.add(t.model); cost = null; } else if (cost !== null) cost += c;
  }
  return { tokens, cost, unknownModels: [...unknown] };
}

export interface Skipped { commit_no_sha: number; commit_unverified: number; commit_duplicate: number; homework_no_claim: number; homework_dropped: number; zero_tokens: number }
/** Counted units that need a caveat when read. */
export interface Notes { commit_by_sha: number; commit_by_window: number; homework_cross_session: number; homework_overlapping: number }

// A commit's committer time must fall inside its tool call (with slack for clock and hook time): a `git log` printed after a
// commit lists older commits too, and those are not this call's work.
const COMMIT_SLACK_MS = 120_000, QUIET_SLACK_MS = 5_000;
// A window longer than this is a long-lived session's idle-and-chat time, not one task's cost: one such unit alone can move
// its group's p75. Such units are listed (`long` in --units) and counted per group, but left out of the medians and p75.
export const LONG_WINDOW_MS = 6 * 3_600_000;

export function buildUnits(scan: Scan, lookup: CommitLookup, topics: ReadonlyMap<string, string[]>): { units: Unit[]; skipped: Skipped; notes: Notes } {
  let units: Unit[] = [];
  const skipped: Skipped = { commit_no_sha: 0, commit_unverified: 0, commit_duplicate: 0, homework_no_claim: 0, homework_dropped: 0, zero_tokens: 0 };
  const notes: Notes = { commit_by_sha: 0, commit_by_window: 0, homework_cross_session: 0, homework_overlapping: 0 };
  const turnsOf = (sid: string): Turn[] => scan.turns.get(sid) ?? [];
  // Landed commits, per session in order: each window runs from the session's previous commit (or its first turn).
  const seenHash = new Set<string>();
  const bySession = new Map<string, Array<{ ev: ToolEvent; found: CommitInfo[]; via: 'sha' | 'window' }>>();
  for (const ev of [...scan.commits].sort((a, b) => a.t - b.t)) {
    const repos = candidateRepos(String(ev.input.command ?? ''), ev.cwd);
    const found: CommitInfo[] = [];
    let unverified = 0;
    for (const sha of shasInResult(ev.result)) {
      const info = repos.map((r) => lookup.bySha(r, sha)).find((i) => i && i.ctMs >= ev.tUse - COMMIT_SLACK_MS && i.ctMs <= ev.t + COMMIT_SLACK_MS);
      if (!info) { unverified++; continue; }
      if (seenHash.has(info.hash)) { skipped.commit_duplicate++; continue; }
      seenHash.add(info.hash);
      found.push(info);
    }
    // No sha verified from the output (a `git commit -q` prints nothing): the commits that landed on the repo's HEAD while this
    // call ran. A tight window, since without a sha nothing else ties a commit to this call.
    const via = found.length ? 'sha' : 'window';
    if (!found.length) {
      for (const r of repos) {
        for (const info of lookup.between(r, ev.tUse - QUIET_SLACK_MS, ev.t + QUIET_SLACK_MS)) {
          if (seenHash.has(info.hash)) continue;
          seenHash.add(info.hash);
          found.push(info);
        }
        if (found.length) break;
      }
      if (!found.length) { if (unverified) skipped.commit_unverified++; else skipped.commit_no_sha++; }   // failed, nothing to commit, or the repo is gone
    }
    if (!found.length) continue;
    // One unit per commit CALL: a call that lands several commits (a loop, two repos) has one window, so they are one task.
    let arr = bySession.get(ev.sid);
    if (!arr) { arr = []; bySession.set(ev.sid, arr); }
    arr.push({ ev, found, via });
  }
  for (const [sid, list] of bySession) {
    const turns = turnsOf(sid);
    let prev = turns.length ? turns[0]!.t - 1 : -Infinity;
    for (const { ev, found, via } of list) {
      units.push({ type: 'commit', at: ev.t, start: prev, account: scan.account.get(sid) ?? '?', session: sid, kind: commitKind(found[0]!.subject),
        size: sizeOf(found.reduce((n, i) => n + i.lines, 0)), ref: found[0]!.hash.slice(0, 10) + (found.length > 1 ? `+${found.length - 1}` : ''), via,
        ...windowTotals(turns, prev, ev.t) });
      prev = ev.t;
    }
  }
  // Closed homework: the latest claim of the same id before the done.
  const claims = [...scan.claims].sort((a, b) => a.t - b.t);
  for (const done of scan.dones) {
    const id = String(done.input.id ?? '');
    if (done.input.dropped === true) { skipped.homework_dropped++; continue; }
    const claim = claims.filter((c) => String(c.input.id ?? '') === id && c.t <= done.t).pop();
    if (!claim) { skipped.homework_no_claim++; continue; }
    if (claim.sid !== done.sid) notes.homework_cross_session++;   // counted, measured in the done-session from the claim on
    const t = topics.get(id);
    units.push({ type: 'homework', at: done.t, start: claim.t, account: scan.account.get(done.sid) ?? '?', session: done.sid,
      kind: t?.length ? `hw:${t[0]}` : 'homework', size: '-', ref: `#${id}`, ...windowTotals(turnsOf(done.sid), claim.t, done.t) });
  }
  // A window with no turns in it (a claim closed at once, a commit right after the previous one) is not a task's cost.
  units = units.filter((u) => (u.tokens.input + u.tokens.cache_write + u.tokens.cache_read + u.tokens.output > 0) || !++skipped.zero_tokens);
  // A session that claims several items and closes them together gives each the same window: the tokens count once per item.
  const hw = units.filter((u) => u.type === 'homework');
  for (const u of hw) if (hw.some((o) => o !== u && o.session === u.session && o.start < u.at && u.start < o.at)) { u.overlapping = true; notes.homework_overlapping++; }
  for (const u of units) if (u.at - u.start > LONG_WINDOW_MS) u.long = true;
  for (const u of units) if (u.via) notes[u.via === 'sha' ? 'commit_by_sha' : 'commit_by_window']++;
  units.sort((a, b) => a.at - b.at);
  return { units, skipped, notes };
}

// ---------------------------------------------------------------------------------------------------------------- report

export const LOW_N = 3;
export interface GroupStats { n: number; long: number; lowN: boolean; costN: number; medCost: number | null; p75Cost: number | null;
  med: { input: number; cache_write: number; cache_read: number; output: number } }
export interface Group { kind: string; size: Size; before: GroupStats | null; after: GroupStats | null }

/** Nearest-rank percentile of a sorted array. */
function pct(sorted: readonly number[], p: number): number { return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!; }

export function groupStats(all: readonly Unit[]): GroupStats | null {
  if (!all.length) return null;
  const units = all.filter((u) => !u.long);
  const long = all.length - units.length;
  if (!units.length) return { n: 0, long, lowN: true, costN: 0, medCost: null, p75Cost: null, med: { input: 0, cache_write: 0, cache_read: 0, output: 0 } };
  const costs = units.map((u) => u.cost).filter((c): c is number => c !== null).sort((a, b) => a - b);
  const med = (k: keyof Unit['tokens']): number => pct(units.map((u) => u.tokens[k]).sort((a, b) => a - b), 0.5);
  return { n: units.length, long, lowN: units.length < LOW_N, costN: costs.length, medCost: costs.length ? pct(costs, 0.5) : null,
    p75Cost: costs.length ? pct(costs, 0.75) : null, med: { input: med('input'), cache_write: med('cache_write'), cache_read: med('cache_read'), output: med('output') } };
}

export function groupUnits(units: readonly Unit[], splitMs: number): Group[] {
  const keys = new Map<string, { kind: string; size: Size; b: Unit[]; a: Unit[] }>();
  for (const u of units) {
    const k = `${u.kind}\n${u.size}`;
    let g = keys.get(k);
    if (!g) { g = { kind: u.kind, size: u.size, b: [], a: [] }; keys.set(k, g); }
    (u.at < splitMs ? g.b : g.a).push(u);
  }
  return [...keys.values()].sort((x, y) => x.kind.localeCompare(y.kind) || x.size.localeCompare(y.size))
    .map((g) => ({ kind: g.kind, size: g.size, before: groupStats(g.b), after: groupStats(g.a) }));
}

function tok(n: number): string { return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n)); }
function usd(n: number | null): string { return n === null ? 'n/a' : `$${n.toFixed(2)}`; }
function pad(s: string, w: number, right = false): string { return right ? s.padStart(w) : s.padEnd(w); }

export function renderTable(groups: readonly Group[]): string {
  const cols: Array<[string, number]> = [['kind', 26], ['size', 4], ['period', 6], ['n', 6], ['long', 4], ['med cost', 9], ['p75 cost', 9], ['med in', 7], ['med cw', 7], ['med cr', 7], ['med out', 7]];
  const lines = [cols.map(([h, w], i) => pad(h, w, i >= 3)).join('  ')];
  for (const g of groups) {
    for (const [label, s] of [['before', g.before], ['after', g.after]] as const) {
      if (!s) continue;
      const cells = [g.kind, g.size, label, `${s.n}${s.lowN ? '*' : ''}`, String(s.long), usd(s.medCost), usd(s.p75Cost), tok(s.med.input), tok(s.med.cache_write), tok(s.med.cache_read), tok(s.med.output)];
      lines.push(cells.map((c, i) => pad(c, cols[i]![1], i >= 3)).join('  '));
    }
  }
  return lines.join('\n');
}

function stamp(ms: number): string {
  const d = new Date(ms), p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function renderUnits(units: readonly Unit[]): string {
  const lines = ['when              account     session   kind                        size  ref            cost          in      cw      cr     out'];
  for (const u of units) {
    lines.push([stamp(u.at), pad(u.account, 10), u.session.slice(0, 8), pad(u.kind, 26), pad(u.size, 4), pad(u.ref + (u.via === 'window' ? '~' : u.overlapping ? '=' : ''), 13), pad(usd(u.cost), 8, true), u.long ? 'long' : '    ',
      pad(tok(u.tokens.input), 6, true), pad(tok(u.tokens.cache_write), 6, true), pad(tok(u.tokens.cache_read), 6, true), pad(tok(u.tokens.output), 6, true)].join('  '));
  }
  lines.push(`ref~ = commit found by its time window (quiet commit), ref= = homework sharing its window with another item, long = window over ${LONG_WINDOW_MS / 3_600_000} h (not in the medians)`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------- CLI

export function parseDuration(s: string): number | null {
  const m = /^(\d+(?:\.\d+)?)([dh])$/.exec(s);
  return m ? +m[1]! * (m[2] === 'd' ? 86_400_000 : 3_600_000) : null;
}

async function homeworkTopics(): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const r = await workerGetOptional('/homework/list?status=all', 10_000) as { items?: Array<{ id?: unknown; topics?: unknown }> } | null;
  for (const it of r?.items ?? []) if (it.id !== undefined && Array.isArray(it.topics)) out.set(String(it.id), it.topics.filter((t): t is string => typeof t === 'string'));
  return out;
}

const USAGE = 'usage: captain-memo usage tasks [--since 14d] [--split 2026-12-12T15:00] [--json] [--units]';

export async function usageCommand(args: string[]): Promise<number> {
  if (args[0] !== 'tasks') { console.error(USAGE); return 2; }
  let since = 14 * 86_400_000, split: number | undefined, json = false, list = false;
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--json') json = true;
    else if (a === '--units') list = true;
    else if (a === '--since' && args[i + 1]) { const d = parseDuration(args[++i]!); if (d === null) { console.error(USAGE); return 2; } since = d; }
    else if (a === '--split' && args[i + 1]) { const t = Date.parse(args[++i]!); if (!Number.isFinite(t)) { console.error(`bad --split: ${args[i]}`); return 2; } split = t; }
    else { console.error(USAGE); return 2; }
  }
  const now = Date.now();
  const sinceMs = now - since;
  const splitMs = split ?? now - 7 * 86_400_000;
  const t0 = performance.now();
  const scan = scanTranscripts(sinceMs);
  const scanMs = Math.round(performance.now() - t0);
  const { units, skipped, notes } = buildUnits(scan, gitLookup, await homeworkTopics());
  const groups = groupUnits(units, splitMs);
  const unknown = [...new Set(units.flatMap((u) => u.unknownModels))];
  if (json) {
    console.log(JSON.stringify({ since: new Date(sinceMs).toISOString(), split: new Date(splitMs).toISOString(), scan: { files: scan.files, bytes: scan.bytes, ms: scanMs },
      skipped, notes, unknown_models: unknown, groups, ...(list ? { units } : {}) }, null, 2));
    return 0;
  }
  if (list) { console.log(renderUnits(units)); return 0; }
  console.log(`Tokens per finished task since ${stamp(sinceMs)}, split at ${stamp(splitMs)} (before | after). Cost = list-price USD index.`);
  console.log(renderTable(groups));
  console.log(`* n < ${LOW_N}: low n, do not read a trend into it.  n excludes long units (window over ${LONG_WINDOW_MS / 3_600_000} h), counted in 'long'.  cw = cache writes, cr = cache reads.`);
  console.log(`units: ${units.length} (${units.filter((u) => u.type === 'commit').length} commits, ${units.filter((u) => u.type === 'homework').length} homework); skipped: ${Object.entries(skipped).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  console.log(`notes: commits found by the sha in their output ${notes.commit_by_sha}, by the time window of a quiet commit ${notes.commit_by_window}; homework closed in another session than its claim ${notes.homework_cross_session}, homework sharing its window with another item ${notes.homework_overlapping} (their tokens count once per item)`);
  if (unknown.length) console.log(`no list price for: ${unknown.join(', ')} (their units' cost is n/a; tokens are counted)`);
  console.log(`scanned ${scan.files} transcripts, ${(scan.bytes / 1e9).toFixed(2)} GB in ${(scanMs / 1000).toFixed(1)} s`);
  return 0;
}
