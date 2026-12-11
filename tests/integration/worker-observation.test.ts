import { test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, mkdtempSync } from 'fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import { startWorker, type WorkerHandle } from '../../src/worker/index.ts';
import { rmWorkDir } from '../support/worker-temp.ts';

let port = 0;
let worker: WorkerHandle;
let workDir: string;

beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'captain-memo-obs-int-'));
  worker = await startWorker({
    port: 0,
    projectId: 'obs-test',
    metaDbPath: ':memory:',
    embedderEndpoint: 'http://localhost:0/unused',
    embedderModel: 'voyage-4-nano',
    vectorDbPath: join(workDir, 'vec.db'),
    embeddingDimension: 8,
    skipEmbed: true,
    observationQueueDbPath: join(workDir, 'queue.db'),
    observationsDbPath: join(workDir, 'obs.db'),
    pendingEmbedDbPath: join(workDir, 'pending.db'),
    summarize: async (events) => ({
      type: 'change',
      title: `summary of ${events.length} events`,
      narrative: 'stub narrative',
      facts: events.map(e => `${e.tool_name}: ${e.tool_input_summary}`),
      concepts: ['stub'],
    }),
    observationTickMs: 0, // Disable auto-tick; test calls flush manually.
  });
  port = worker.port;
});

afterEach(async () => {
  await worker.stop();
  rmWorkDir(workDir);
});

test('POST /observation/enqueue accepts a raw event and returns id', async () => {
  const res = await fetch(`http://localhost:${port}/observation/enqueue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session_id: 's1',
      project_id: 'p1',
      prompt_number: 1,
      tool_name: 'Edit',
      tool_input_summary: 'edit foo.ts',
      tool_result_summary: 'ok',
      files_read: [],
      files_modified: ['foo.ts'],
      ts_epoch: 1_700_000_000,
    }),
  });
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.id).toBeGreaterThan(0);
  expect(body.queued).toBe(true);
});

test('a successfully enqueued native Codex event is reflected in capture stats', async () => {
  const nativeEvent = await fetch(`http://localhost:${port}/observation/enqueue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session_id: 'native-codex-session', project_id: 'p1', prompt_number: 42,
      tool_name: 'apply_patch', tool_input_summary: 'patch', tool_result_summary: 'ok',
      files_read: [], files_modified: ['a.ts'], ts_epoch: 1_700_000_000,
      origin_agent: 'codex', source: 'hook:codex',
    }),
  });
  expect(nativeEvent.status).toBe(200);
  const stats = await fetch(`http://localhost:${port}/stats`).then((response) => response.json()) as any;
  expect(stats.capture.native.codex).toBe(1);
});

test('native session accounting recognizes Gemini and Kimi hook sources', async () => {
  for (const agent of ['gemini', 'kimi']) {
    const response = await fetch(`http://localhost:${port}/observation/enqueue`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session_id: `${agent}-native`, project_id: 'p1', prompt_number: 0,
        tool_name: 'write', tool_input_summary: 'input', tool_result_summary: 'ok',
        files_read: [], files_modified: [], ts_epoch: 1_700_000_000,
        origin_agent: agent, source: `hook:${agent}`,
      }),
    });
    expect(response.status).toBe(200);
  }
  const stats = await fetch(`http://localhost:${port}/stats`).then((response) => response.json()) as any;
  expect(stats.capture.native.gemini).toBe(1);
  expect(stats.capture.native.kimi).toBe(1);
});

