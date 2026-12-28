// FORGET by time window / one observation: the store and queue engine, and the window limits.
import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { forgetWindowError, FORGET_MAX_WINDOW_SEC } from '../../src/worker/forget-window.ts';
import { ObservationsStore } from '../../src/worker/observations-store.ts';
import { ObservationQueue } from '../../src/worker/observation-queue.ts';

const NOW = 1_800_000_000;
const base = {
  session_id: 's1', project_id: 'p1', prompt_number: 1, type: 'bugfix' as const,
  title: 't', narrative: 'n', facts: [], concepts: [], files_read: [], files_modified: [],
  created_at_epoch: NOW, branch: null, origin_agent: null, work_tokens: null,
};

test('forgetWindowError: a good window passes; empty, future-starting, future-ending and too-old ones are refused', () => {
  expect(forgetWindowError(NOW - 3600, NOW, NOW)).toBeNull();
  expect(forgetWindowError(NOW - 3600, NOW + 300, NOW)).toBeNull();                       // the slack for a clock a moment ahead
  expect(forgetWindowError(NOW - FORGET_MAX_WINDOW_SEC, NOW, NOW)).toBeNull();            // exactly 7 days
  expect(forgetWindowError(NOW - FORGET_MAX_WINDOW_SEC - 1, NOW, NOW)).not.toBeNull();    // too far back
  expect(forgetWindowError(NOW, NOW, NOW)).not.toBeNull();                                // empty window
  expect(forgetWindowError(NOW - 60, NOW + 3600, NOW)).not.toBeNull();                    // into the future
  expect(forgetWindowError(NOW + 10, NOW + 60, NOW)).not.toBeNull();                      // entirely in the future
});

test("forget: the window's rows go with what carries their text; what was folded in from other times comes back", () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-forget-'));
  const store = new ObservationsStore(join(dir, 'observations.db'));
  try {
    const old1 = store.insert({ ...base, created_at_epoch: NOW - 90_000 });
    const old2 = store.insert({ ...base, created_at_epoch: NOW - 90_000 });
    const hot = store.insert({ ...base, created_at_epoch: NOW - 600 });
    const hot2 = store.insert({ ...base, created_at_epoch: NOW - 300 });
    const theme = store.createTheme({ title: 'th', narrative: 'n', facts: [], concepts: [] }, [old1, hot], { project_id: 'p1', branch: null, atEpoch: NOW });
    store.mergeDuplicateGroup(hot2, [old2], NOW);            // an older row folded into one being forgotten
    store.linkSupersede(old2, hot2, { entityKey: 'k', olderVersion: '1', newerVersion: '2', atEpoch: NOW });

    const ids = store.idsInWindow(NOW - 3600, NOW);
    expect(ids.sort()).toEqual([hot, hot2].sort());           // the theme (dated NOW) is not picked by time
    expect(store.themesBuiltFrom(ids)).toEqual([theme]);

    const gone = store.forget(ids);
    expect(gone.sort()).toEqual([hot, hot2, theme].sort());
    expect(store.findById(hot)).toBeNull();
    expect(store.findById(theme)).toBeNull();
    expect(store.findById(old1)!.archived).toBe(false);        // the theme's other member is searchable again
    expect(store.findById(old2)!.archived).toBe(false);        // the survivor's folded member too
    expect(store.findById(old2)!.superseded_by).toBeNull();    // and no longer superseded by a row that is gone
    expect([...store.hiddenAmong([old1, hot, theme])].sort()).toEqual([hot, theme].sort());   // search drops the deleted ids
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('forgetWindow: only queued turns that still hold text, in the window; a batch in flight sees its rows gone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-forget-q-'));
  const q = new ObservationQueue(join(dir, 'queue.db'));
  const now = Math.floor(Date.now() / 1000);
  const ev = (ts: number) => ({ session_id: 's', project_id: 'p', prompt_number: 1, tool_name: 'Read', tool_input_summary: 'x',
    tool_result_summary: 'y', files_read: [], files_modified: [], ts_epoch: ts });
  try {
    const inWin = q.enqueue(ev(now - 60));
    const doneOne = q.enqueue(ev(now - 60));
    const before = q.enqueue(ev(now - 7200));
    q.markDone([doneOne]);
    const taken = q.takeBatch(10).map((r) => r.id);           // all three were pending; the take flips them to processing
    expect(taken.length).toBe(2);
    expect(q.forgetWindow(now - 3600, now, false)).toBe(1);
    expect(q.forgetWindow(now - 3600, now, true)).toBe(1);
    expect(q.allGone([inWin])).toBe(true);                     // processBatch drops that summary
    expect(q.allGone([before])).toBe(false);
    expect(q.doneCount()).toBe(1);                             // a finished turn keeps only its key; it stays
  } finally { q.close(); rmSync(dir, { recursive: true, force: true }); }
});
