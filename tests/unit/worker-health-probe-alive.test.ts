// probeWorkerAlive — what the UserPromptSubmit self-heal asks before a destructive reclaim. /health answers 503
// while the writer thread's heartbeat is >5 s old, which is a BUSY worker (2026-10-13: 13 stalls in 8 minutes,
// longest 16 s); the old probe read that 503 as "down", restarted a live worker, and the restart re-opened the
// startup indexing burst that stalls it again.
import { test, expect } from 'bun:test';
import { probeWorkerAlive, probeWorkerState, confirmWorkerAlive, SILENT_WORKER_CONFIRM_MS, WORKER_WEDGED_AFTER_MS, type WorkerState } from '../../src/shared/worker-health-probe.ts';
import { healthFromHeartbeat } from '../../src/worker/health-heartbeat.ts';

function fakeHealth(res: () => Response) {
  return Bun.serve({ port: 0, fetch: () => res() });
}
// The 503 body exactly as the worker builds it (threaded-main.ts /health), so a change to the degraded text is caught here.
function stalledFor(ms: number, instance: unknown = 4242) {
  const v = healthFromHeartbeat({ lastBeatMs: 1_000_000, busyOp: 'http /observation/enqueue' }, 1_000_000 + ms);
  return Response.json({ healthy: false, degraded: v.degraded, instance }, { status: 503 });
}

test('a serving worker is alive', async () => {
  const srv = fakeHealth(() => Response.json({ healthy: true, instance: 1 }));
  try { expect(await probeWorkerAlive(srv.port!, 1000)).toBe(true); } finally { srv.stop(true); }
});

test('a busy worker (503, writer stalled 5.6 s) is alive: it must not be restarted', async () => {
  const srv = fakeHealth(() => stalledFor(5_591));
  try { expect(await probeWorkerAlive(srv.port!, 1000)).toBe(true); } finally { srv.stop(true); }
});

test('the longest stall seen in the field (63.5 s) is still alive', async () => {
  const srv = fakeHealth(() => stalledFor(63_500));
  try { expect(await probeWorkerAlive(srv.port!, 1000)).toBe(true); } finally { srv.stop(true); }
});

test('an engine unresponsive past the wedge limit is not alive: reclaim as before', async () => {
  const srv = fakeHealth(() => stalledFor(WORKER_WEDGED_AFTER_MS + 1));
  try { expect(await probeWorkerAlive(srv.port!, 1000)).toBe(false); } finally { srv.stop(true); }
});

test('a 503 with no `instance` (older worker, or not ours) is not called alive', async () => {
  const srv = fakeHealth(() => Response.json({ healthy: false, degraded: 'engine unresponsive 6000ms (idle)' }, { status: 503 }));
  try { expect(await probeWorkerAlive(srv.port!, 1000)).toBe(false); } finally { srv.stop(true); }
});

test('nothing listening is not alive', async () => {
  const srv = Bun.serve({ port: 0, fetch: () => new Response('') }); const port = srv.port!; srv.stop(true);
  expect(await probeWorkerAlive(port, 500)).toBe(false);
});

// #14: the single-threaded worker blocked for 6.1 s on its first lookup and the hook force-killed it.
test('a worker that takes the connection but does not answer is silent, not down', async () => {
  const srv = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
  try { expect(await probeWorkerState(srv.port!, 200)).toBe('silent'); } finally { srv.stop(true); }
});

/** Runs confirmWorkerAlive on a fake clock; each probe takes `cost` ms. Returns the verdict and the time it took. */
async function confirm(stateAt: (ms: number) => WorkerState, cost: (s: WorkerState) => number) {
  let clock = 0;
  const alive = await confirmWorkerAlive(async () => { const s = stateAt(clock); clock += cost(s); return s; }, SILENT_WORKER_CONFIRM_MS, async (ms) => { clock += ms; }, () => clock);
  return { alive, ms: clock };
}
const COST = (s: WorkerState) => (s === 'silent' ? 3000 : 5);

test('a worker blocked for 6 s is alive: it answers the next probe and is not restarted', async () => {
  expect((await confirm((t) => (t < 6_100 ? 'silent' : 'alive'), COST)).alive).toBe(true);
});

test('a refused connection is confirmed quickly', async () => {
  const r = await confirm(() => 'down', COST);
  expect(r.alive).toBe(false);
  expect(r.ms).toBeLessThan(1_500);
});

test('a worker that never answers is still reclaimed, once the limit is reached', async () => {
  const r = await confirm(() => 'silent', COST);
  expect(r.alive).toBe(false);
  expect(r.ms).toBeGreaterThanOrEqual(SILENT_WORKER_CONFIRM_MS);
  expect(r.ms).toBeLessThan(SILENT_WORKER_CONFIRM_MS + 3_500);
});
