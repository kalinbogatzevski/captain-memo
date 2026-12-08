// tests/unit/cli-session-usage.test.ts — Codex, opencode and Gemini session rows, normalised to Claude's meaning.
import { test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync, statSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Database } from 'bun:sqlite';
import { readCliSessionUsage, loadGeminiDocument, _resetCliUsageCache, _cliAccCount } from '../../src/worker/cli-session-usage.ts';
import { loadGeminiSession } from '../../src/worker/capture/gemini-source.ts';

let root: string;
let env: Record<string, string>;
const NOW = Date.now();   // the readers filter by file mtime, which is real time
const at = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString();
const MIN = 60_000, DAY = 24 * 60 * MIN, YEAR = 365 * DAY;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cm-cli-usage-'));
  env = {
    CODEX_HOME: join(root, 'codex'),
    CAPTAIN_MEMO_CAPTURE_OPENCODE_DB: join(root, 'opencode.db'),
    CAPTAIN_MEMO_CAPTURE_GEMINI_DIR: join(root, 'gemini', 'tmp'),
  };
  _resetCliUsageCache();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const CODEX_ID = '01a19306-0000-7000-8000-000000000001';
const tokenCount = (minAgo: number, total: number, last: { input: number; cached: number; output: number }) => JSON.stringify({
  timestamp: at(minAgo), type: 'event_msg',
  payload: { type: 'token_count', info: {
    total_token_usage: { total_tokens: total },
    last_token_usage: { input_tokens: last.input, cached_input_tokens: last.cached, cache_write_input_tokens: 0, output_tokens: last.output },
  } },
}) + '\n';

function writeRollout(lines: string, id = CODEX_ID): string {
  const dir = join(root, 'codex', 'sessions', '2026', '11', '23');
  mkdirSync(dir, { recursive: true });
  const p = join(dir, `rollout-2026-11-23T09-00-00-${id}.jsonl`);
  writeFileSync(p, lines);
  return p;
}

test('codex: cached input leaves fresh input, a repeated total is not counted twice, model and effort are the latest', async () => {
  writeRollout(
    JSON.stringify({ timestamp: at(50), type: 'session_meta', payload: { id: CODEX_ID, cwd: '/work/app' } }) + '\n'
    + JSON.stringify({ timestamp: at(50), type: 'session_meta', payload: { id: 'someone-elses-copy', cwd: '/elsewhere' } }) + '\n'
    + JSON.stringify({ timestamp: at(50), type: 'turn_context', payload: { model: 'gpt-6-sol', effort: 'medium' } }) + '\n'
    + tokenCount(50, 1100, { input: 1000, cached: 600, output: 100 })      // outside a 30-minute window
    + tokenCount(50, 1100, { input: 1000, cached: 600, output: 100 })      // the same call reported again
    + JSON.stringify({ timestamp: at(5), type: 'turn_context', payload: { model: 'gpt-6.1-sol', effort: 'xhigh' } }) + '\n'
    + tokenCount(5, 1350, { input: 200, cached: 50, output: 50 }));
  const [r] = await readCliSessionUsage(30 * 60_000, NOW, env);
  expect(r).toMatchObject({
    cli: 'codex', session_id: CODEX_ID, cwd: '/work/app', model: 'gpt-6.1-sol', effort: 'xhigh',
    input_tokens: 400 + 150, cache_read_tokens: 650, output_tokens: 150,
    window_fresh_tokens: 150, window_cache_read_tokens: 50, window_output_tokens: 50,
  });
});

test('codex: appended lines are read once, a subagent names its parent', async () => {
  const p = writeRollout(
    JSON.stringify({ timestamp: at(3), type: 'session_meta', payload: { id: CODEX_ID, thread_source: 'subagent',
      source: { subagent: { thread_spawn: { parent_thread_id: 'parent-thread' } } } } }) + '\n'
    + tokenCount(3, 110, { input: 100, cached: 0, output: 10 }));
  expect((await readCliSessionUsage(30 * 60_000, NOW, env))[0]).toMatchObject({ parentSessionId: 'parent-thread', input_tokens: 100 });
  appendFileSync(p, tokenCount(2, 220, { input: 100, cached: 0, output: 10 }));
  expect((await readCliSessionUsage(30 * 60_000, NOW, env))[0]).toMatchObject({ input_tokens: 200, output_tokens: 20 });
});

