// Worker auth (#229): the secret file, the gate's verdicts, and that every client choke point sends the header.
import { test, expect, afterAll } from 'bun:test';
import { mkdtempSync, rmSync, statSync, writeFileSync, chmodSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  WORKER_TOKEN_HEADER, WORKER_TOKEN_PATH, alwaysEnforced, ensureWorkerToken, makeWorkerAuthGate, readWorkerToken,
  workerAuthHeaders, workerAuthMode,
} from '../../src/shared/worker-auth.ts';
import { dispatchTool } from '../../src/mcp-server.ts';
import { workerAuthVerdict } from '../../src/cli/commands/doctor.ts';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const scratch = () => { const d = mkdtempSync(join(tmpdir(), 'cm-auth-')); dirs.push(d); return d; };
const req = (method: string, path: string, token?: string) =>
  new Request(`http://127.0.0.1${path}`, { method, headers: { ...(token === undefined ? {} : { [WORKER_TOKEN_HEADER]: token }), ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) } });

test('ensureWorkerToken: creates a 0600 random secret (and its dir), then returns the same one', () => {
  const p = join(scratch(), 'sub', 'worker.token');
  const t = ensureWorkerToken(p);
  expect(t).toMatch(/^[0-9a-f]{64}$/);
  if (process.platform !== 'win32') expect(statSync(p).mode & 0o777).toBe(0o600);
  expect(ensureWorkerToken(p)).toBe(t);
  expect(readWorkerToken(p)).toBe(t);
  expect(workerAuthHeaders(p)).toEqual({ [WORKER_TOKEN_HEADER]: t });
});

test('ensureWorkerToken tightens a file others can read, and refuses an empty one', () => {
  const d = scratch();
  const p = join(d, 'worker.token');
  writeFileSync(p, 'abc\n'); chmodSync(p, 0o644);
  expect(ensureWorkerToken(p)).toBe('abc');
  if (process.platform !== 'win32') expect(statSync(p).mode & 0o777).toBe(0o600);
  const e = join(d, 'empty.token'); writeFileSync(e, '\n');
  expect(() => ensureWorkerToken(e)).toThrow(/empty/);
});

test('ensureWorkerToken throws when it can neither create nor read (a directory where the file should be)', () => {
  const p = join(scratch(), 'worker.token'); mkdirSync(p);
  expect(() => ensureWorkerToken(p)).toThrow();
});

test('clients: a missing or unreadable file means no header, never a throw', () => {
  const p = join(scratch(), 'nope.token');
  expect(readWorkerToken(p)).toBeNull();
  expect(workerAuthHeaders(p)).toEqual({});
});

test('workerAuthMode: enforce by default; warn only when asked for by name', () => {
  expect(workerAuthMode({})).toBe('enforce');
  expect(workerAuthMode({ CAPTAIN_MEMO_WORKER_AUTH: ' Enforce ' })).toBe('enforce');
  expect(workerAuthMode({ CAPTAIN_MEMO_WORKER_AUTH: 'yes' })).toBe('enforce');
  expect(workerAuthMode({ CAPTAIN_MEMO_WORKER_AUTH: ' Warn ' })).toBe('warn');
});

test('gate: a request with an Origin header (a web page) is refused on every route, in both modes, token or not', async () => {
  for (const mode of ['warn', 'enforce'] as const) {
    const g = makeWorkerAuthGate({ token: 's3cret', mode, log: () => {} });
    for (const [method, path] of [['GET', '/health'], ['GET', '/stats'], ['POST', '/remember'], ['OPTIONS', '/session/send']] as const) {
      const r = g.check(new Request(`http://127.0.0.1${path}`, { method, headers: { origin: 'https://evil.example', [WORKER_TOKEN_HEADER]: 's3cret', 'content-type': 'application/json' } }))!;
      expect(r.status).toBe(403);
      expect(((await r.json()) as { error: string }).error).toBe('worker_origin_refused');
    }
    expect(g.check(new Request('http://127.0.0.1/shutdown', { method: 'POST', headers: { origin: 'null' } }))!.status).toBe(403);
  }
});

