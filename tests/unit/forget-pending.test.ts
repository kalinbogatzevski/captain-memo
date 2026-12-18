import { test, expect } from 'bun:test';
import { MetaStore } from '../../src/worker/meta.ts';
import { FORGET_KV, readForgetPending, queueForgetIds, clearForgetPendingIfEmpty } from '../../src/worker/forget-window.ts';

/** A kv that fails its first `failReads` reads, like a DB that is busy or locked. */
function flakyKv(initial: string | null, failReads: number) {
  let value = initial; let reads = 0;
  return {
    getKv: (_k: string) => { if (reads++ < failReads) throw new Error('database is locked'); return value; },
    setKv: (_k: string, v: string) => { value = v; },
    deleteKv: (_k: string) => { value = null; },
    get value() { return value; },
  };
}

test('a getKv that throws once does not lose the pending ids: nothing is written, the retry merges them', () => {
  const kv = flakyKv(JSON.stringify([1, 2, 3]), 1);
  expect(() => queueForgetIds(kv, [4])).toThrow('locked');
  expect(JSON.parse(kv.value!)).toEqual([1, 2, 3]);   // not overwritten with [4]
  queueForgetIds(kv, [4]);
  expect(JSON.parse(kv.value!)).toEqual([1, 2, 3, 4]);
});

test('the cleanup deletes the key only after a successful read of an empty list', () => {
  const kv = flakyKv(JSON.stringify([7]), 1);
  expect(() => clearForgetPendingIfEmpty(kv)).toThrow('locked');
  expect(kv.value).toBe(JSON.stringify([7]));   // a failed read is not "empty"
  expect(clearForgetPendingIfEmpty(kv)).toBe(false);   // read ok, one id pending: kept
  const empty = flakyKv('[]', 0);
  expect(clearForgetPendingIfEmpty(empty)).toBe(true);
  expect(empty.value).toBeNull();
});

test('only a JSON parse failure reads as an empty list; a missing key too', () => {
  expect(readForgetPending(flakyKv('not json', 0))).toEqual([]);
  expect(readForgetPending(flakyKv('{"a":1}', 0))).toEqual([]);
  expect(readForgetPending(flakyKv(null, 0))).toEqual([]);
  expect(readForgetPending(flakyKv('[5,"x",6]', 0))).toEqual([5, 6]);
});

test('against a real MetaStore', () => {
  const meta = new MetaStore(':memory:');
  queueForgetIds(meta, [1, 2]); queueForgetIds(meta, [2, 3]);
  expect(readForgetPending(meta)).toEqual([1, 2, 3]);
  expect(meta.getKv(FORGET_KV)).toBe('[1,2,3]');
  meta.close();
});
