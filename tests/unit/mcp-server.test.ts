import { test, expect, beforeEach, afterEach } from 'bun:test';
import { resolve } from 'path';
import { dispatchTool, resolveWorkBoardSessionId, absoluteClaimFiles, TOOLS } from '../../src/mcp-server.ts';
import { SETUP_HINT } from '../../src/shared/install-state.ts';

// THE SELF-OVERLAP BUG. The PreToolUse auto-claim publishes under CLAUDE_CODE_SESSION_ID; minting an
// unrelated `mcp-…` id put one session on the board twice, and work-notes.ts excludes self by EXACT
// session_id — so every auto-claimed edit warned the session about itself.
test('work-board session id adopts the host session id when Claude Code supplies one', () => {
  expect(resolveWorkBoardSessionId({ CLAUDE_CODE_SESSION_ID: 'edac35d8-d744-4b54-a0d9-85d793abc9f1' }))
    .toBe('edac35d8-d744-4b54-a0d9-85d793abc9f1');
});

// Codex/Gemini/Cursor set no such var. They must still get a stable per-process id — nothing
// auto-claims for them, so there is no second row to collide with.
test('work-board session id falls back to a stable mcp- id for non-Claude hosts', () => {
  expect(resolveWorkBoardSessionId({})).toMatch(/^mcp-[0-9a-z]{10}$/);
  expect(resolveWorkBoardSessionId({ CLAUDE_CODE_SESSION_ID: '' })).toMatch(/^mcp-/);
});

let server: ReturnType<typeof Bun.serve> | undefined;
let port: number;

beforeEach(() => {
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/stats') return Response.json({ chunks: 42 });
      if (url.pathname === '/search/all') return Response.json({ results: ['ok'] });
      return new Response('not found', { status: 404 });
    },
  });
  port = server.port!;
});

afterEach(() => { server?.stop(true); });

test('dispatchTool — routes search_all to the given workerBase', async () => {
  const result = await dispatchTool(
    'search_all',
    { query: 'foo' },
    { workerBase: `http://127.0.0.1:${port}`, sessionId: 's1', cwd: () => '/tmp' },
  );
  expect(result.isError).toBeUndefined();
  const parsed = JSON.parse(result.content[0]!.text);
  expect(parsed.results).toEqual(['ok']);
});

test('dispatchTool — routes stats to the given workerBase', async () => {
  const result = await dispatchTool(
    'stats',
    {},
    { workerBase: `http://127.0.0.1:${port}`, sessionId: 's1', cwd: () => '/tmp' },
  );
  const parsed = JSON.parse(result.content[0]!.text);
  expect(parsed.chunks).toBe(42);
});

test('dispatchTool — unknown tool name returns an MCP error, not a throw', async () => {
  const result = await dispatchTool(
    'not_a_real_tool',
    {},
    { workerBase: `http://127.0.0.1:${port}`, sessionId: 's1', cwd: () => '/tmp' },
  );
  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toContain('unknown tool');
});

test('dispatchTool — a worker error (e.g. 500) surfaces as an MCP error, not a throw', async () => {
  server?.stop(true);
  server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch() { return new Response('boom', { status: 500 }); },
  });
  const badPort = server.port!;
  const result = await dispatchTool(
    'search_all',
    { query: 'foo' },
    { workerBase: `http://127.0.0.1:${badPort}`, sessionId: 's1', cwd: () => '/tmp' },
  );
  expect(result.isError).toBe(true);
});

// #1752: a plugin installed from the directory with no worker install here. A connection failure then says how to install
// instead of a bare "Error: ..."; an installed-but-down worker, and a live worker's own error, keep the error text.
const deadBase = (): string => { const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') }); const p = s.port; s.stop(true); return `http://127.0.0.1:${p}`; };

test('dispatchTool — nothing listening and nothing installed: the setup hint, still an error', async () => {
  const r = await dispatchTool('search_all', { query: 'foo' }, { workerBase: deadBase(), sessionId: 's1', cwd: () => '/tmp', installed: () => false });
  expect(r.isError).toBe(true);
  expect(r.content[0]!.text).toBe(SETUP_HINT);
});

test('dispatchTool — nothing listening but installed (worker stopped): unchanged "Error: ..."', async () => {
  const r = await dispatchTool('search_all', { query: 'foo' }, { workerBase: deadBase(), sessionId: 's1', cwd: () => '/tmp', installed: () => true });
  expect(r.isError).toBe(true);
  expect(r.content[0]!.text).toStartWith('Error: ');
  expect(r.content[0]!.text).not.toContain('/captain-memo:setup');
});

test('dispatchTool — a live worker answering 500, nothing installed (remote worker): unchanged "Error: ..."', async () => {
  server?.stop(true);
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('boom', { status: 500 }) });
  const r = await dispatchTool('search_all', { query: 'foo' }, { workerBase: `http://127.0.0.1:${server.port}`, sessionId: 's1', cwd: () => '/tmp', installed: () => false });
  expect(r.isError).toBe(true);
  expect(r.content[0]!.text).toStartWith('Error: ');
});

// 2026-09-30: a relative work_set path never matched the hook's absolute claims, so two declared claims on the same
// file were invisible to each other. Relative paths resolve against the session's repository root.
test('work_set: relative files resolve against the repo root; absolute ones, and a cwd of /, pass through', () => {
  const root = require('node:child_process').execSync('git rev-parse --show-toplevel', { cwd: import.meta.dir, encoding: 'utf-8' }).trim();
  expect(absoluteClaimFiles(['src/a.ts', 'docs/', '/abs/x.php', '**', '.'], `${root}/tests`)).toEqual([resolve(root, 'src/a.ts'), `${resolve(root, 'docs')}/`, '/abs/x.php', resolve(root, '**'), resolve(root, '**')]);   // git prints D:/..., resolve() the native form
  expect(absoluteClaimFiles(['src/a.ts'], '/')).toEqual(['src/a.ts']);
});

