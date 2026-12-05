import { test, expect, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { packVectorIndex, vacuumRoom, VACUUM_PEAK_FACTOR } from '../../../src/cli/commands/vacuum.ts';
import { VectorStore, VEC_CHUNK_SIZE, vectorOccupancy } from '../../../src/worker/vector-store.ts';

// `captain-memo vacuum` packs a vector index that went sparse (the IVF rebalance and file re-indexes leave holes in old chunks
// that vec0 never refills) by draining compaction (VectorStore.compactSlice), and re-lays one built at another chunk size.
const DIM = 8;
const vec = (seed: number) => Array.from({ length: DIM }, (_, i) => Math.sin(seed * 0.37 + i));
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'cm-repack-')); dirs.push(d); return d; };

/** A vector db with 3 partitions where half of every older chunk is gone: 330 live in 6 chunks, 3 would do. */
async function sparseDb(): Promise<string> {
  const path = join(tmp(), 'embeddings.db');
  const s = new VectorStore({ dbPath: path, dimension: DIM });
  try {
    const all = Array.from({ length: 600 }, (_, i) => `id${i}`);
    await s.add('c', all.map((id, i) => ({ id, embedding: vec(i) })));
    s.reassignClusterBatch(all.map((id, i) => ({ chunkId: id, embedding: Float32Array.from(vec(i)), clusterId: i % 3 })));
    await s.delete('c', all.filter((_, i) => i % 2 === 0 && i < 540));
  } finally { s.close(); }
  return path;
}
const occupancy = (path: string) => { const db = new Database(path, { readonly: true }); try { return vectorOccupancy(db); } finally { db.close(); } };
/** One partition of `chunks` full chunks, then the first `gone` rows of every chunk deleted: no chunk is emptied, so none is freed. */
async function oneClusterDb(chunks: number, gone: number): Promise<string> {
  const path = join(tmp(), 'embeddings.db');
  const s = new VectorStore({ dbPath: path, dimension: DIM });
  try {
    const all = Array.from({ length: chunks * VEC_CHUNK_SIZE }, (_, i) => `n${i}`);
    await s.add('c', all.map((id, i) => ({ id, embedding: vec(i) })));
    s.reassignClusterBatch(all.map((id, i) => ({ chunkId: id, embedding: Float32Array.from(vec(i)), clusterId: 0 })));
    await s.delete('c', all.filter((_, i) => i % VEC_CHUNK_SIZE < gone));
  } finally { s.close(); }
  return path;
}
/** id -> cluster of every live row, sorted: compaction must not change it. */
const clusters = (path: string) => {
  const db = new Database(path, { readonly: true });
  try {
    return db.query('SELECT r.id, c.partition00 AS p FROM vec_chunks_p_rowids r JOIN vec_chunks_p_chunks c ON c.chunk_id = r.chunk_id ORDER BY r.id').all();
  } finally { db.close(); }
};

test('a sparse index at VEC_CHUNK_SIZE is compacted until nothing moves: fewer chunks, the same rows in the same clusters', async () => {
  const path = await oneClusterDb(4, 80);   // 48 live in each of 4 chunks: the 3 before the last are candidates (< 64)
  const before = occupancy(path)!;
  expect(before).toEqual({ live: 192, slots: 512, chunks: 4, denseChunks: 2 });
  const ids = clusters(path);

  const r = packVectorIndex(path)!;
  expect(r.relaid).toBe(0);
  expect(r.moved).toBeGreaterThan(0);
  expect(r.freedChunks).toBeGreaterThan(0);
  const after = occupancy(path)!;
  expect(after.live).toBe(192);
  expect(after.chunks).toBeLessThan(before.chunks);
  expect(clusters(path)).toEqual(ids);

  expect(packVectorIndex(path)).toEqual({ relaid: 0, moved: 0, freedChunks: 0 });   // drained: a second run has nothing to move
});

test('an index built at another chunk size is re-laid at VEC_CHUNK_SIZE', async () => {
  const path = await sparseDb();
  const s = new VectorStore({ dbPath: path, dimension: DIM });
  try {
    s.rebuildChunkLayout(VEC_CHUNK_SIZE * 2);
    expect(s.chunkCapacity()).toBe(VEC_CHUNK_SIZE * 2);
  } finally { s.close(); }
  expect(packVectorIndex(path)).toEqual({ relaid: 330, moved: 0, freedChunks: 0 });
  const s2 = new VectorStore({ dbPath: path, dimension: DIM });
  try { expect(s2.chunkCapacity()).toBe(VEC_CHUNK_SIZE); } finally { s2.close(); }
});

test('vacuumRoom: VACUUM_PEAK_FACTOR x the live pages (free pages not counted); no free-space figure means room', () => {
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE t (x BLOB)');
    for (let i = 0; i < 50; i++) db.query('INSERT INTO t VALUES (zeroblob(4000))').run();
    const live = (db.query('PRAGMA page_count').get() as { page_count: number }).page_count * (db.query('PRAGMA page_size').get() as { page_size: number }).page_size;
    const { need } = vacuumRoom(db, 0);
    expect(need).toBe(Math.ceil(VACUUM_PEAK_FACTOR * live));
    expect(vacuumRoom(db, need - 1).room).toBe(false);   // the branch that skips the VACUUM and keeps the compaction
    expect(vacuumRoom(db, need).room).toBe(true);
    expect(vacuumRoom(db, NaN).room).toBe(true);
  } finally { db.close(); }
});

test('a dense index moves nothing, and a file with no vector table is left alone', async () => {
  const dir = tmp();
  const dense = join(dir, 'dense.db');
  const s = new VectorStore({ dbPath: dense, dimension: DIM });
  try { await s.add('c', Array.from({ length: 300 }, (_, i) => ({ id: `d${i}`, embedding: vec(i) }))); } finally { s.close(); }
  expect(packVectorIndex(dense)).toEqual({ relaid: 0, moved: 0, freedChunks: 0 });

  const meta = join(dir, 'meta.sqlite3');
  const m = new Database(meta); try { m.exec('CREATE TABLE documents (id INTEGER PRIMARY KEY)'); } finally { m.close(); }
  const bytes = readFileSync(meta);
  expect(packVectorIndex(meta)).toBeNull();
  expect(readFileSync(meta).equals(bytes)).toBe(true);
  const ro = new Database(meta, { readonly: true });   // closed: an open handle makes Windows refuse to remove the temp dir (EBUSY)
  try { expect(ro.query(`SELECT name FROM sqlite_master WHERE name LIKE 'vec%'`).all()).toEqual([]); } finally { ro.close(); }   // and it made no vector table
});
