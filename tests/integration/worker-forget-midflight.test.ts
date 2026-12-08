// A forget that lands while a batch of its turns is being summarised: the queued rows go first (forgetWindow), so when the
// summary comes back processBatch finds them gone (allGone) and stores nothing. Without that check the forgotten turns would
// come back as a fresh observation a moment after the forget reported them deleted.
import { test, expect, afterAll } from 'bun:test';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { startWorker, type WorkerHandle } from '../../src/worker/index.ts';
import { workerAuthHeaders } from '../../src/shared/worker-auth.ts';
import { rmWorkDir } from '../support/worker-temp.ts';

const dir = mkdtempSync(join(tmpdir(), 'cm-forget-midflight-'));
let worker: WorkerHandle | undefined;
afterAll(async () => { await worker?.stop(); rmWorkDir(dir); });

test('a summary whose turns were forgotten while it was being written is dropped, not stored', async () => {
  let entered!: () => void, release!: () => void;
  const inSummarize = new Promise<void>((r) => { entered = r; });
  const gate = new Promise<void>((r) => { release = r; });
  worker = await startWorker({
    port: 0, projectId: 'midflight', metaDbPath: ':memory:',
    embedderEndpoint: 'http://localhost:0/unused', embedderModel: 'voyage-4-nano',
    vectorDbPath: join(dir, 'vec.db'), embeddingDimension: 8, skipEmbed: true,
    observationQueueDbPath: join(dir, 'queue.db'), observationsDbPath: join(dir, 'obs.db'), pendingEmbedDbPath: join(dir, 'pending.db'),
    summarize: async () => { entered(); await gate; return { type: 'change', title: 'forgotten turn', narrative: 'n', facts: [], concepts: [] }; },
    observationTickMs: 0,
  });
  const base = `http://localhost:${worker.port}`;
  const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST',
    headers: { 'content-type': 'application/json', ...workerAuthHeaders() }, body: JSON.stringify(body) });
  const now = Math.floor(Date.now() / 1000);
  expect((await post('/observation/enqueue', { session_id: 's1', project_id: 'p1', prompt_number: 1, tool_name: 'Edit',
    tool_input_summary: 'secret', tool_result_summary: 'ok', files_read: [], files_modified: [], ts_epoch: now - 30 })).status).toBe(200);

  const flush = post('/observation/flush', { max: 10 }).then((r) => r.json() as Promise<Record<string, unknown>>);
  await inSummarize;   // the batch has taken the row and is waiting on the summariser
  const forgot = await (await post('/forget', { since: now - 3600, until: now })).json() as Record<string, unknown>;
  expect(forgot).toMatchObject({ ok: true, scope: 'window', observations: 0, queued: 1 });
  release();
  await flush;

  const after = await (await post('/forget', { since: now - 3600, until: now, dry_run: true })).json() as Record<string, unknown>;
  expect(after).toMatchObject({ observations: 0, queued: 0 });   // nothing stored, nothing left queued
}, 30_000);