// The worker builds its codex capture source from its own environment, so a CODEX_HOME that has a sessions folder makes /stats say
// where codex is read from (doctor prints it). This boots a second worker with CODEX_HOME set around startWorker and restores it.
test('/stats capture.dirs names the directory a CODEX_HOME makes the codex source watch', async () => {
  const codexHome = mkdtempSync(join(tmpdir(), 'captain-memo-codexhome-'));
  mkdirSync(join(codexHome, 'sessions'));
  const dir = mkdtempSync(join(tmpdir(), 'captain-memo-obs-dirs-'));
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  let second: WorkerHandle | undefined;
  try {
    second = await startWorker({
      port: 0, projectId: 'obs-test', metaDbPath: ':memory:', embedderEndpoint: 'http://localhost:0/unused', embedderModel: 'voyage-4-nano',
      vectorDbPath: join(dir, 'vec.db'), embeddingDimension: 8, skipEmbed: true,
      observationQueueDbPath: join(dir, 'queue.db'), observationsDbPath: join(dir, 'obs.db'), pendingEmbedDbPath: join(dir, 'pending.db'),
      summarize: async () => ({ type: 'change', title: 't', narrative: 'n', facts: [], concepts: [] }),
      observationTickMs: 0,
    });
    let capture: { sources: string[]; dirs: Record<string, string> } | undefined;
    for (let i = 0; i < 60 && !capture?.sources.includes('codex'); i++) {      // the boot tick fills it in asynchronously
      capture = (await fetch(`http://localhost:${second.port}/stats`).then((r) => r.json()) as any).capture;
      if (!capture?.sources.includes('codex')) await new Promise((r) => setTimeout(r, 50));
    }
    expect(capture?.sources).toContain('codex');
    expect(capture?.dirs.codex).toBe(join(codexHome, 'sessions'));
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = before;
    await second?.stop();
    rmWorkDir(dir);
    rmWorkDir(codexHome);
  }
});

// The vibe source reads Vibe's own home: a VIBE_HOME with logs/session/unified makes /stats say where Vibe's sessions are read from.
test('/stats capture.dirs names the directory a VIBE_HOME makes the vibe source watch', async () => {
  const vibeHome = mkdtempSync(join(tmpdir(), 'captain-memo-vibehome-'));
  mkdirSync(join(vibeHome, 'logs', 'session', 'unified'), { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), 'captain-memo-obs-dirs-'));
  const before = process.env.VIBE_HOME;
  process.env.VIBE_HOME = vibeHome;
  let second: WorkerHandle | undefined;
  try {
    second = await startWorker({
      port: 0, projectId: 'obs-test', metaDbPath: ':memory:', embedderEndpoint: 'http://localhost:0/unused', embedderModel: 'voyage-4-nano',
      vectorDbPath: join(dir, 'vec.db'), embeddingDimension: 8, skipEmbed: true,
      observationQueueDbPath: join(dir, 'queue.db'), observationsDbPath: join(dir, 'obs.db'), pendingEmbedDbPath: join(dir, 'pending.db'),
      summarize: async () => ({ type: 'change', title: 't', narrative: 'n', facts: [], concepts: [] }),
      observationTickMs: 0,
    });
    let capture: { sources: string[]; dirs: Record<string, string> } | undefined;
    for (let i = 0; i < 60 && !capture?.sources.includes('vibe'); i++) {
      capture = (await fetch(`http://localhost:${second.port}/stats`).then((r) => r.json()) as any).capture;
      if (!capture?.sources.includes('vibe')) await new Promise((r) => setTimeout(r, 50));
    }
    expect(capture?.sources).toContain('vibe');
    expect(capture?.dirs.vibe).toBe(join(resolve(vibeHome), 'logs', 'session', 'unified'));
  } finally {
    if (before === undefined) delete process.env.VIBE_HOME; else process.env.VIBE_HOME = before;
    await second?.stop();
    rmWorkDir(dir);
    rmWorkDir(vibeHome);
  }
});

test('POST /observation/flush drains queued events into observations', async () => {
  for (let i = 0; i < 3; i++) {
    await fetch(`http://localhost:${port}/observation/enqueue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session_id: 's-flush', project_id: 'p1', prompt_number: i,
        tool_name: 'Read', tool_input_summary: `i=${i}`, tool_result_summary: 'ok',
        files_read: [], files_modified: [], ts_epoch: 1_700_000_000 + i,
      }),
    });
  }
  const res = await fetch(`http://localhost:${port}/observation/flush`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session_id: 's-flush' }),
  });
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.processed).toBeGreaterThanOrEqual(1);
  expect(body.observations_created).toBeGreaterThanOrEqual(1);
});

