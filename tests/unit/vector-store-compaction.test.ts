// tests/unit/vector-store-compaction.test.ts
//
// sqlite-vec 0.1.9 frees a chunk only once every row in it is gone and never refills a hole in a chunk that is not its
// partition's last, so compactSlice re-inserts the live rows of whole sparse chunks into their own cluster. It must take the
// sparsest first within maxRows, never touch a partition's last chunk, the unclustered partition or a split's source, keep
// every row in its cluster, and leave the centroids and writeMark alone. incrementalVacuumSlice must do nothing unless the file
// is at auto_vacuum = INCREMENTAL.
import { test, expect } from 'bun:test';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import type { Database } from 'bun:sqlite';
import { VectorStore, VEC_CHUNK_SIZE, setIncrementalAutoVacuum } from '../../src/worker/vector-store.ts';
import { rmWorkDir } from '../support/worker-temp.ts';

const COLL = 'c';
const dbOf = (s: VectorStore) => (s as unknown as { db: Database }).db;

/** `n` rows straight into `cluster`, in insert order (so the first VEC_CHUNK_SIZE fill its first chunk). */
function put(s: VectorStore, dim: number, cluster: number, prefix: string, n: number): string[] {
  const db = dbOf(s);
  const ins = db.query('INSERT INTO vec_chunks_p (chunk_id, cluster_id, embedding) VALUES (?, ?, ?)');
  const meta = db.query('INSERT INTO vec_chunk_meta (chunk_id, collection_name) VALUES (?, ?)');
  const ids: string[] = [];
  db.transaction(() => {
    for (let i = 0; i < n; i++) {
      const id = `${prefix}-${i}`;
      const v = new Float32Array(dim); v[i % dim] = 1; v[(i + 1) % dim] = i / n;
      ins.run(id, cluster, new Uint8Array(v.buffer));
      meta.run(id, COLL);
      ids.push(id);
    }
  })();
  return ids;
}

/** A partition whose first chunk keeps `live` rows and whose last chunk holds 5. */
async function sparse(s: VectorStore, dim: number, cluster: number, live: number): Promise<string[]> {
  const ids = put(s, dim, cluster, `k${cluster}`, VEC_CHUNK_SIZE + 5);
  await s.delete(COLL, ids.slice(live, VEC_CHUNK_SIZE));
  return [...ids.slice(0, live), ...ids.slice(VEC_CHUNK_SIZE)];
}

const chunksOf = (s: VectorStore, cluster: number) =>
  (dbOf(s).query('SELECT COUNT(*) AS n FROM vec_chunks_p_chunks WHERE partition00 = ?').get(cluster) as { n: number }).n;
const clusterOf = (s: VectorStore, id: string) =>
  (dbOf(s).query('SELECT cluster_id FROM vec_chunks_p WHERE chunk_id = ?').get(id) as { cluster_id: number } | null)?.cluster_id;

test('compactSlice: sparsest first, whole chunks within maxRows; last chunks, unclustered and a split source are left alone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-compact-'));
  const s = new VectorStore({ dbPath: join(dir, 'vec.db'), dimension: 4 });
  try {
    s.setCentroids(COLL, [1, 2, 3, 4, 5].map(clusterId => ({ clusterId, hitCount: 7, vector: [1, 0, 0, 0] })));
    const c1 = await sparse(s, 4, 1, 30);
    const c2 = await sparse(s, 4, 2, 20);
    await sparse(s, 4, 3, 10);                      // the split's source: sparsest real cluster, still skipped
    await sparse(s, 4, -1, 5);                      // unclustered: never
    await s.delete(COLL, put(s, 4, 4, 'k4', 50).slice(10));   // one chunk, 10 live: it is the last, so never
    await sparse(s, 4, 5, 100);                     // 100 live: not sparse enough
    dbOf(s).query('INSERT INTO vec_index_split (collection_name, cluster_id, seed_lo, seed_hi) VALUES (?, 3, 6, 7)').run(COLL);
    const mark = s.writeMark();
    const centroids = JSON.stringify(dbOf(s).query('SELECT * FROM vec_cluster_centroids ORDER BY cluster_id').all());
    const before = [1, 2, 3, -1, 4, 5].map(c => chunksOf(s, c));
    expect(before).toEqual([2, 2, 2, 2, 1, 2]);

    expect(s.compactSlice(40)).toEqual({ moved: 20, freedChunks: 1 });   // cluster 2 (20) fits; cluster 1 (30) would pass 40
    expect([1, 2].map(c => chunksOf(s, c))).toEqual([2, 1]);
    expect(s.compactSlice(40)).toEqual({ moved: 30, freedChunks: 1 });   // then cluster 1
    expect(s.compactSlice(40)).toEqual({ moved: 0, freedChunks: 0 });    // only the split's chunk is left
    expect([1, 2, 3, -1, 4, 5].map(c => chunksOf(s, c))).toEqual([1, 1, 2, 2, 1, 2]);

    for (const id of c1) expect(clusterOf(s, id)).toBe(1);               // same rows, same cluster
    for (const id of c2) expect(clusterOf(s, id)).toBe(2);
    expect(s.writeMark()).toBe(mark);
    expect(JSON.stringify(dbOf(s).query('SELECT * FROM vec_cluster_centroids ORDER BY cluster_id').all())).toBe(centroids);
  } finally { s.close(); rmWorkDir(dir); }
});

