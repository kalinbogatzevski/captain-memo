import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync, statSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { Database } from 'bun:sqlite';
import { ObservationQueue, moveDoneRows } from '../../src/worker/observation-queue.ts';
import type { RawObservationEvent } from '../../src/shared/types.ts';
import { BOOT_SLACK_MS } from '../support/worker-boot.ts';

// observation_queue once never deleted anything — markDone only flipped a status. One live install reached
// 235,899 done rows in a 610.9 MB queue.db, all of it work already finished and written to
// observations.db. It grows forever on every install.
//
// The one thing that reads finished turns is dedupePending, which uses them to recognise "this turn was
// already summarised". So retention is a real trade, not free: prune too eagerly and the repair tool
// goes blind. The window is generous by default and configurable, and the repair still catches
// duplicate-of-pending regardless.
function q() {
  const dir = mkdtempSync(join(tmpdir(), 'cm-ret-'));
  return { queue: new ObservationQueue(join(dir, 'queue.db')), dir, path: join(dir, 'queue.db') };
}
const ev = (s: string, p: number): RawObservationEvent => ({
  session_id: s, project_id: 'p', prompt_number: p, tool_name: 't',
  tool_input_summary: 'x'.repeat(500), tool_result_summary: 'y'.repeat(500),
  files_read: [], files_modified: [], ts_epoch: 0, origin_agent: 'codex',
});
const DAY = 86_400;

test('prunes done rows older than the window, keeps recent ones', () => {
  const { queue, dir } = q();
  const now = Math.floor(Date.now() / 1000);
  const old = queue.enqueue(ev('s1', 1));
  const recent = queue.enqueue(ev('s1', 2));
  queue.takeBatch(10);
  queue.markDone([old, recent]);
  queue._setDoneAt('s1', 1, now - 30 * DAY);      // finished a month ago
  queue._setDoneAt('s1', 2, now - 1 * DAY);    // finished yesterday

  expect(queue.pruneDone(now - 14 * DAY, true)).toBe(1);   // a dry run counts and removes nothing
  expect(queue.doneCount()).toBe(2);
  const removed = queue.pruneDone(now - 14 * DAY);
  expect(removed).toBe(1);
  expect(queue.doneCount()).toBe(1);
  queue.close();   // Windows cannot unlink an open file; POSIX can, which hid this
  rmSync(dir, { recursive: true, force: true });
});

test('NEVER prunes pending, processing, or failed work', () => {
  const { queue, dir } = q();
  const now = Math.floor(Date.now() / 1000);
  queue.enqueue(ev('s1', 1));                       // pending
  const inflight = queue.enqueue(ev('s1', 2));
  queue.takeBatch(1);                               // one row now processing
  expect(queue.pruneDone(now + DAY)).toBe(0);       // window covers everything, yet nothing goes
  expect(queue.pendingCount()).toBeGreaterThan(0);
  expect(inflight).toBeGreaterThan(0);
  queue.close();   // Windows cannot unlink an open file; POSIX can, which hid this
  rmSync(dir, { recursive: true, force: true });
});

test('reclaims disk — a DELETE alone leaves the file just as large', () => {
  const { queue, dir, path } = q();
  const now = Math.floor(Date.now() / 1000);
  const ids: number[] = [];
  // 600 rather than 2000: the point is that VACUUM+checkpoint actually shrinks the file, and
  // 600 proves it decisively (876 KB -> 24 KB, ratio 0.028). 2000 pushed the Windows CI runner
  // past the 30s test timeout on I/O alone — a slow disk, not a broken reclaim.
  for (let i = 0; i < 600; i++) ids.push(queue.enqueue(ev('s' + i, 1)));
  queue.takeBatch(5000); queue.markDone(ids);
  for (let i = 0; i < 600; i++) queue._setDoneAt('s' + i, 1, now - 30 * DAY);
  const before = statSync(path).size;

  queue.pruneDone(now - 14 * DAY);
  expect(queue.reclaim()).toBe(true);        // checkpoint completed: nothing else had the file open
  const after = statSync(path).size;

  expect(queue.doneCount()).toBe(0);
  expect(after).toBeLessThan(before / 2);   // the file actually shrank, not just the row count
  queue.close();   // Windows cannot unlink an open file; POSIX can, which hid this
  rmSync(dir, { recursive: true, force: true });
// Its own timeout: ~2 s idle but 5.6-8.7 s at load 4-5 (2026-09-27), so a bare `bun test`'s 5 s default failed it on
// a busy host. Plus BOOT_SLACK_MS: an explicit timeout overrides CI's Windows --timeout 90000, and this test's I/O is
// what the slow Windows disk stalls.
}, 30_000 + BOOT_SLACK_MS);

test('reclaim reports a checkpoint another connection blocked, instead of claiming the space came back', () => {
  const { queue, dir, path } = q();
  queue.enqueue(ev('s', 1));
  const reader = new Database(path);
  reader.exec('BEGIN');
  reader.query('SELECT COUNT(*) FROM observation_queue').get();   // an open read snapshot pins the WAL
  expect(queue.reclaim()).toBe(false);
  reader.exec('COMMIT'); reader.close();
  expect(queue.reclaim()).toBe(true);
  queue.close();
  rmSync(dir, { recursive: true, force: true });
}, 30_000 + BOOT_SLACK_MS);

test('finished work gives its pages back to new work: the file does not grow with every turn', () => {
  const { queue, dir, path } = q();
  const pages = () => { const db = new Database(path, { readonly: true }); const n = (db.query('PRAGMA page_count').get() as { page_count: number }).page_count; db.close(); return n; };
  const round = (r: number) => {
    for (let i = 0; i < 100; i++) queue.enqueue(ev('s', r * 100 + i));
    queue.markDone(queue.takeBatch(100).map((x) => x.id));
  };
  round(0);
  const first = pages();
  for (let r = 1; r <= 10; r++) round(r);
  expect(queue.doneCount()).toBe(1100);            // every turn is still known
  expect(pages()).toBeLessThan(first * 2);         // trimmed in place, the rows alone took ~10x
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

test("an older version's done rows: read by dedupe, pruned by age, moved over by vacuum", () => {
  const { queue, dir, path } = q();
  const now = Math.floor(Date.now() / 1000);
  for (const [p, age] of [[1, 30], [2, 1], [2, 0]] as const) {
    const id = queue.enqueue(ev('s1', p));
    const db = new Database(path);
    db.query("UPDATE observation_queue SET status = 'done', processed_at_epoch = ?1, created_at_epoch = ?1, payload = json_object('session_id', 's1', 'prompt_number', ?2) WHERE id = ?3").run(now - age * DAY, p, id);
    db.close();
  }
  queue.enqueue({ ...ev('s1', 2), source: 'capture:codex' });
  expect(queue.dedupePending().duplicate_of_done).toBe(1);
  expect(queue.pruneDone(now - 14 * DAY)).toBe(1);
  const db = new Database(path);
  expect(moveDoneRows(db)).toBe(2);                // two rows of one turn
  expect(moveDoneRows(db)).toBe(0);
  expect(db.query('SELECT session_id, prompt_number, done_at_epoch FROM observation_done').all()).toEqual([{ session_id: 's1', prompt_number: 2, done_at_epoch: now }]);
  db.close();
  expect(queue.pendingCount()).toBe(1);
  expect(queue.dedupePending({ apply: true }).duplicate_of_done).toBe(1);
  expect(queue.pendingCount()).toBe(0);
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});
