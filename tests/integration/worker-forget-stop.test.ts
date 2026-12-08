// stop() drains the paced forget cleanup. It used to close the stores under the cleanup's sleep, and the next slice threw
// "Cannot use a closed database" from a timer: an unhandled rejection, pinned on whichever test ran next (2026-12-08).
import { test, expect } from 'bun:test';
import { startWorker } from '../../src/worker/index.ts';
import { MetaStore } from '../../src/worker/meta.ts';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

test('stop() waits for a running forget cleanup, and what is left stays queued for the next start', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-forget-stop-'));
  const metaDbPath = join(dir, 'meta.db');
  const seed = new MetaStore(metaDbPath);
  // 10,000 ids are 200 slices of at least 20 ms each: the cleanup a restart resumes is still running when stop() comes.
  seed.setKv('forget_pending_ids', JSON.stringify(Array.from({ length: 10_000 }, (_, i) => i + 1)));
  seed.close();
  const errors: unknown[] = [];
  const onRejection = (e: unknown) => { errors.push(e); };
  process.on('unhandledRejection', onRejection);
  try {
    const worker = await startWorker({
      port: 0, projectId: 'test-project', metaDbPath,
      embedderEndpoint: 'http://localhost:0/unused', embedderModel: 'fake',
      vectorDbPath: ':memory:', embeddingDimension: 8, skipEmbed: true,
      observationsDbPath: join(dir, 'observations.db'), observationQueueDbPath: join(dir, 'queue.db'),
    });
    await worker.stop();
    await Bun.sleep(200);
    expect(errors).toEqual([]);
  } finally {
    process.off('unhandledRejection', onRejection);
  }
  const after = new MetaStore(metaDbPath);
  const left = JSON.parse(after.getKv('forget_pending_ids') ?? '[]') as number[];
  after.close();
  expect(left.length).toBeGreaterThan(0);
}, 30_000);