test('gate: a POST whose Content-Type is not application/json is refused (415) in both modes; JSON with a charset passes', () => {
  const post = (ct: string | null, token?: string) => new Request('http://127.0.0.1/session/send', {
    method: 'POST', body: '{}', headers: { ...(token ? { [WORKER_TOKEN_HEADER]: token } : {}), ...(ct === null ? {} : { 'content-type': ct }) },
  });
  for (const mode of ['warn', 'enforce'] as const) {
    const g = makeWorkerAuthGate({ token: 's3cret', mode, log: () => {} });
    for (const ct of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/jsonp']) {
      expect(g.check(post(ct, 's3cret'))!.status).toBe(415);
    }
    expect(g.check(new Request('http://127.0.0.1/shutdown', { method: 'POST', headers: { [WORKER_TOKEN_HEADER]: 's3cret' } }))!.status).toBe(415);
    expect(g.check(post('application/json', 's3cret'))).toBeNull();
    expect(g.check(post('Application/JSON; charset=utf-8', 's3cret'))).toBeNull();
    expect(g.check(req('GET', '/stats', 's3cret'))).toBeNull();
  }
  const warn = makeWorkerAuthGate({ token: 's3cret', mode: 'warn', log: () => {} });
  expect(warn.check(post('text/plain'))!.status).toBe(415);         // tokenless in warn mode: refused, and not counted as served
  expect(warn.report().tokenless).toEqual({});
});

test('gate: tokenless calls it refuses are reported per route (for doctor), apart from the ones warn mode served', () => {
  let t = 5_000;
  const g = makeWorkerAuthGate({ token: 's3cret', mode: 'enforce', log: () => {}, now: () => t });
  g.check(req('GET', '/stats')); t += 1; g.check(req('GET', '/stats'));
  expect(g.report()).toEqual({ mode: 'enforce', armed: true, tokenless: {}, refused: { 'GET /stats': { count: 2, last_at: 5_001 } } });
});

test('gate: tokenless calls to many distinct paths stay bounded: a capped route count, an "other" row, one log line each, a truncated key', () => {
  for (const mode of ['warn', 'enforce'] as const) {
    const lines: string[] = [];
    const g = makeWorkerAuthGate({ token: 's3cret', mode, log: (l) => lines.push(l) });
    for (let i = 0; i < 1000; i++) g.check(req('GET', `/x${i}`));
    g.check(req('GET', '/' + 'a'.repeat(10_000)));
    const r = g.report(); const rows = mode === 'enforce' ? r.refused : r.tokenless;
    expect(Object.keys(rows).length).toBeLessThanOrEqual(65);
    expect(rows['other']!.count).toBeGreaterThan(900);
    expect(lines.length).toBeLessThanOrEqual(65);
    expect(Object.keys(rows).every((k) => k.length <= 200)).toBe(true);
  }
});

test('gate, warn mode: a tokenless call whose Host is not loopback (DNS rebinding) is refused; loopback Hosts and token-bearing calls pass', async () => {
  const g = makeWorkerAuthGate({ token: 's3cret', mode: 'warn', log: () => {} });
  const at = (host: string, token?: string) => new Request('http://127.0.0.1/stats', { headers: { host, ...(token ? { [WORKER_TOKEN_HEADER]: token } : {}) } });
  const r = g.check(at('evil.example:39888'))!;
  expect(r.status).toBe(403);
  expect(((await r.json()) as { error: string }).error).toBe('worker_host_refused');
  for (const h of ['localhost:39888', '127.0.0.1:39888', '[::1]:39888', 'LOCALHOST', '127.0.0.1']) expect(g.check(at(h))).toBeNull();
  expect(g.check(at('evil.example:39888', 's3cret'))).toBeNull();
  expect(g.check(req('GET', '/stats'))).toBeNull();
});

