import { test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync } from 'fs';
import { Database } from 'bun:sqlite';
import { join } from 'path';
import { tmpdir } from 'os';
import { startWorker, type WorkerHandle } from '../../src/worker/index.ts';
import { rmWorkDir } from '../support/worker-temp.ts';

let port = 0;
let worker: WorkerHandle;
let workDir: string;

// The observation-channel documents rows, read straight from the meta db: the Hit shape the HTTP
// search endpoints return carries no project_id on this line, so the row itself is the thing to check.
function observationProjectIds(): string[] {
  const db = new Database(join(workDir, 'meta.db'), { readonly: true });
  try {
    return (db.query("SELECT project_id FROM documents WHERE channel = 'observation' ORDER BY project_id").all() as Array<{ project_id: string }>).map((r) => r.project_id);
  } finally { db.close(); }
}

beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'captain-memo-projscope-'));
  worker = await startWorker({
    port: 0,
    projectId: 'default',
    metaDbPath: join(workDir, 'meta.db'),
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
    observationTickMs: 0,
  });
  port = worker.port;
});

afterEach(async () => {
  await worker.stop();
  rmWorkDir(workDir);
});

async function seedObservation(projectId: string, sessionId: string, needle: string): Promise<void> {
  await fetch(`http://localhost:${port}/observation/enqueue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session_id: sessionId, project_id: projectId, prompt_number: 1,
      tool_name: 'Edit', tool_input_summary: `working on ${needle}`, tool_result_summary: 'ok',
      files_read: [], files_modified: [`${needle}.ts`], ts_epoch: 1_700_000_000,
    }),
  });
  await fetch(`http://localhost:${port}/observation/flush`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session_id: sessionId }),
  });
}

test('ingestObservation writes the OBSERVATION\'s own project_id to the documents row, not the worker\'s configured project_id', async () => {
  // Regression test for a bug: ingestObservation's meta.upsertDocument call
  // hardcoded project_id: opts.projectId (this worker's own fixed, single configured project)
  // instead of project_id: obs.project_id (the real per-observation project captured at
  // hook-capture time). Every observation ever indexed into the search-facing `documents` table
  // reported the SAME project_id regardless of which real project produced it.
  //
  // This worker is configured with projectId: 'default' (see beforeEach) — neither project seeded
  // below is 'default', so if the bug regresses, BOTH hits collapse to 'default' below.
  //
  // worker.store is the separate observations.db store whose insert() was never buggy (it already
  // used head.project_id correctly); only the meta-store documents row carried the wrong project.
  await seedObservation('captain-memo', 's5', 'glimmer captain');
  await seedObservation('talq', 's6', 'glimmer talq');

  // The collapse guard: under the bug both rows carry the worker's own 'default'.
  expect(observationProjectIds()).toEqual(['captain-memo', 'talq']);
});

test('/reindex --force on the observation channel writes the OBSERVATION\'s own project_id, not the worker\'s configured project_id', async () => {
  // Regression test for the /reindex sibling of the ingestObservation fix: the observation-batch
  // flushBatch closure inside the /reindex endpoint (channel: 'observation') had the SAME
  // bug as ingestObservation — its meta.upsertDocument call hardcoded
  // project_id: opts.projectId (this worker's own fixed, single configured project)
  // instead of project_id: p.obs.project_id (the real per-observation project). Unlike
  // ingestObservation, this path is reachable any time via a normal HTTP POST /reindex,
  // and it iterates ALL observations across ALL projects (obsStore.iterateAll() is not
  // project-scoped) — so an unfixed --force reindex would silently stamp EVERY
  // observation in the corpus with the worker's own project_id, reopening the exact
  // "every observation reports project 'default'" collapse for any worker that ever
  // reindexes.
  //
  // This worker is configured with projectId: 'default' (see beforeEach) — neither
  // project seeded below is 'default', so if the bug regresses, BOTH hits collapse to
  // 'default' after the reindex.
  await seedObservation('captain-memo', 's7', 'flumox captain');
  await seedObservation('talq', 's8', 'flumox talq');

  const reindexRes = await fetch(`http://localhost:${port}/reindex`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ channel: 'observation', force: true }),
  });
  expect(reindexRes.status).toBe(200);

  // The collapse guard: under the bug both rows carry the worker's own 'default'.
  expect(observationProjectIds()).toEqual(['captain-memo', 'talq']);
});