test('work_set dispatch sends absolute files to the worker', async () => {
  let body: { files?: string[] } = {};
  const srv = Bun.serve({ port: 0, async fetch(req) { if (new URL(req.url).pathname === '/health') return Response.json({ healthy: true }); body = await req.json() as typeof body; return Response.json({ ok: true }); } });
  const root = require('node:child_process').execSync('git rev-parse --show-toplevel', { cwd: import.meta.dir, encoding: 'utf-8' }).trim();
  try {
    await dispatchTool('work_set', { what: 'x', files: ['src/mcp-server.ts'] }, { workerBase: `http://localhost:${srv.port}`, sessionId: 's', cwd: () => root });
    expect(body.files).toEqual([resolve(root, 'src/mcp-server.ts')]);
  } finally { srv.stop(); }
});

// Guard 2 (2026-09-30): only pid-carrying (Claude Code) claims block. A work_set under Claude stamps the claude process
// (this server's parent) so the heartbeat keeps its claim guarded; the model cannot pick the pid. Elsewhere, none.
test('work_set stamps the parent pid under Claude Code only, over any pid the model passes', async () => {
  let body: { pid?: number } = {};
  const srv = Bun.serve({ port: 0, async fetch(req) { if (new URL(req.url).pathname === '/health') return Response.json({ healthy: true }); body = await req.json() as typeof body; return Response.json({ ok: true }); } });
  const prev = process.env.CLAUDE_CODE_SESSION_ID;
  try {
    process.env.CLAUDE_CODE_SESSION_ID = 'sess';
    await dispatchTool('work_set', { what: 'x', pid: 1 }, { workerBase: `http://localhost:${srv.port}`, sessionId: 's', cwd: () => '/' });
    expect(body.pid).toBe(process.ppid);
    delete process.env.CLAUDE_CODE_SESSION_ID;
    await dispatchTool('work_set', { what: 'x', pid: 1 }, { workerBase: `http://localhost:${srv.port}`, sessionId: 's', cwd: () => '/' });
    expect(body.pid).toBeUndefined();
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = prev;
    srv.stop();
  }
});

// work_set and work_clear act only on the caller's own session: `by` is always this server's session, whatever the model sends.
test('work_set and work_clear send the caller as `by`, over any `by` the model passes', async () => {
  const seen: Record<string, unknown> = {};
  const srv = Bun.serve({ port: 0, async fetch(req) { if (new URL(req.url).pathname === '/health') return Response.json({ healthy: true }); seen[new URL(req.url).pathname] = await req.json(); return Response.json({ ok: true }); } });
  try {
    const deps = { workerBase: `http://localhost:${srv.port}`, sessionId: 's', cwd: () => '/' };
    await dispatchTool('work_set', { what: 'x', session_id: 'peer', by: 'peer' }, deps);
    expect(seen['/worknote/set']).toMatchObject({ session_id: 'peer', by: 's' });
    await dispatchTool('work_clear', { session_id: 'peer' }, deps);
    // toMatchObject: work_clear also sends `pid` (hostAiPid(): the parent process under Claude Code, a found codex/gemini otherwise),
    // so toEqual failed inside Claude Code, where CLAUDE_CODE_SESSION_ID is set. session_id and by stay strict.
    expect(seen['/worknote/clear']).toMatchObject({ session_id: 'peer', by: 's' });
  } finally { srv.stop(); }
});

test('todo_add: `due` is in the schema, optional, and reaches the worker only when given', async () => {
  const props = (TOOLS.find((t) => t.name === 'todo_add')!.inputSchema as { properties: Record<string, { type: string }>; required: string[] });
  expect(props.properties.due?.type).toBe('string');
  expect(props.required).toEqual(['text']);
  const bodies: Array<Record<string, unknown>> = [];
  const srv = Bun.serve({ port: 0, async fetch(req) { if (new URL(req.url).pathname === '/health') return Response.json({ healthy: true }); bodies.push(await req.json() as Record<string, unknown>); return Response.json({ item: { id: '1' }, open: 1 }); } });
  try {
    const deps = { workerBase: `http://localhost:${srv.port}`, sessionId: 's', cwd: () => '/' };
    await dispatchTool('todo_add', { text: 'with a due time', due: '2026-10-01T09:30' }, deps);
    await dispatchTool('todo_add', { text: 'without' }, deps);
    await dispatchTool('todo_add', { text: 'client sent an empty optional', due: '' }, deps);
    expect(bodies[0]).toMatchObject({ text: 'with a due time', due: '2026-10-01T09:30' });
    expect('due' in bodies[1]!).toBe(false);
    expect('due' in bodies[2]!).toBe(false);
  } finally { srv.stop(); }
});

test('todo_add: the worker refusing a bad `due` reaches the model as an error that says why', async () => {
  const srv = Bun.serve({ port: 0, fetch() { return Response.json({ error: 'invalid_request', details: 'due must be an ISO 8601 date or date-time, e.g. 2026-10-01 or 2026-10-01T09:30' }, { status: 400 }); } });
  try {
    const r = await dispatchTool('todo_add', { text: 'x', due: 'tomorrow' }, { workerBase: `http://localhost:${srv.port}`, sessionId: 's', cwd: () => '/' });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain('due must be an ISO 8601 date or date-time');
  } finally { srv.stop(); }
});