test('gate: /health is open; right token passes; wrong token is 401 in either mode', () => {
  for (const mode of ['warn', 'enforce'] as const) {
    const g = makeWorkerAuthGate({ token: 's3cret', mode, log: () => {} });
    expect(g.check(req('GET', '/health'))).toBeNull();
    expect(g.check(req('POST', '/homework/add', 's3cret'))).toBeNull();
    expect(g.check(req('POST', '/homework/add', ' s3cret '))).toBeNull();
    expect(g.check(req('POST', '/homework/add', 's3creX'))!.status).toBe(401);
    expect(g.check(req('POST', '/homework/add', 'short'))!.status).toBe(401);
  }
});

test('gate, warn mode: a tokenless call is served, counted and logged once an hour per route', async () => {
  const lines: string[] = []; let t = 1_000;
  const g = makeWorkerAuthGate({ token: 's3cret', mode: 'warn', log: (l) => lines.push(l), now: () => t });
  expect(g.check(req('POST', '/worknote/set'))).toBeNull();
  t += 60_000;
  expect(g.check(req('POST', '/worknote/set'))).toBeNull();
  expect(g.check(req('GET', '/stats'))).toBeNull();
  expect(lines).toHaveLength(2);
  expect(lines[0]).toContain('POST /worknote/set');
  expect(lines.join('\n')).not.toContain('s3cret');
  t += 3_600_000;
  g.check(req('POST', '/worknote/set'));
  expect(lines).toHaveLength(3);
  const r = g.report();
  expect(r).toEqual({ mode: 'warn', armed: true, tokenless: { 'POST /worknote/set': { count: 3, last_at: t }, 'GET /stats': { count: 1, last_at: 61_000 } }, refused: {} });
});

test('gate, enforce mode: a tokenless call is 401 with a message that says what to do', async () => {
  const g = makeWorkerAuthGate({ token: 's3cret', mode: 'enforce', log: () => {} });
  const r = g.check(req('POST', '/homework/add'))!;
  expect(r.status).toBe(401);
  const body = await r.json() as { error: string; detail: string };
  expect(body.error).toBe('worker_auth_required');
  expect(body.detail).toContain('restart it');
  expect(g.report().tokenless).toEqual({});
});

test('gate: internal routes (/_…) never accept a missing token, even in warn mode', () => {
  const g = makeWorkerAuthGate({ token: 's3cret', mode: 'warn', log: () => {} });
  expect(alwaysEnforced('/homework/_internal')).toBe(true);
  expect(alwaysEnforced('/homework/add')).toBe(false);
  expect(g.check(req('POST', '/homework/_internal'))!.status).toBe(401);
  expect(g.check(req('POST', '/homework/_internal', 's3cret'))).toBeNull();
});

test('gate without a token (the file could not be made): a sent token is 503, tokenless follows the mode', () => {
  const warn = makeWorkerAuthGate({ token: null, mode: 'warn', log: () => {} });
  expect(warn.check(req('POST', '/remember', 'anything'))!.status).toBe(503);
  expect(warn.check(req('POST', '/remember'))).toBeNull();
  expect(warn.report().armed).toBe(false);
  expect(makeWorkerAuthGate({ token: null, mode: 'enforce' }).check(req('POST', '/remember'))!.status).toBe(401);
  expect(warn.check(req('GET', '/health'))).toBeNull();
});

