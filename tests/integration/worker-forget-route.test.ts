// POST /forget over the worker's HTTP, observation side: preview counts, apply deletes, a second preview finds nothing.
// The memory-file side of the same route is covered by tests/unit/forget.test.ts and the CLI.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { startWorker, type WorkerHandle } from '../../src/worker/index.ts';
import { workerAuthHeaders } from '../../src/shared/worker-auth.ts';
import { ObservationsStore } from '../../src/worker/observations-store.ts';
import { MetaStore } from '../../src/worker/meta.ts';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

let worker: WorkerHandle;
let base = '';
const dir = mkdtempSync(join(tmpdir(), 'cm-forget-route-'));
const now = Math.floor(Date.now() / 1000);
beforeAll(async () => {
  const seed = new ObservationsStore(join(dir, 'observations.db'));
  const row = { session_id: 's1', project_id: 'p1', prompt_number: 1, type: 'bugfix' as const, title: 't', narrative: 'n',
    facts: [], concepts: [], files_read: [], files_modified: [], branch: null, origin_agent: null, work_tokens: null };
  const ids = [seed.insert({ ...row, created_at_epoch: now - 120 }), seed.insert({ ...row, created_at_epoch: now - 60 }),
    seed.insert({ ...row, created_at_epoch: now - 10_000 })];
  seed.close();
  // each observation has an indexed document, as the worker's ingest leaves it
  const m = new MetaStore(join(dir, 'meta.db'));
  for (const id of ids) {
    const docId = m.upsertDocument({ source_path: `observation:test-project:${id}`, channel: 'observation', project_id: 'test-project', sha: 'x', mtime_epoch: 1, metadata: {} });
    m.replaceChunksForDocument(docId, [{ chunk_id: `observation:${id}:abc`, text: 't', sha: 'x', position: 0, metadata: {} }]);
  }
  m.close();
  worker = await startWorker({
    port: 0, projectId: 'test-project', metaDbPath: join(dir, 'meta.db'),
    embedderEndpoint: 'http://localhost:0/unused', embedderModel: 'fake',
    vectorDbPath: ':memory:', embeddingDimension: 8, skipEmbed: true,
    observationsDbPath: join(dir, 'observations.db'), observationQueueDbPath: join(dir, 'queue.db'),
  });
  base = `http://localhost:${worker.port}`;
});
afterAll(async () => { await worker.stop(); });

const post = (body: unknown) => fetch(base + '/forget', { method: 'POST', headers: { 'content-type': 'application/json', ...workerAuthHeaders() },
  body: JSON.stringify(body) });
const win = (extra: Record<string, unknown> = {}) => post({ since: now - 3600, until: now, ...extra }).then((r) => r.json());

test('preview, apply, then nothing left in the window; a bad window or an unknown observation is refused', async () => {
  expect(await win({ dry_run: true })).toEqual({ ok: true, dry_run: true, scope: 'window', observations: 2, themes: 0, queued: 0 });
  expect(await win()).toEqual({ ok: true, dry_run: false, scope: 'window', observations: 2, themes: 0, queued: 0 });
  expect(await win({ dry_run: true })).toEqual({ ok: true, dry_run: true, scope: 'window', observations: 0, themes: 0, queued: 0 });
  expect((await post({ since: now - 8 * 86_400, until: now })).status).toBe(400);   // reaches back past 7 days
  expect((await post({ since: now + 10, until: now + 60 })).status).toBe(400);      // starts in the future
  expect((await post({ since: now - 60 })).status).toBe(400);                       // half a window
  expect((await post({ doc_id: 'observation:999:zz' })).status).toBe(404);
}, 30_000);

test('one observation by its doc_id: previewed, then deleted, and its index document goes behind the reply', async () => {
  const id = 'observation:3:abc';   // the old row, outside the window above
  expect(await (await post({ doc_id: id, dry_run: true })).json()).toEqual({ ok: true, dry_run: true, scope: 'observation', observations: 1, themes: 0, queued: 0 });
  expect(await (await post({ doc_id: id })).json()).toEqual({ ok: true, dry_run: false, scope: 'observation', observations: 1, themes: 0, queued: 0 });
  expect((await post({ doc_id: id })).status).toBe(404);   // already gone
  const m = new MetaStore(join(dir, 'meta.db'));
  try {
    for (let i = 0; i < 50 && (m.getDocument('observation:test-project:3') || m.getDocument('observation:test-project:1') || m.getKv('forget_pending_ids')); i++) await new Promise((r) => setTimeout(r, 100));
    expect(m.getDocument('observation:test-project:3')).toBeNull();
    expect(m.getDocument('observation:test-project:1')).toBeNull();   // the window's rows too
    expect(m.getKv('forget_pending_ids')).toBeNull();
  } finally { m.close(); }
}, 30_000);
