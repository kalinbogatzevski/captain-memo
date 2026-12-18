// A forgotten observation's text must not be served by get_full while the paced index cleanup still holds its document
// (search hides it at once through hiddenAmong; get_full read the chunk straight from meta), and a cleanup slice that
// throws must retry on a timer instead of ending as an unhandled rejection.
import { test, expect, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { startWorker, type WorkerHandle } from '../../src/worker/index.ts';
import { MetaStore } from '../../src/worker/meta.ts';
import { ObservationsStore } from '../../src/worker/observations-store.ts';
import { workerAuthHeaders } from '../../src/shared/worker-auth.ts';
import { rmWorkDir } from '../support/worker-temp.ts';

const dir = mkdtempSync(join(tmpdir(), 'cm-forget-getfull-'));
let worker: WorkerHandle | undefined;
afterAll(async () => { await worker?.stop(); rmWorkDir(dir); });

const PROJECT = 'gf-project';
const row = { session_id: 's1', project_id: 'p1', prompt_number: 1, type: 'bugfix' as const, title: 'keep', narrative: 'n',
  facts: [], concepts: [], files_read: [], files_modified: [], branch: null, origin_agent: null, work_tokens: null };

function seedObservationDoc(meta: MetaStore, id: number, text: string): string {
  const docId = meta.upsertDocument({ source_path: `observation:${PROJECT}:${id}`, channel: 'observation', project_id: PROJECT,
    sha: `sha-${id}`, mtime_epoch: 1, metadata: {} });
  meta.replaceChunksForDocument(docId, [{ chunk_id: `observation:${PROJECT}:${id}:0`, text, sha: `c-${id}`, position: 0, metadata: { observation_id: id } }]);
  return `observation:${PROJECT}:${id}:0`;
}

test('get_full: a live observation is served, a forgotten one whose index document is still there is not_found', async () => {
  const obsPath = join(dir, 'observations.db');
  const metaPath = join(dir, 'meta.db');
  const obs = new ObservationsStore(obsPath);
  const liveId = obs.insert({ ...row, created_at_epoch: 100 });
  const goneId = obs.insert({ ...row, created_at_epoch: 200 });
  obs.forget([goneId]);   // the row is deleted; its document is what the paced cleanup has not reached yet
  obs.close();
  const meta = new MetaStore(metaPath);
  const liveChunk = seedObservationDoc(meta, liveId, 'live text');
  const goneChunk = seedObservationDoc(meta, goneId, 'FORGOTTEN SECRET');
  meta.close();
  worker = await startWorker({
    port: 0, projectId: PROJECT, metaDbPath: metaPath,
    embedderEndpoint: 'http://localhost:0/unused', embedderModel: 'fake',
    vectorDbPath: ':memory:', embeddingDimension: 8, skipEmbed: true,
    observationsDbPath: obsPath, observationQueueDbPath: join(dir, 'queue.db'),
  });
  const getFull = (doc_id: string) => fetch(`http://localhost:${worker!.port}/get_full`, { method: 'POST',
    headers: { 'content-type': 'application/json', ...workerAuthHeaders() }, body: JSON.stringify({ doc_id }) });
  const live = await getFull(liveChunk);
  expect(live.status).toBe(200);
  expect(((await live.json()) as { content: string }).content).toBe('live text');
  const gone = await getFull(goneChunk);
  expect(gone.status).toBe(404);
  await worker.stop(); worker = undefined;
}, 30_000);

test('a cleanup slice that throws is retried on a timer, not left as an unhandled rejection', async () => {
  const metaPath = join(dir, 'meta-retry.db');
  const meta = new MetaStore(metaPath);
  seedObservationDoc(meta, 7, 'to drop');
  meta.setKv('forget_pending_ids', JSON.stringify([7]));
  meta.close();
  const raw = new Database(metaPath);
  raw.exec("CREATE TRIGGER boom BEFORE DELETE ON documents BEGIN SELECT RAISE(ABORT, 'boom'); END");
  const errors: unknown[] = [];
  const onRejection = (e: unknown) => { errors.push(e); };
  process.on('unhandledRejection', onRejection);
  const origErr = console.error; console.error = () => {};
  try {
    worker = await startWorker({
      port: 0, projectId: PROJECT, metaDbPath: metaPath,
      embedderEndpoint: 'http://localhost:0/unused', embedderModel: 'fake',
      vectorDbPath: ':memory:', embeddingDimension: 8, skipEmbed: true,
      observationsDbPath: join(dir, 'obs-retry.db'), observationQueueDbPath: join(dir, 'queue-retry.db'),
    });
    await Bun.sleep(2600);   // longer than one retry (2 s): the timer fires while the slice still fails and must not end the chain or drop the pending ids
    expect(errors).toEqual([]);
    const mid = new Database(metaPath, { readonly: true });
    expect((mid.query("SELECT value FROM kv WHERE key = 'forget_pending_ids'").get() as { value: string } | null)?.value).toBe('[7]');
    mid.close();
    raw.exec('DROP TRIGGER boom');   // the cause clears; the retry must now finish the job
    raw.close();
    const check = new Database(metaPath, { readonly: true });
    let left = 1;
    for (let i = 0; i < 80 && left > 0; i++) {
      left = (check.query("SELECT COUNT(*) AS n FROM documents WHERE source_path = ?").get(`observation:${PROJECT}:7`) as { n: number }).n;
      if (left > 0) await Bun.sleep(100);
    }
    check.close();
    expect(left).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    console.error = origErr;
    process.off('unhandledRejection', onRejection);
  }
}, 30_000);