test('MCP tools and the CLI client send the token from CONFIG_DIR/worker.token', async () => {
  const token = ensureWorkerToken();   // the preload's scratch home: WORKER_TOKEN_PATH is never the real one here
  expect(WORKER_TOKEN_PATH).toContain('cm-test-home-');
  const seen: Array<string | null> = [];
  const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (r) => { if (new URL(r.url).pathname !== '/health') seen.push(r.headers.get(WORKER_TOKEN_HEADER)); return Response.json({ items: [], results: [] }); } });   // /health (callWorker's preflight) is open by design
  const prev = process.env.CAPTAIN_MEMO_WORKER_PORT;
  process.env.CAPTAIN_MEMO_WORKER_PORT = String(srv.port);
  try {
    const deps = { workerBase: `http://127.0.0.1:${srv.port}`, sessionId: 's', cwd: () => '/' };
    await dispatchTool('search_memory', { query: 'x' }, deps);
    await dispatchTool('todo_list', {}, deps);
    const client = await import(`../../src/cli/client.ts?auth=${Date.now()}`) as typeof import('../../src/cli/client.ts');
    await client.workerGet('/stats');
    await client.workerPost('/remember', {});
    await client.workerGetOptional('/stats', 2_000);
    expect(seen).toEqual([token, token, token, token, token]);
  } finally {
    if (prev === undefined) delete process.env.CAPTAIN_MEMO_WORKER_PORT; else process.env.CAPTAIN_MEMO_WORKER_PORT = prev;
    srv.stop(true);
  }
});

test('hook workerFetch sends the token', async () => {
  const token = ensureWorkerToken();
  const seen: Array<string | null> = [];
  const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (r) => { seen.push(r.headers.get(WORKER_TOKEN_HEADER)); return Response.json({}); } });
  const prev = process.env.CAPTAIN_MEMO_WORKER_PORT;
  process.env.CAPTAIN_MEMO_WORKER_PORT = String(srv.port);
  try {
    const { workerFetch } = await import(`../../src/hooks/shared.ts?auth=${Date.now()}`) as typeof import('../../src/hooks/shared.ts');
    expect((await workerFetch('/worknote/set', { method: 'POST', body: {}, timeoutMs: 2_000 })).ok).toBe(true);
    expect((await workerFetch('/stats', { timeoutMs: 2_000 })).ok).toBe(true);
    expect(seen).toEqual([token, token]);
  } finally {
    if (prev === undefined) delete process.env.CAPTAIN_MEMO_WORKER_PORT; else process.env.CAPTAIN_MEMO_WORKER_PORT = prev;
    srv.stop(true);
  }
});

test('doctor verdict: missing file, loose perms, refused token, tokenless callers, clean', () => {
  const base = { token: true, looseMode: false, statsStatus: null, now: 100_000_000 };
  expect(workerAuthVerdict({ ...base, token: false }).status).toBe('FAIL');
  expect(workerAuthVerdict({ ...base, looseMode: true }).status).toBe('WARN');
  expect(workerAuthVerdict({ ...base, statsStatus: 401 }).status).toBe('FAIL');
  expect(workerAuthVerdict({ ...base, report: { mode: 'warn', armed: false, tokenless: {} } }).status).toBe('FAIL');
  const stale = { 'GET /stats': { count: 4, last_at: 1 } };
  expect(workerAuthVerdict({ ...base, report: { mode: 'warn', armed: true, tokenless: stale } }).status).toBe('PASS');
  const live = workerAuthVerdict({ ...base, report: { mode: 'warn', armed: true, tokenless: { 'POST /worknote/set': { count: 2, last_at: 99_999_000 } } } });
  expect(live.status).toBe('WARN');
  expect(live.detail).toContain('POST /worknote/set x2');
  expect(workerAuthVerdict({ ...base, report: { mode: 'enforce', armed: true, tokenless: {} } }).status).toBe('PASS');
  const ok = workerAuthVerdict({ ...base, report: { mode: 'enforce', armed: true, tokenless: {}, refused: { 'GET /stats': { count: 1, last_at: 1 } } } });
  expect(ok.status).toBe('PASS');
  expect(ok.detail).toContain('enforce');
  const refused = workerAuthVerdict({ ...base, report: { mode: 'enforce', armed: true, tokenless: {}, refused: { 'POST /remember': { count: 3, last_at: 99_999_000 } } } });
  expect(refused.status).toBe('WARN');
  expect(refused.detail).toContain('POST /remember x3');
  expect(refused.remedy).toContain('worker.token');
  expect(refused.remedy).toContain('CAPTAIN_MEMO_WORKER_AUTH=warn');
  expect(live.detail).toContain('warn mode');
  expect(live.remedy).toContain('worker.token');
});