test('opencode: reasoning counts as output, the variant is the effort, provider names the model', async () => {
  const db = new Database(env.CAPTAIN_MEMO_CAPTURE_OPENCODE_DB!);
  db.run('CREATE TABLE session (id TEXT, parent_id TEXT, directory TEXT, model TEXT, time_updated INTEGER)');
  db.run('CREATE TABLE message (id TEXT, session_id TEXT, data TEXT)');
  db.run('INSERT INTO session VALUES (?, NULL, ?, ?, ?)', ['ses_a', '/work/op', JSON.stringify({ id: 'qwen3', providerID: 'ollama', variant: 'high' }), NOW - 60_000]);
  db.run('INSERT INTO session VALUES (?, NULL, ?, ?, ?)', ['ses_old', '/work/op', null, NOW - 3 * 3600_000]);
  db.run('INSERT INTO message VALUES (?, ?, ?)', ['m1', 'ses_a', JSON.stringify({ role: 'user', time: { created: NOW - 70_000 } })]);
  db.run('INSERT INTO message VALUES (?, ?, ?)', ['m2', 'ses_a', JSON.stringify({ role: 'assistant', modelID: 'qwen3', providerID: 'ollama',
    tokens: { input: 73, output: 4, reasoning: 6, cache: { read: 7304, write: 9 } }, time: { created: NOW - 60_000 } })]);
  db.close();
  const rows = await readCliSessionUsage(30 * 60_000, NOW, env);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ cli: 'opencode', session_id: 'ses_a', cwd: '/work/op', model: 'ollama/qwen3', effort: 'high',
    input_tokens: 73, cache_creation_tokens: 9, cache_read_tokens: 7304, output_tokens: 10, window_fresh_tokens: 82 });
});

test('gemini: cached input leaves fresh input, thoughts count as output, the project slug gives the cwd, no effort', async () => {
  const chats = join(root, 'gemini', 'tmp', 'my-proj', 'chats');
  mkdirSync(chats, { recursive: true });
  writeFileSync(join(root, 'gemini', 'projects.json'), JSON.stringify({ projects: { '/work/gem': 'my-proj' } }));
  writeFileSync(join(chats, 'session-2026-11-23T09-50-abcdef12.json'), JSON.stringify({
    sessionId: 'abcdef12-0000-4000-8000-000000000000', projectHash: 'x',
    messages: [
      { type: 'user', content: 'hi', timestamp: at(10) },
      { type: 'gemini', model: 'gemini-3-pro-preview', timestamp: at(9), tokens: { input: 1000, output: 20, cached: 400, thoughts: 30, total: 1050 } },
    ],
  }, null, 2));   // pretty-printed, as the CLI writes .json sessions
  const [r] = await readCliSessionUsage(30 * 60_000, NOW, env);
  expect(r).toMatchObject({ cli: 'gemini', session_id: 'abcdef12-0000-4000-8000-000000000000', cwd: '/work/gem',
    model: 'gemini-3-pro-preview', input_tokens: 600, cache_read_tokens: 400, output_tokens: 50 });
  expect(r!.effort).toBeUndefined();
});

test('no CLI stores at all: nothing, never a throw', async () => {
  expect(await readCliSessionUsage(30 * 60_000, NOW, env)).toEqual([]);
});