test('reassignClusterBatch with fromClusterId skips a row that has moved since it was read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-compact-'));
  const s = new VectorStore({ dbPath: join(dir, 'vec.db'), dimension: 4 });
  try {
    const [id] = put(s, 4, 1, 'g', 1);
    const embedding = s.getEmbedding(id!)!.slice();
    s.reassignCluster(id!, embedding, 2);                                 // moved after the read
    expect(s.reassignClusterBatch([{ chunkId: id!, embedding, clusterId: 1, fromClusterId: 1 }])).toBe(0);
    expect(clusterOf(s, id!)).toBe(2);
    expect(s.reassignClusterBatch([{ chunkId: id!, embedding, clusterId: 2, fromClusterId: 2 }])).toBe(1);
  } finally { s.close(); rmWorkDir(dir); }
});

test('incrementalVacuumSlice: nothing at auto_vacuum NONE; at INCREMENTAL frees at most maxPages and keeps the reserve', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-compact-'));
  const s = new VectorStore({ dbPath: join(dir, 'vec.db'), dimension: 1024 });
  try {
    const free = () => (dbOf(s).query('PRAGMA freelist_count').get() as { freelist_count: number }).freelist_count;
    await s.delete(COLL, put(s, 1024, 1, 'v', 2 * VEC_CHUNK_SIZE).slice(0, VEC_CHUNK_SIZE));   // frees the first chunk
    expect(free()).toBeGreaterThan(100);
    expect(s.incrementalVacuumSlice(10, 0)).toBe(0);
    expect(free()).toBeGreaterThan(100);

    expect(setIncrementalAutoVacuum(dbOf(s))).toBe(true);                // tables exist: it needs a VACUUM
    dbOf(s).exec('VACUUM');
    expect(setIncrementalAutoVacuum(dbOf(s))).toBe(false);
    await s.delete(COLL, put(s, 1024, 2, 'w', 2 * VEC_CHUNK_SIZE).slice(0, VEC_CHUNK_SIZE));
    const had = free();
    expect(s.incrementalVacuumSlice(10, 0)).toBe(10);
    expect(free()).toBe(had - 10);
    expect(s.incrementalVacuumSlice(1_000_000, 20)).toBe(had - 30);       // all but the reserve
    expect(free()).toBe(20);
    expect(s.incrementalVacuumSlice(1_000_000, 20)).toBe(0);              // never incremental_vacuum(0): that empties it
    expect(free()).toBe(20);
  } finally { s.close(); rmWorkDir(dir); }
});

test('refreshFill reads live / slots; journal_size_limit is set on every handle', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-compact-'));
  const s = new VectorStore({ dbPath: join(dir, 'vec.db'), dimension: 4 });
  try {
    put(s, 4, 1, 'f', 64);
    expect(s.refreshFill()).toBe(64 / VEC_CHUNK_SIZE);
    const r = new VectorStore({ dbPath: join(dir, 'vec.db'), dimension: 4, readonly: true });
    for (const x of [s, r]) expect((dbOf(x).query('PRAGMA journal_size_limit').get() as { journal_size_limit: number }).journal_size_limit).toBe(64 * 1024 * 1024);
    r.close();
  } finally { s.close(); rmWorkDir(dir); }
});