// The Stop hook sends its session_id: it summarizes its own turn, not the globally oldest rows of other sessions
// (the tick drains those). No session_id (`captain-memo observation flush`) still drains the whole queue.
test('POST /observation/flush — session_id flushes only that session; without it the whole queue', async () => {
  const flush = async (body: object) => await (await fetch(`http://localhost:${port}/observation/flush`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })).json() as { processed: number; pending_remaining: number };
  for (const session of ['s-other', 's-own']) {    // s-other first: the older row
    await fetch(`http://localhost:${port}/observation/enqueue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session_id: session, project_id: 'p1', prompt_number: 1,
        tool_name: 'Read', tool_input_summary: session, tool_result_summary: 'ok',
        files_read: [], files_modified: [], ts_epoch: 1_700_000_000,
      }),
    });
  }
  expect(await flush({ session_id: 's-own' })).toMatchObject({ processed: 1, pending_remaining: 1 });
  expect(worker.store!.listForSession('s-own')).toHaveLength(1);
  expect(worker.store!.listForSession('s-other')).toHaveLength(0);
  expect(await flush({})).toMatchObject({ processed: 1, pending_remaining: 0 });
  expect(worker.store!.listForSession('s-other')).toHaveLength(1);
});

test('POST /observation/flush — empty queue returns processed=0', async () => {
  const res = await fetch(`http://localhost:${port}/observation/flush`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session_id: 'nope' }),
  });
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.processed).toBe(0);
});

test('POST /observation/enqueue — invalid body → 400', async () => {
  const res = await fetch(`http://localhost:${port}/observation/enqueue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session_id: 's1' }), // missing fields
  });
  expect(res.status).toBe(400);
});

test('capture writes origin_agent end-to-end (enqueue → flush → store)', async () => {
  await fetch(`http://localhost:${port}/observation/enqueue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session_id: 's-agent', project_id: 'p1', prompt_number: 1,
      tool_name: 'Edit', tool_input_summary: 'edit foo.ts', tool_result_summary: 'ok',
      files_read: [], files_modified: ['foo.ts'], ts_epoch: 1_700_000_000,
      origin_agent: 'codex',
    }),
  });
  await fetch(`http://localhost:${port}/observation/flush`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session_id: 's-agent' }),
  });

  const stored = worker.store!.listForSession('s-agent');
  expect(stored).toHaveLength(1);
  expect(stored[0]!.origin_agent).toBe('codex');
});

// Note: this is a smoke test for the omitted-field path, not a regression guard
// for the `head.origin_agent ?? null` fallback — `head.origin_agent` is
// `undefined` here regardless of whether that fallback logic is correct, so a
// broken fallback wouldn't fail this test. See the "unrecognized origin_agent"
// test below for real coverage of the never-400s/degrades-gracefully behavior.
test('capture defaults origin_agent to null when the event omits it (back-compat)', async () => {
  await fetch(`http://localhost:${port}/observation/enqueue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session_id: 's-noagent', project_id: 'p1', prompt_number: 1,
      tool_name: 'Read', tool_input_summary: 'read foo.ts', tool_result_summary: 'ok',
      files_read: ['foo.ts'], files_modified: [], ts_epoch: 1_700_000_001,
    }),
  });
  await fetch(`http://localhost:${port}/observation/flush`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session_id: 's-noagent' }),
  });

  const stored = worker.store!.listForSession('s-noagent');
  expect(stored).toHaveLength(1);
  expect(stored[0]!.origin_agent).toBeNull();
});