test('gemini: a resumed session (a second file, same sessionId) is ONE row with both files\' tokens', async () => {
  const chats = join(root, 'gemini', 'tmp', 'hashdir', 'chats');
  mkdirSync(chats, { recursive: true });
  const sid = '0d0d0d0d-0000-4000-8000-000000000000';
  const file = (model: string, input: number) => JSON.stringify({ sessionId: sid, projectHash: 'x', messages: [
    { type: 'gemini', model, timestamp: at(5), tokens: { input, output: 1, cached: 0, thoughts: 0 } }] }, null, 2);
  writeFileSync(join(chats, 'session-2026-11-23T09-40-0d0d0d0d.json'), file('gemini-a', 100));
  writeFileSync(join(chats, 'session-2026-11-23T09-50-0d0d0d0d.json'), file('gemini-b', 50));
  const rows = await readCliSessionUsage(30 * 60_000, NOW, env);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ session_id: sid, input_tokens: 150, output_tokens: 2 });
  expect(rows[0]!.cwd).toBeUndefined();   // a hash folder names no path
});

test('a worker that owns no host sessions (CAPTAIN_MEMO_CLI_SESSION_ROWS=0) reports none', async () => {
  writeRollout(JSON.stringify({ timestamp: at(1), type: 'session_meta', payload: { id: CODEX_ID } }) + '\n');
  expect(await readCliSessionUsage(30 * 60_000, NOW, env)).toHaveLength(1);
  expect(await readCliSessionUsage(30 * 60_000, NOW, { ...env, CAPTAIN_MEMO_CLI_SESSION_ROWS: '0' })).toEqual([]);
});

test('a 30-minute call does not evict what a 365-day call accumulated, and a listing refreshes the entry', async () => {
  // Besides the recent session in each store, one only the 365-day call lists (2 h old).
  const OLD = '01a19306-0000-7000-8000-000000000002';
  writeRollout(JSON.stringify({ timestamp: at(1), type: 'session_meta', payload: { id: CODEX_ID } }) + '\n');
  const oldRollout = writeRollout(JSON.stringify({ timestamp: at(120), type: 'session_meta', payload: { id: OLD } }) + '\n', OLD);
  const twoHAgo = (NOW - 2 * 3600_000) / 1000;
  utimesSync(oldRollout, twoHAgo, twoHAgo);
  const db = new Database(env.CAPTAIN_MEMO_CAPTURE_OPENCODE_DB!);
  db.run('CREATE TABLE session (id TEXT, parent_id TEXT, directory TEXT, model TEXT, time_updated INTEGER)');
  db.run('CREATE TABLE message (id TEXT, session_id TEXT, data TEXT)');
  db.run('INSERT INTO session VALUES (?, NULL, NULL, NULL, ?)', ['ses_new', NOW - 60_000]);
  db.run('INSERT INTO session VALUES (?, NULL, NULL, NULL, ?)', ['ses_old', NOW - 2 * 3600_000]);
  db.close();
  const chats = join(root, 'gemini', 'tmp', 'p', 'chats');
  mkdirSync(chats, { recursive: true });
  for (const [name, sid] of [['session-2026-11-23T09-50-aaaaaaaa.json', 'aaaaaaaa-0000-4000-8000-000000000000'], ['session-2026-11-23T07-50-bbbbbbbb.json', 'bbbbbbbb-0000-4000-8000-000000000000']] as const) {
    writeFileSync(join(chats, name), JSON.stringify({ sessionId: sid, projectHash: 'x', messages: [] }));
  }
  utimesSync(join(chats, 'session-2026-11-23T07-50-bbbbbbbb.json'), twoHAgo, twoHAgo);

  await readCliSessionUsage(YEAR, NOW, env);
  const before = _cliAccCount();
  expect(before).toEqual({ codex: 2, opencode: 2, gemini: 2 });
  await readCliSessionUsage(30 * MIN, NOW, env);
  expect(_cliAccCount()).toEqual(before);                    // the poll that lists only the recent ones evicts nothing
  await readCliSessionUsage(YEAR, NOW + 15 * MIN, env);      // lists the old ones again: their idle clock restarts here
  await readCliSessionUsage(30 * MIN, NOW + 25 * MIN, env);  // 25 min after the first listing, 10 after the second
  expect(_cliAccCount()).toEqual(before);
  await readCliSessionUsage(30 * MIN, NOW + 36 * MIN, env);  // the old ones idle 21 min; the recent ones were listed at +25
  expect(_cliAccCount()).toEqual({ codex: 1, opencode: 1, gemini: 1 });
});

