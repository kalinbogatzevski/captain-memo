import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { workerBaseUrl } from '../../src/shared/paths.ts';
import { workerAuthHeaders } from '../../src/shared/worker-auth.ts';

const env = (k: string): string | undefined => process.env[k];
const saved = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
afterEach(() => { for (const k of ['NO_PROXY', 'no_proxy'] as const) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });

test('the worker is reached at the address it binds, past any proxy, and an existing NO_PROXY list is kept', () => {
  delete process.env.no_proxy; process.env.NO_PROXY = 'localhost, intra.example';
  expect(workerBaseUrl(39901)).toBe('http://127.0.0.1:39901');
  workerBaseUrl(39901);
  for (const k of ['NO_PROXY', 'no_proxy']) expect(env(k)).toBe('localhost,intra.example,127.0.0.1');   // a list under one name is not hidden by the other
  process.env.NO_PROXY = '*';
  workerBaseUrl(39901);
  expect(env('no_proxy')).toBe('*');
});

test('whoever asks for the token header is exempt from the proxy, however it spelled the URL', () => {
  delete process.env.NO_PROXY; delete process.env.no_proxy;
  workerAuthHeaders('/nonexistent/worker.token');
  expect(env('NO_PROXY')).toBe('127.0.0.1');
});

test('a NO_PROXY in worker.env still counts when the worker URL was built before the file was read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-noproxy-'));
  try {
    writeFileSync(join(dir, 'worker.env'), 'NO_PROXY=intra.example\n');
    const shared = pathToFileURL(join(import.meta.dir, '../../src/shared')).href;   // a bare Windows path loses its backslashes inside the import string
    const { NO_PROXY: _a, no_proxy: _b, ...rest } = process.env;
    const r = Bun.spawnSync([process.execPath, '-e', `import { workerBaseUrl } from '${shared}/paths.ts'; import { loadWorkerEnv } from '${shared}/worker-env.ts'; workerBaseUrl(1); loadWorkerEnv(); console.log(process.env.NO_PROXY, process.env.no_proxy)`],
      { env: { ...rest, CAPTAIN_MEMO_CONFIG_DIR: dir }, timeout: 20_000 });
    const list = r.stdout.toString().trim().split(' ');
    expect(list).toHaveLength(2);
    for (const l of list) expect(l.split(',').sort()).toEqual(['127.0.0.1', 'intra.example']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Every URL to the worker carries its token. localhost can resolve to ::1, which the worker does not hold.
test('no source file builds a URL to a port on localhost', () => {
  const src = join(import.meta.dir, '../../src');
  const hits: string[] = [];
  const walk = (d: string): void => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.ts') && readFileSync(p, 'utf8').includes('http://localhost:${')) hits.push(p); } };
  walk(src);
  expect(hits).toEqual([]);
});