test('capture tolerates an unrecognized origin_agent value (never 400s, degrades gracefully)', async () => {
  const res = await fetch(`http://localhost:${port}/observation/enqueue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session_id: 's-garbage', project_id: 'p1', prompt_number: 1,
      tool_name: 'Edit', tool_input_summary: 'edit foo.ts', tool_result_summary: 'ok',
      files_read: [], files_modified: ['foo.ts'], ts_epoch: 1_700_000_003,
      origin_agent: 'not-a-real-vendor',
    }),
  });
  expect(res.status).toBe(200);
  await fetch(`http://localhost:${port}/observation/flush`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session_id: 's-garbage' }),
  });

  const stored = worker.store!.listForSession('s-garbage');
  expect(stored).toHaveLength(1);
  expect(stored[0]!.origin_agent).toBeNull();
});

test('search surfaces origin_agent in observation hit metadata', async () => {
  await fetch(`http://localhost:${port}/observation/enqueue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session_id: 's-search', project_id: 'p1', prompt_number: 1,
      tool_name: 'Edit', tool_input_summary: 'zorblax widget refactor', tool_result_summary: 'ok',
      files_read: [], files_modified: ['zorblax.ts'], ts_epoch: 1_700_000_002,
      origin_agent: 'gemini',
    }),
  });
  await fetch(`http://localhost:${port}/observation/flush`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session_id: 's-search' }),
  });

  const res = await fetch(`http://localhost:${port}/search/observations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'zorblax widget', top_k: 5 }),
  });
  expect(res.status).toBe(200);
  const body = await res.json() as { results: Array<{ metadata: Record<string, unknown> }> };
  expect(body.results.length).toBeGreaterThan(0);
  expect(body.results[0]!.metadata.origin_agent).toBe('gemini');
});

// #1752: with the summarizer off on purpose the Stop hook's flush is answered, not refused with a 503 that every Stop
// would write to hook.log. A summarizer that is down for a reason (no provider could start) still answers 503.
test('POST /observation/flush — summarizer off on purpose (provider none) answers 200 with nothing processed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'captain-memo-obs-off-'));
  const prev = process.env.CAPTAIN_MEMO_SUMMARIZER_PROVIDER;
  const mk = () => startWorker({
    port: 0, projectId: 'obs-off', metaDbPath: ':memory:', embedderEndpoint: 'http://localhost:0/unused',
    embedderModel: 'voyage-4-nano', vectorDbPath: join(dir, 'vec.db'), embeddingDimension: 8, skipEmbed: true,
    observationQueueDbPath: join(dir, 'queue.db'), observationsDbPath: join(dir, 'obs.db'),
    pendingEmbedDbPath: join(dir, 'pending.db'), observationTickMs: 0,
  });
  const flush = async (p: number) => await fetch(`http://localhost:${p}/observation/flush`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: 's' }),
  });
  try {
    process.env.CAPTAIN_MEMO_SUMMARIZER_PROVIDER = 'none';
    const off = await mk();
    try {
      const res = await flush(off.port);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ processed: 0, observations_created: 0, summarizer: 'off' });
      // …and nothing is queued at all: queue.db does not grow, and a provider switched on later is sent no backlog.
      const enq = await fetch(`http://localhost:${off.port}/observation/enqueue`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session_id: 's', project_id: 'obs-off', prompt_number: 1, tool_name: 'Bash', tool_input_summary: 'ls', tool_result_summary: 'a', files_read: [], files_modified: [], ts_epoch: 1 }),
      });
      expect(enq.status).toBe(200);
      expect(await enq.json()).toMatchObject({ queued: false, summarizer: 'off' });
      expect(((await (await flush(off.port)).json()) as { pending_remaining: number }).pending_remaining).toBe(0);
    } finally { await off.stop(); }
    delete process.env.CAPTAIN_MEMO_SUMMARIZER_PROVIDER;
    const down = await mk();
    try { expect((await flush(down.port)).status).toBe(503); } finally { await down.stop(); }
  } finally {
    if (prev === undefined) delete process.env.CAPTAIN_MEMO_SUMMARIZER_PROVIDER; else process.env.CAPTAIN_MEMO_SUMMARIZER_PROVIDER = prev;
    rmWorkDir(dir);
  }
});