test('overlapping calls count each event once', async () => {
  // One rollout larger than READ_PIECE (1 MiB) so the two calls meet inside its read loop; a file read in one piece
  // cannot interleave and the test could not fail.
  const N = 10_500;
  const lines = [JSON.stringify({ timestamp: at(9), type: 'session_meta', payload: { id: CODEX_ID } }),
    JSON.stringify({ timestamp: at(9), type: 'turn_context', payload: { model: 'gpt-5.5' } })];
  for (let i = 1; i <= N; i++) lines.push(tokenCount(1, i * 10, { input: 10, cached: 4, output: 3 }).trim());   // a distinct total each: none is a repeat
  const p = writeRollout(lines.join('\n') + '\n');
  expect(statSync(p).size).toBeGreaterThan(2 * (1 << 20));
  // Files only the 365-day call lists (2 h old): it has more to do than the 30-minute call that starts after it.
  const twoHAgo = (NOW - 2 * 3600_000) / 1000;
  for (let i = 3; i <= 5; i++) {
    const id = `01a19306-0000-7000-8000-00000000000${i}`;
    utimesSync(writeRollout(JSON.stringify({ timestamp: at(120), type: 'session_meta', payload: { id } }) + '\n', id), twoHAgo, twoHAgo);
  }
  const done: string[] = [];
  const [year, recent] = await Promise.all([
    readCliSessionUsage(YEAR, NOW, env).then((r) => (done.push('year'), r)),
    readCliSessionUsage(30 * MIN, NOW, env).then((r) => (done.push('recent'), r))]);
  expect(done).toEqual(['year', 'recent']);   // one at a time, in call order: the shorter call does not overtake the longer one
  expect(year.find((r) => r.session_id === CODEX_ID)!).toMatchObject({ input_tokens: N * 6, output_tokens: N * 3, cache_read_tokens: N * 4 });
  expect(recent).toHaveLength(1);
  expect(recent[0]!).toMatchObject({ input_tokens: N * 6, output_tokens: N * 3, cache_read_tokens: N * 4 });
  const again = (await readCliSessionUsage(YEAR, NOW, env)).find((r) => r.session_id === CODEX_ID);
  expect(again!).toMatchObject({ input_tokens: N * 6, output_tokens: N * 3, cache_read_tokens: N * 4 });   // not doubled
});

// ── a big Gemini .json is scanned in slices, and reads as loadGeminiSession reads it ─────────────────────────────────
const geminiMsgs = (n: number, pad = 0): Array<Record<string, unknown>> => Array.from({ length: n }, (_, k) => k % 2 === 0
  ? { id: 'u' + k, type: 'user', timestamp: at(9), content: [{ text: 'q' + k + ' '.repeat(pad > 0 ? 1 : 0) + 'x'.repeat(pad) }] }
  : { id: 'g' + k, type: 'gemini', model: 'gemini-3-pro', timestamp: at(9), content: 'y'.repeat(pad),
      tokens: { input: 100, output: 7, cached: 40, thoughts: 3 }, toolCalls: [{ name: 't', args: { a: [1, { b: null }] } }] });

test('gemini big .json: the sliced scan returns what loadGeminiSession returns, edge cases included', async () => {
  const tricky = { id: 'g1', type: 'gemini', model: 'gemini-3-pro', timestamp: at(9),
    content: 'say \"hi\" } ] { [ "messages": [ \\ \\\\" end\\',
    tokens: { input: 5, output: 1, cached: 0, thoughts: 0 }, nested: { a: [{ b: '}{' }, [], {}, 1.5e3, true, null], 'k"}': '\u00e9 é ✓ 😀 \u2028' } };
  const doc = (o: Record<string, unknown>, ...more: string[]) => JSON.stringify(o, null, 2) + (more[0] ?? '');
  const fixtures: Record<string, string | Buffer> = {
    pretty: doc({ sessionId: 's1', projectHash: 'h', startTime: 'x', messages: [tricky, { id: 'u1', type: 'user', content: 'q' }, {}, [3], null, 7, 'str'], lastUpdated: 'y' }),
    'keys after messages, a first messages overridden by a second': doc({ messages: [{ id: 'a' }], sessionId: 's2', summary: { messages: 'no' } }).replace('"summary"', '"messages": [{ "id": "b" }],\n  "summary"'),
    'empty messages': doc({ sessionId: 's3', messages: [] }),
    'messages not an array': doc({ sessionId: 's4', messages: { id: 'a' } }),
    'sessionId not a string': doc({ sessionId: 7, messages: [{ id: 'a' }] }),
    'no sessionId': doc({ messages: [{ id: 'a' }] }),
    'empty object': '{\n}',
    truncated: doc({ sessionId: 's5', messages: [tricky, tricky] }).slice(0, -40),
    'text after the document': doc({ sessionId: 's6', messages: [tricky] }) + '\n{}',
    'trailing comma': doc({ sessionId: 's7', messages: [tricky] }).replace('\n  ]', ',\n  ]'),
    compact: JSON.stringify({ sessionId: 's8', projectHash: 'h', messages: [tricky, tricky, { type: 'user' }] }),   // the old path: one line, matched by the line pass
    'CRLF': doc({ sessionId: 's9', messages: [tricky] }).replace(/\n/g, '\r\n'),
    'a byte-order mark': '\uFEFF' + doc({ sessionId: 's10', messages: [tricky] }),
    '.jsonl records': [{ sessionId: 's11', projectHash: 'h' }, tricky].map((r) => JSON.stringify(r)).join('\n') + '\n',
  };
  for (const [name, text] of Object.entries(fixtures)) {
    const b = Buffer.from(text);
    expect(await loadGeminiDocument(b), name).toEqual(loadGeminiSession(b));
  }
  expect((await loadGeminiDocument(Buffer.from(fixtures.pretty as string))).messages).toHaveLength(4);   // the objects and [3]; null, 7 and 'str' are dropped
});

test('gemini big .json: the scan yields to the event loop while it works', async () => {
  const b = Buffer.from(JSON.stringify({ sessionId: 's', projectHash: 'h', messages: geminiMsgs(400, 25_000) }, null, 2));
  expect(b.length).toBeGreaterThan(8 << 20);
  // The buffer is in memory, so only a yield inside the scan lets a timer scheduled before it fire before it ends.
  let done = false;
  const timer = new Promise<boolean>((res) => setTimeout(() => res(done), 0));
  const doc = loadGeminiDocument(b).then((d) => (done = true, d));
  expect(await timer).toBe(false);
  expect(await doc).toEqual(loadGeminiSession(b));
});

test('gemini: a .json past 1 MiB (the sliced scan) gives the same row as the same chat in a small file', async () => {
  const chats = join(root, 'gemini', 'tmp', 'p', 'chats');
  mkdirSync(chats, { recursive: true });
  const doc = (pad: number) => JSON.stringify({ sessionId: 'big00000-0000-4000-8000-000000000000', projectHash: 'x', messages: geminiMsgs(100, pad) }, null, 2);
  const file = join(chats, 'session-2026-11-23T09-50-big00000.json');
  writeFileSync(file, doc(15_000));
  expect(statSync(file).size).toBeGreaterThan(1 << 20);
  const [big] = await readCliSessionUsage(30 * MIN, NOW, env);
  _resetCliUsageCache();
  writeFileSync(file, doc(0));
  const [small] = await readCliSessionUsage(30 * MIN, NOW, env);
  expect(big).toMatchObject({ cli: 'gemini', input_tokens: 50 * 60, cache_read_tokens: 50 * 40, output_tokens: 50 * 10 });
  expect({ ...big, last_activity_epoch_ms: 0 }).toEqual({ ...small, last_activity_epoch_ms: 0 });   // the rewrite moved the mtime
});