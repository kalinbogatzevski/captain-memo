import { Database } from 'bun:sqlite';
import { ensureExtensionCapableSqlite, isExtensionLoadingUnsupported, MACOS_SQLITE_REMEDY } from '../shared/sqlite-extensions.ts';
import * as sqliteVec from 'sqlite-vec';
import { readPaged } from '../shared/paged-read.ts';
import { DEFAULT_IVF_CONFIG, defaultSample, nearestCentroids, nearestInBatch, hasDirection, isZeroVector, probeClustersFor, UNCLUSTERED_CLUSTER, type IvfConfig, type Centroid } from './ivf.ts';

export interface VectorStoreOptions {
  dbPath: string;
  dimension: number;  // e.g., 1024 for voyage-4-nano
  /** Open the db read-only (reader-engine mode): skip WAL pragma + schema DDL.
   *  The file must already exist and be initialized by the writer. */
  readonly?: boolean;
  /** A2: governs the clustered-query probe width. Defaults to DEFAULT_IVF_CONFIG
   *  so existing call sites that don't pass this are unaffected. */
  ivfConfig?: IvfConfig;
  /** How long a parsed centroid set is reused before it is re-read (default 30 s). Per-tick
   *  centroid drift may lag readers by up to this; a structural change (count / ids) never does. */
  centroidCacheTtlMs?: number;
}

export interface AddVectorInput {
  id: string;
  embedding: number[];
}

export interface VectorQueryResult {
  id: string;
  distance: number;
}

/** Unclustered sentinel — chunks not yet assigned a real cluster carry this
 *  value. Never NULL: NULL-partition-key behavior in vec0 was never verified,
 *  and an explicit sentinel is unambiguous in every query (Task 2 spike). */
const UNCLUSTERED = UNCLUSTERED_CLUSTER;

/** Vectors per vec0 chunk. vec0 allocates a fixed-size chunk PER PARTITION and scans whole
 *  chunks, so a chunk far larger than a cluster costs both disk and query time for empty space.
 *
 *  Measured on a live 144k-vector store with targetPerCluster=300 (median cluster 147 vectors):
 *
 *    chunk_size | allocated | waste | p50 query
 *          1024 |   1888 MB |   70% |   62.7 ms   <- vec0's default
 *           256 |    849 MB |   34% |
 *           128 |    578 MB |   19% |   36.4 ms   <- results byte-identical (agreement 1.000)
 *            64 |    628 MB |   10% |
 *
 *  128 is the knee: it is smaller AND faster than the default with no change in what comes back,
 *  because the query stops scanning 7/8ths empty space. Going below trades diminishing disk gains
 *  for more chunks to walk. */
export const VEC_CHUNK_SIZE = 128;

/** How long a write waits for another connection's lock before SQLITE_BUSY. The default is 0 (measured in
 *  Bun), so any overlap with `captain-memo maintenance` threw and a failed vector.add left chunks with no
 *  vector. Measured against the paced orphan delete
 *  (2026-09-30, dev-store copy, measured on the federation line): the longest wait a concurrent write saw was 129 ms (CLI) and 750 ms (worker
 *  sweep, first batch), so 5 s is margin, not a stall anyone should hit. Same value as observations-store.ts. */
export const VECTOR_BUSY_TIMEOUT_MS = 5_000;

/** The WAL is cut back to this size each time it restarts after a checkpoint. SQLite's default (-1) never shrinks it: the live
 *  embeddings.db-wal sat at 2.8 GB (2026-12-05) after one large transaction, and a VACUUM leaves one as large as the file. On a
 *  copy of the dev store (450,057 vectors), a 2.45 GB WAL left by a VACUUM was 64 MiB after the next write with this set.
 *  Per connection and not persisted in the file, so every opener sets it. */
export const VECTOR_JOURNAL_SIZE_LIMIT = 64 * 1024 * 1024;

/** compactSlice takes non-tail chunks holding fewer than this many live rows: half a chunk (VEC_CHUNK_SIZE). On a copy of the
 *  dev store (450,057 vectors, 6,905 chunks, 471 partitions, 2026-12-05) passes at <16, <32, <48 and <64 moved 93,889 rows:
 *  6,905 -> 4,453 chunks, fill 50.9% -> 79.0%, 1.285 GB to the freelist, the same ids and distances for 250 queries (only
 *  the order of exact ties moved, 1 query in 250), IVF probe-16 p50/p95 637/1045 -> 386/505 ms. */
export const COMPACT_BELOW_ROWS = 64;

/** Rows per compactSlice: one transaction, the sweep's batch. MEASURED on a copy of the dev store (2026-12-05, nice 19, box at load
 *  9-13), 400 slices from the sparsest chunks up: 22,017 rows moved, 1,634 chunks freed, fill 0.509 -> 0.647; the write
 *  transaction (the lock) 71 ms p50 / 357 p95 / 1,165 max, the whole slice 116 / 471 / 1,602. Then, on the same copy at
 *  auto_vacuum = INCREMENTAL, 400 more: 25 ms p50 / 159 p95 / 301 max (slice 39 / 196 / 394). One slice a minute is under 1%
 *  of writer time. Ids, each row's cluster, vec_chunk_meta, the centroids and writeMark were unchanged, and 20 sampled
 *  queries returned the same ids and distances. With 4 reader processes querying nonstop (a stress run, ~2 slices a second): the
 *  transaction 137 / 628 / 1,730 ms on the plain file, 97 / 290 / 2,399 ms at INCREMENTAL; 10 of 400 and 31 of 1,478 slices over
 *  1 s; the readers' own latency did not rise. A third copy drained 0.509 -> 0.700 (no readers, load 4-8): 900 slices,
 *  113 / 422 / 3,918 ms; the rare multi-second slice is why the tick yields before its vacuum. */
export const COMPACT_SLICE_ROWS = 64;

/** compactSlice re-reads its candidates when it has used them all or after this long: the read (compactionCandidates) is
 *  168-246 ms on the 6,905-chunk copy, and a list an hour old only holds chunks that have since got sparser or gone. */
export const COMPACT_CANDIDATES_TTL_MS = 3_600_000;

/** incrementalVacuumSlice per call. One write transaction; MEASURED on the copy at auto_vacuum = INCREMENTAL (2026-12-05, nice 19,
 *  box at load 9-11), 5 calls each: 256 pages 24 ms p50 / 131 max, 512 51 / 158, 1,024 187 / 286, 2,048 469 / 563. 256 is the
 *  largest that held the lock under ~150 ms: 1 MiB a minute, ~1.4 GB a day, about what compaction frees at one slice a minute.
 *  With 4 readers querying nonstop: 12 / 84 / 763 ms, 16 of 978 calls over 150 ms (the reserve kept each to ~119 pages there). */
export const INCREMENTAL_VACUUM_MAX_PAGES = 256;
/** ... and the free pages it leaves for the next inserts to reuse: 32 MiB at the 4 KiB page. */
export const INCREMENTAL_VACUUM_RESERVE_PAGES = 8_192;

/** Set auto_vacuum = INCREMENTAL, so incrementalVacuumSlice can hand freed pages back while the worker runs. On a file that
 *  already holds tables it only takes effect at the next VACUUM (offline: 272 s on the 3.73 GB copy of the dev store, +4.9 GB
 *  of disk at the peak; 390 s for the 2.96 GB left after 400 compaction slices, on a busier box, 2026-12-05); true when that VACUUM is
 *  still needed. */
export function setIncrementalAutoVacuum(db: Database): boolean {
  db.exec('PRAGMA auto_vacuum = INCREMENTAL');
  return (db.query('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum !== 2;
}


/** How full the partitioned table's chunks are, off its two plain shadow tables: no vec0 extension and no vector is read, so
 *  it works on a read-only handle. `denseChunks` is what a re-lay at `chunkSize` would need, Σ ceil(live in the partition /
 *  chunkSize): a dense index is NOT at live/slots = 1, every partition ends in a part-filled chunk (the dev store, 469
 *  partitions: 0.90 dense, 0.52 now), so whether a re-lay is worth it is chunks against denseChunks, not a fixed fill.
 *  Null when the table or its shadow layout is not there (not the vector db, or another sqlite-vec version).
 *  MEASURED on the dev store (328k vectors, 4,944 chunks, 2026-10-26): 976 ms. */
export interface VectorOccupancy { live: number; slots: number; chunks: number; denseChunks: number }
export function vectorOccupancy(db: Database, chunkSize: number = VEC_CHUNK_SIZE): VectorOccupancy | null {
  try {
    // CROSS JOIN: drive from the rowids and look each chunk up by key. The other order walks every rowid once per chunk.
    const parts = db.query(
      `SELECT COUNT(*) AS n FROM vec_chunks_p_rowids r CROSS JOIN vec_chunks_p_chunks c ON c.chunk_id = r.chunk_id GROUP BY c.partition00`,
    ).all() as Array<{ n: number }>;
    const c = db.query(`SELECT COUNT(*) AS chunks, COALESCE(SUM(size), 0) AS slots FROM vec_chunks_p_chunks`)
      .get() as { chunks: number; slots: number };
    return {
      live: parts.reduce((a, p) => a + p.n, 0), slots: c.slots, chunks: c.chunks,
      denseChunks: parts.reduce((a, p) => a + Math.ceil(p.n / chunkSize), 0),
    };
  } catch { return null; }
}

/** Cosine similarity from a vec0 L2 distance, for UNIT vectors only.
 *
 *  vec_chunks is declared `embedding FLOAT[N]` with no `distance_metric`, so vec0 returns L2.
 *  `1 - L2` is monotonic with cosine and therefore ranks correctly, which is why nothing looked
 *  broken — but it is NOT a cosine, and any THRESHOLD compared against it means something other
 *  than it says: a 0.85 gate actually fired at cos 0.98875.
 *
 *  d^2 = 2 - 2cos  =>  cos = 1 - d^2/2. Exact, given unit vectors — which holds here because
 *  voyage-4-lite returns normalized embeddings (verified: 500 random rows from vec_chunks_p,
 *  L2 norm min = max = 1.000000). If a future embedder returns UNNORMALIZED vectors this becomes
 *  wrong and silently so, so normalization is a contract of the embedder, not an accident.
 *
 *  Clamped: float error can nudge d a hair past 2 (or below 0) at the extremes. */
export function cosineFromL2(distance: number): number {
  const cos = 1 - (distance * distance) / 2;
  return Math.max(-1, Math.min(1, cos));
}

const SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS vec_chunks USING vec0(
  chunk_id TEXT PRIMARY KEY,
  embedding FLOAT[__DIM__]
);

CREATE VIRTUAL TABLE IF NOT EXISTS vec_chunks_p USING vec0(
  chunk_id TEXT PRIMARY KEY,
  cluster_id INTEGER PARTITION KEY,
  embedding FLOAT[__DIM__],
  chunk_size=__CHUNK__
);

CREATE TABLE IF NOT EXISTS vec_chunk_meta (
  chunk_id TEXT NOT NULL,
  collection_name TEXT NOT NULL,
  PRIMARY KEY (collection_name, chunk_id)
);
CREATE INDEX IF NOT EXISTS idx_vec_chunk_meta_coll ON vec_chunk_meta(collection_name);

CREATE TABLE IF NOT EXISTS vec_cluster_centroids (
  collection_name TEXT NOT NULL,
  cluster_id INTEGER NOT NULL,
  hit_count INTEGER NOT NULL,
  centroid BLOB NOT NULL,
  PRIMARY KEY (collection_name, cluster_id)
);

CREATE TABLE IF NOT EXISTS vec_cluster_id_seq (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next_id INTEGER NOT NULL
);

-- How many vectors the collection held when its centroids were last seeded (see bootstrapSize).
CREATE TABLE IF NOT EXISTS vec_index_bootstrap (
  collection_name TEXT PRIMARY KEY,
  vectors INTEGER NOT NULL
);

-- The cluster being split, if any (see startSplit): its rows move to the seeds seed_lo..seed_hi, then its centroid goes.
CREATE TABLE IF NOT EXISTS vec_index_split (
  collection_name TEXT PRIMARY KEY,
  cluster_id INTEGER NOT NULL,
  seed_lo INTEGER NOT NULL,
  seed_hi INTEGER NOT NULL
);

-- Clusters a split could not divide (one child kept nearly every row: identical vectors), so never split again; cleared
-- with the set by a bootstrap (see finishSplit, setCentroids).
CREATE TABLE IF NOT EXISTS vec_index_unsplittable (
  collection_name TEXT NOT NULL,
  cluster_id INTEGER NOT NULL,
  PRIMARY KEY (collection_name, cluster_id)
);
`;
const SEED_SEQ = `INSERT OR IGNORE INTO vec_cluster_id_seq (id, next_id) VALUES (1, 0);`;
// A real persisted sequence, not "MAX(cluster_id) already committed to
// vec_cluster_centroids" — allocateClusterIds must reserve immediately and
// atomically, since a caller may allocate before it ever persists a centroid
// (or, as in this file's own tests, allocate standalone without persisting at
// all). Deriving from MAX() would hand out the same range twice if called
// again before the first allocation's centroids are written.
// vec_chunks (no partition key) is the pre-A2 shape, kept for backward
// compatibility with existing installs — see migrateLegacyBatch. It is NEVER
// renamed or dropped (ALTER TABLE RENAME on a vec0 table was spiked and found
// to silently break the table's internal _rowids shadow table). All new reads
// and writes go through vec_chunks_p; vec_chunks only shrinks, via DELETE, as
// migrateLegacyBatch copies its rows across.

export class VectorStore {
  /** Prepared once and reused: reassignment runs across the whole corpus during an index build,
   *  and re-preparing per row was a measurable share of an 18-hour job. */
  private reassignDelStmt: ReturnType<Database['query']> | null = null;
  private reassignInsStmt: ReturnType<Database['query']> | null = null;
  private reassignSelStmt: ReturnType<Database['query']> | null = null;

  private db: Database;
  private dimension: number;
  private ivfConfig: IvfConfig;
  private centroidCacheTtlMs: number;
  private centroidCache = new Map<string, { fp: string; at: number; own?: boolean; centroids: Centroid[] }>();
  /** Per collection, the rowid of the last row sampleRebalanceVectors returned. */
  private rebalanceCursor = new Map<string, number>();
  /** live / slots of the partitioned table as of the last refreshFill, or null before the first (probe width: probeClustersFor). */
  private fill: number | null = null;
  /** compactSlice's candidates, sparsest first, and how far it has got through them. */
  private compactCandidates: { at: number; next: number; used: boolean; list: Array<{ chunkId: number; clusterId: number }> } | null = null;

  constructor(opts: VectorStoreOptions) {
    // macOS links Bun against Apple's libsqlite3, which is built WITHOUT extension
    // loading — so vec0 cannot load at all. Point Bun at a Homebrew SQLite first. No-op
    // on Linux/Windows, where Bun bundles its own capable build.
    ensureExtensionCapableSqlite();
    this.db = new Database(opts.dbPath, opts.readonly ? { readonly: true } : undefined);
    this.db.exec(`PRAGMA busy_timeout = ${VECTOR_BUSY_TIMEOUT_MS}`);
    this.db.exec(`PRAGMA journal_size_limit = ${VECTOR_JOURNAL_SIZE_LIMIT}`);
    try {
      sqliteVec.load(this.db);   // the vec0 extension is needed to READ as well as write
    } catch (err) {
      // Re-throw with the remedy attached. The bare message names sqlite-vec's internals
      // and gives a user no idea that `brew install sqlite` is the whole fix — it sent the
      // first macOS user chasing launchd instead.
      if (isExtensionLoadingUnsupported(err)) {
        throw new Error(`${err instanceof Error ? err.message : String(err)}\n\n${MACOS_SQLITE_REMEDY}`);
      }
      throw err;
    }
    this.dimension = opts.dimension;
    this.ivfConfig = opts.ivfConfig ?? DEFAULT_IVF_CONFIG;
    this.centroidCacheTtlMs = opts.centroidCacheTtlMs ?? 30_000;
    if (!opts.readonly) {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');   // see observations-store.ts
      this.db.exec(SCHEMA.replace(/__DIM__/g, String(opts.dimension))
        .replace(/__CHUNK__/g, String(VEC_CHUNK_SIZE)));
      this.db.exec(SEED_SEQ); // unchanged from Task 2 — keep this line, don't drop it
      this.ensureShadowIndexes();
    }
  }

  /** Indexes on sqlite-vec's plain shadow tables, for the sweep's reads by cluster (shadowIdsInCluster).
   *  sqlite-vec never reads them; SQLite keeps them current on its writes. A table rebuild drops them,
   *  so rebuildChunkLayout calls this again. A shadow layout this code does not know is left alone. */
  private ensureShadowIndexes(): void {
    try {
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_vec_chunks_p_rowids_chunk ON vec_chunks_p_rowids(chunk_id)');
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_vec_chunks_p_chunks_partition ON vec_chunks_p_chunks(partition00)');
    } catch { /* unknown shadow layout: the reads fall back to the vec0 scan */ }
  }

  /** Up to `limit` vector ids (chunk ids) whose cluster is (or, `inCluster` false, is not) `clusterId`,
   *  off the shadow tables, or null when their layout is unknown. A plain vec0 SELECT on cluster_id does
   *  not narrow by partition: `WHERE cluster_id = -1` walked every vector, 5.3 s on the writer every
   *  60 s sweep tick to find nothing on a converged index; this is ~0.1 ms (2026-09-29). */
  private shadowIdsInCluster(clusterId: number, inCluster: boolean, limit: number): string[] | null {
    try {
      // CROSS JOIN keeps the planner on the partition index; the other order scans every rowid.
      return (this.db
        .query(`SELECT r.id AS id FROM vec_chunks_p_chunks c
                  CROSS JOIN vec_chunks_p_rowids r ON r.chunk_id = c.chunk_id
                 WHERE c.partition00 ${inCluster ? '=' : '!='} ? LIMIT ?`)
        .all(clusterId, limit) as Array<{ id: string }>).map(r => r.id);
    } catch { return null; }
  }

  /** vec0 rows by primary key, one lookup each: an IN list over vec0 scans the table again (1.5 s for 64). */
  private vecRowsById(ids: string[]): Array<{ chunk_id: string; embedding: Uint8Array; cluster_id: number }> {
    const q = this.db.query('SELECT chunk_id, embedding, cluster_id FROM vec_chunks_p WHERE chunk_id = ?');
    const out: Array<{ chunk_id: string; embedding: Uint8Array; cluster_id: number }> = [];
    for (const id of ids) {
      const r = q.get(id) as { chunk_id: string; embedding: Uint8Array; cluster_id: number } | null;
      if (r) out.push(r);
    }
    return out;
  }

  /**
   * No-op for sqlite-vec — collections are partitioned via the
   * vec_chunk_meta table, not separate virtual tables.
   * Provided for interface symmetry with potential future backends.
   */
  async ensureCollection(_name: string): Promise<void> {
    // intentionally empty
  }

  async add(collection: string, items: AddVectorInput[]): Promise<void> {
    if (items.length === 0) return;

    // If this collection is already clustered, assign each new chunk to its
    // nearest existing centroid immediately — otherwise it would sit invisible
    // to the clustered read path (queryClustered only searches real cluster
    // ids, never the unclustered sentinel) until the next sweep tick picks it
    // up, up to sweepIntervalMs later. Fetched once per add() call, not once
    // per collection-less-common-case; cheap even so (a few hundred rows).
    const centroids = this.getCentroids(collection);
    for (const item of items) {
      if (item.embedding.length !== this.dimension) {
        throw new Error(
          `embedding length ${item.embedding.length} does not match expected dimension ${this.dimension}`
        );
      }
    }
    // Clusters are assigned BEFORE the transaction, a turn apart: each nearestCentroid is ~12 ms against 477 x 1024,
    // and a 39-chunk memory file ran them back to back inside it (~430 ms on the writer, 2026-09-29).
    const clusterIds = centroids.length > 0
      ? (await nearestInBatch(items.map(i => ({ vector: i.embedding })), centroids,
          () => new Promise<void>(r => setImmediate(r)))).map(n => n ? n.clusterId : UNCLUSTERED)
      : items.map(() => UNCLUSTERED);
    // The awaits above give the sweep a turn, and an index repair replaces the whole centroid set (new ids). A chunk
    // written under an id the set no longer has is probed by no query and is never revisited, so each id is checked
    // against the current set here, with no await before the write; unclustered is always probed and the sweep places it.
    const live = centroids.length > 0 ? new Set(this.getCentroids(collection).map(c => c.clusterId)) : null;
    if (live) for (const [i, id] of clusterIds.entries()) if (id !== UNCLUSTERED && !live.has(id)) clusterIds[i] = UNCLUSTERED;

    const deleteVec = this.db.query(`DELETE FROM vec_chunks_p WHERE chunk_id = ?`);
    const insertVec = this.db.query(
      `INSERT INTO vec_chunks_p(chunk_id, cluster_id, embedding) VALUES (?, ?, ?)`
    );
    const upsertMeta = this.db.query(
      `INSERT OR REPLACE INTO vec_chunk_meta(chunk_id, collection_name) VALUES (?, ?)`
    );

    const tx = this.db.transaction(() => {
      for (const [i, item] of items.entries()) {
        const blob = new Uint8Array(new Float32Array(item.embedding).buffer);
        const clusterId = clusterIds[i]!;
        // vec0 does not support INSERT OR REPLACE — delete first, then insert
        deleteVec.run(item.id);
        insertVec.run(item.id, clusterId, blob);
        upsertMeta.run(item.id, collection);
      }
    });
    tx();
  }

  /**
   * Read a stored embedding back out by chunk id, without re-embedding.
   * Returns the raw stored vector, or null if the chunk id isn't present.
   * The vec0 `embedding` column reads back as a raw little-endian float32 BLOB
   * (a Uint8Array), so we view those bytes directly as a Float32Array.
   */
  /**
   * Chunk ids grouped by their IVF cluster, for one collection.
   *
   * The assignment is already made at INSERT (nearestCentroid in add()), so this is a read of work
   * already done — which is what makes cluster-local dedup affordable: 83,980,390 within-cluster
   * pairs on a 155k-vector corpus against 1,456,906,881 for the (project, branch) cross-product.
   *
   * The collection filter is applied in JS rather than as a JOIN: vec_chunks_p is a vec0 virtual
   * table and joining it is not reliably planned, whereas both reads are a single scan each.
   */
  async clusterMembership(collection: string, yieldToLoop?: () => Promise<void>): Promise<Map<number, string[]>> {
    // sqlite-vec keeps the partition key in its own plain shadow tables: _rowids maps each vector to
    // its storage chunk, _chunks holds that chunk's partition value. Reading them directly gives the
    // same pairs as the vec0 scan below (254 790 of 254 790, sqlite-vec 0.1.9) in pages, where the
    // vec0 scan also reads every embedding: 7.9 s synchronous on the writer. A layout this code does
    // not know (another sqlite-vec version) throws, and the proven scan answers instead.
    try {
      const q = this.db.query(
        `SELECT r.rowid AS rid, c.partition00 AS cluster_id, r.id AS chunk_id
           -- CROSS JOIN fixes the order: driven from vec_chunk_meta the planner sorted every page (~1 s each).
           FROM vec_chunks_p_rowids r
           CROSS JOIN vec_chunks_p_chunks c ON c.chunk_id = r.chunk_id
           CROSS JOIN vec_chunk_meta m ON m.collection_name = ? AND m.chunk_id = r.id
          WHERE r.rowid > ? ORDER BY r.rowid LIMIT ?`,
      );
      const rows = await readPaged(
        (after, limit) => q.all(collection, after, limit) as Array<{ rid: number; cluster_id: number; chunk_id: string }>,
        r => r.rid, yieldToLoop,
      );
      const out = new Map<number, string[]>();
      for (const r of rows) {
        const bucket = out.get(r.cluster_id);
        if (bucket) bucket.push(r.chunk_id); else out.set(r.cluster_id, [r.chunk_id]);
      }
      return out;
    } catch { /* unknown shadow layout: fall through to the vec0 scan */ }
    const mine = new Set<string>();
    for (const r of this.db
      .query(`SELECT chunk_id FROM vec_chunk_meta WHERE collection_name = ?`)
      .all(collection) as Array<{ chunk_id: string }>) mine.add(r.chunk_id);

    const out = new Map<number, string[]>();
    for (const r of this.db
      .query(`SELECT cluster_id, chunk_id FROM vec_chunks_p`)
      .all() as Array<{ cluster_id: number; chunk_id: string }>) {
      if (!mine.has(r.chunk_id)) continue;
      const bucket = out.get(r.cluster_id);
      if (bucket) bucket.push(r.chunk_id); else out.set(r.cluster_id, [r.chunk_id]);
    }
    return out;
  }

  getEmbedding(chunkId: string): Float32Array | null {
    const row = this.db
      .query(`SELECT embedding FROM vec_chunks_p WHERE chunk_id = ?`)
      .get(chunkId) as { embedding: Uint8Array } | null;
    if (!row) return null;
    const buf = row.embedding;
    return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  }

  async delete(collection: string, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(',');
    // One primary-key delete per id: vec0 cannot use its key for an IN list and scans every vector instead —
    // 1 164 ms for 10 ids against 5.7 ms this way (254k vectors, 2026-09-29), on every memory-file change.
    const delVec = this.db.query('DELETE FROM vec_chunks_p WHERE chunk_id = ?');
    this.db.transaction(() => {
      for (const id of ids) delVec.run(id);
      this.db
        .query(
          `DELETE FROM vec_chunk_meta WHERE collection_name = ? AND chunk_id IN (${placeholders})`
        )
        .run(collection, ...ids);
    })();
  }

  async query(collection: string, embedding: number[], topK: number): Promise<VectorQueryResult[]> {
    if (embedding.length !== this.dimension) {
      throw new Error(
        `query embedding length ${embedding.length} does not match expected dimension ${this.dimension}`
      );
    }
    const centroids = this.getCentroids(collection);
    if (centroids.length === 0) {
      return this.queryUnfiltered(collection, embedding, topK);
    }
    return this.queryClustered(collection, embedding, topK, centroids);
  }

  /** Vectors per chunk this store was CREATED with, read from the recorded DDL. Null if the
   *  table is absent. Cheap: one sqlite_master row, no scan. */
  chunkCapacity(): number | null {
    const row = this.db
      .query(`SELECT sql FROM sqlite_master WHERE type='table' AND name='vec_chunks_p'`)
      .get() as { sql: string } | null;
    if (!row?.sql) return null;
    const m = /chunk_size\s*=\s*(\d+)/.exec(row.sql);
    return m ? Number(m[1]) : 1024;   // vec0's default when the clause is absent
  }

  /** Re-lay the partitioned table at `target` vectors per chunk. Returns null when it already
   *  matches — callers can invoke this unconditionally — unless `force`, which re-lays at the same size: a compaction.
   *
   *  A re-insert lands in the LATEST chunk of its partition and never in a hole of an older one (sqlite-vec 0.1.9; a chunk
   *  whose rows are all gone is freed, a partly-empty one is not). The sweep's cluster moves and a file's re-index delete
   *  rows all over the old chunks, so an index only ever gets sparser: the dev store, 2026-10-26, held 328k vectors in
   *  4,944 chunks where 2,863 would do (52% full, 1.04 GB of empty slots no VACUUM can give back). Copying out and in
   *  re-packs every partition densely. See vectorOccupancy for how a caller tells.
   *
   *  chunk_size is fixed at CREATE time, and `ALTER TABLE ... RENAME` corrupts a vec0 table (it
   *  moves the main table but not its shadow tables, leaving "no such table: <new>_rowids"), so
   *  the only safe route is copy out, drop, recreate, copy back. That is two passes over the
   *  corpus — ~5 min for 144k vectors — which is why this is a maintenance operation run with the
   *  worker stopped, not something the sweep does underneath a live worker.
   *
   *  Wrapped in a single transaction: a crash mid-rebuild rolls back to the original table rather
   *  than leaving a half-copied index. Each copy is counted against the original before the next step destroys
   *  anything, so a copy that came up short rolls back as well. */
  rebuildChunkLayout(target: number = VEC_CHUNK_SIZE, force = false): { moved: number } | null {
    if (!force && this.chunkCapacity() === target) return null;
    const dim = this.dimension;
    let moved = 0;
    const count = (table: string) => (this.db.query(`SELECT COUNT(*) n FROM ${table}_rowids`).get() as { n: number }).n;
    const tx = this.db.transaction(() => {
      const expected = count('vec_chunks_p');
      this.db.exec(`CREATE VIRTUAL TABLE vec_chunks_p_relay USING vec0(
        chunk_id TEXT PRIMARY KEY, cluster_id INTEGER PARTITION KEY,
        embedding FLOAT[${dim}], chunk_size=${target})`);
      this.db.exec(`INSERT INTO vec_chunks_p_relay(chunk_id, cluster_id, embedding)
                    SELECT chunk_id, cluster_id, embedding FROM vec_chunks_p`);
      moved = count('vec_chunks_p_relay');
      if (moved !== expected) throw new Error(`re-lay copied ${moved} of ${expected} vectors out; nothing was changed`);
      this.db.exec(`DROP TABLE vec_chunks_p`);
      this.db.exec(`CREATE VIRTUAL TABLE vec_chunks_p USING vec0(
        chunk_id TEXT PRIMARY KEY, cluster_id INTEGER PARTITION KEY,
        embedding FLOAT[${dim}], chunk_size=${target})`);
      this.db.exec(`INSERT INTO vec_chunks_p(chunk_id, cluster_id, embedding)
                    SELECT chunk_id, cluster_id, embedding FROM vec_chunks_p_relay`);
      const back = count('vec_chunks_p');
      if (back !== expected) throw new Error(`re-lay copied ${back} of ${expected} vectors back; nothing was changed`);
      this.db.exec(`DROP TABLE vec_chunks_p_relay`);
    });
    tx();
    this.ensureShadowIndexes();
    return { moved };
  }

  /** Today's exact brute-force scan — used when a collection has no centroids
   *  yet (below the clustering threshold, or not reached by the backfill sweep).
   *
   *  Also unions in the OLD `vec_chunks` table's results whenever any legacy
   *  rows remain uncopied. This is a required correctness net, not an edge
   *  case: `add()`/`query()` operate exclusively on `vec_chunks_p`, so without
   *  this, any chunk the migration sweep hasn't reached yet — which, on the
   *  switched-off (CAPTAIN_MEMO_IVF_ENABLED=0) config, could mean the ENTIRE pre-upgrade corpus,
   *  forever, if the sweep were ever gated on `enabled` — would be silently
   *  invisible to every search. (It isn't gated that way — see
   *  runIvfSweepSlice — but this union is a second, independent safety net in
   *  case that invariant is ever broken by a future change.) */
  private async queryUnfiltered(collection: string, embedding: number[], topK: number): Promise<VectorQueryResult[]> {
    const blob = new Uint8Array(new Float32Array(embedding).buffer);
    const rows = this.db
      .query(
        `SELECT v.chunk_id, v.distance
         FROM vec_chunks_p v
         INNER JOIN vec_chunk_meta m ON v.chunk_id = m.chunk_id AND m.collection_name = ?
         WHERE v.embedding MATCH ?
           AND v.k = ?`
      )
      .all(collection, blob, topK) as Array<{ chunk_id: string; distance: number }>;

    if (this.countLegacyRows() === 0) {
      return rows.map(r => ({ id: r.chunk_id, distance: r.distance }));
    }
    const legacyRows = this.db
      .query(
        `SELECT v.chunk_id, v.distance
         FROM vec_chunks v
         INNER JOIN vec_chunk_meta m ON v.chunk_id = m.chunk_id AND m.collection_name = ?
         WHERE v.embedding MATCH ?
           AND v.k = ?`
      )
      .all(collection, blob, topK) as Array<{ chunk_id: string; distance: number }>;
    // A chunk_id can never appear in both tables at once — migrateLegacyBatch's
    // insert-then-delete happens inside one transaction, so any other reader
    // (including this same connection between separate statements) always sees
    // either the fully-old or fully-new state, never both. Straight concat is safe.
    return [...rows, ...legacyRows]
      .sort((a, b) => a.distance - b.distance)
      .slice(0, topK)
      .map(r => ({ id: r.chunk_id, distance: r.distance }));
  }

  /** IVF fast path: probe the M nearest clusters (by centroid cosine
   *  similarity) via a single `cluster_id IN (...)` KNN query — plus the
   *  unclustered sentinel (-1), always. Bootstrap seeds centroids in one step
   *  but reassigns no rows (runIvfSweepSlice's centroid-seeding branch only
   *  calls setCentroids), so the instant a collection first gets centroids,
   *  its ENTIRE corpus is still sitting at cluster_id = -1. Without -1 in the
   *  probe set, every row the bounded assign-sweep hasn't reached yet would
   *  be unreachable by search until its own sweep tick — up to corpus/
   *  sweepBatch ticks (minutes to hours on a real corpus) — which contradicts
   *  the spec's guarantee that only speed, never recall, is at risk during
   *  the transition. This is NOT the accepted top-M-probe recall/speed
   *  tradeoff (an unprobed but real cluster) — these rows are in NO cluster
   *  at all. The -1 partition scans like brute force early on and empties as
   *  backfill completes.
   *
   *  Real cluster ids are globally unique across collections (see
   *  allocateClusterIds), so filtering on those alone needs no collection
   *  join. -1 breaks that assumption — every collection's not-yet-assigned
   *  rows share the same sentinel — so once -1 is in the probe set the
   *  vec_chunk_meta join (same shape as queryUnfiltered) is required to keep
   *  another collection's still-unclustered rows from leaking into these
   *  results.
   *
   *  vec0's `cluster_id IN (...)` KNN does NOT globally merge-sort across the
   *  listed partitions (verified directly — contra this file's own earlier
   *  assumption/the design spec's "already-merged, pre-sorted" note): each
   *  partition's own top-`k` rows come back concatenated in ascending
   *  partition-id order, not resorted by distance, and since -1 sorts before
   *  every real (non-negative) cluster id, its rows would always land first
   *  regardless of true distance — exactly backwards during backfill, when
   *  -1 holds most of the corpus. Sorting+slicing here (same pattern
   *  queryUnfiltered already uses to merge its two table sources) fixes that
   *  and is lossless: each partition is queried with the full `topK`, so the
   *  concatenated rows are a superset of the true global top-`k` — sorting
   *  and slicing recovers it exactly. */
  private async queryClustered(
    collection: string,
    embedding: number[],
    topK: number,
    centroids: Centroid[],
  ): Promise<VectorQueryResult[]> {
    const nearest = nearestCentroids(embedding, centroids, probeClustersFor(this.ivfConfig, this.fill));
    const clusterIds = [...nearest.map(c => c.clusterId), UNCLUSTERED];
    const blob = new Uint8Array(new Float32Array(embedding).buffer);
    const placeholders = clusterIds.map(() => '?').join(',');
    const rows = this.db
      .query(
        `SELECT v.chunk_id, v.distance FROM vec_chunks_p v
         INNER JOIN vec_chunk_meta m ON v.chunk_id = m.chunk_id AND m.collection_name = ?
         WHERE v.cluster_id IN (${placeholders})
           AND v.embedding MATCH ?
           AND v.k = ?`
      )
      .all(collection, ...clusterIds, blob, topK) as Array<{ chunk_id: string; distance: number }>;
    return rows
      .sort((a, b) => a.distance - b.distance)
      .slice(0, topK)
      .map(r => ({ id: r.chunk_id, distance: r.distance }));
  }

  // --- A2: clustering storage. All new methods below operate on vec_chunks_p. ---

  /** Total vector count for a collection — drives the clustering-size
   *  threshold and K sizing. */
  /** Moves whenever a vector is written: add() is INSERT OR REPLACE on vec_chunk_meta, so every new or re-embedded
   *  vector takes a higher rowid. The index sweep's cluster moves never touch this table, so they do not move it.
   *  A primary-key MAX, ~0 ms. */
  writeMark(): number | null {
    return (this.db.query('SELECT MAX(rowid) AS m FROM vec_chunk_meta').get() as { m: number | null }).m;
  }

  /** Which of `chunkIds` have a vector in `collection`. Reads vec_chunk_meta ONLY, by its primary key — never the
   *  vec0 table (see countVectors for what that costs). Measured 2026-10-13 on the real 267,954-row store: 40 µs a hit,
   *  14 µs a miss, so a 40,000-observation reindex pays about 1.6 s in total. */
  hasVectors(collection: string, chunkIds: string[]): Set<string> {
    const q = this.db.query(`SELECT 1 FROM vec_chunk_meta WHERE collection_name = ? AND chunk_id = ?`);
    const present = new Set<string>();
    for (const id of chunkIds) if (q.get(collection, id)) present.add(id);
    return present;
  }

  countVectors(collection: string): number {
    // Counted from the meta table ALONE. The joined form measured **114,711 ms** against the real
    // 143k-vector store versus 16 ms this way — and it ran once per sweep slice, on the writer
    // thread, which is the whole reason an index build made the worker stop answering. A count
    // that takes two minutes is not a slow query, it is an outage.
    //
    // Sound because the two tables are written together: add() inserts into vec_chunks_p and
    // vec_chunk_meta in the same operation, and delete() removes from both. One meta row per
    // (collection, chunk) is exactly the number being asked for.
    const row = this.db
      .query(`SELECT count(*) as n FROM vec_chunk_meta WHERE collection_name = ?`)
      .get(collection) as { n: number };
    return row.n;
  }

  /** All centroids currently stored for a collection. Empty when clustering
   *  hasn't started yet — callers treat that as "use the brute-force fallback." */
  getCentroids(collection: string): Centroid[] {
    // Cached: this ran on EVERY query, re-reading and Array.from-ing 477 × 1024 floats — measured
    // 92-202 ms per call on the live store (2026-09-16), while the set only moves on a sweep tick.
    // The fingerprint is one indexed scan of ≤ a few hundred rows (sub-ms) and catches the change
    // that must NOT lag: a rebuild allocates NEW ids, and probing dead ids returns nothing. Same-id
    // drift (miniBatchUpdate nudging vectors) only shifts which partitions are nearest, so it may
    // lag by the TTL. Callers never mutate the array (nearestCentroids / miniBatchUpdate copy).
    const now = Date.now();
    const hit = this.centroidCache.get(collection);
    // An entry this store wrote itself (setCentroids) holds exactly what is on disk, so only the fingerprint can
    // invalidate it (a rebuild elsewhere); the TTL is for same-id drift written by ANOTHER process.
    if (hit && (hit.own || now - hit.at < this.centroidCacheTtlMs) && this.centroidFingerprint(collection) === hit.fp) return hit.centroids;
    const rows = this.db
      .query(`SELECT cluster_id, hit_count, centroid FROM vec_cluster_centroids WHERE collection_name = ?`)
      .all(collection) as Array<{ cluster_id: number; hit_count: number; centroid: Uint8Array }>;
    const centroids = rows.map(r => {
      const buf = r.centroid;
      const floats = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
      return { clusterId: r.cluster_id, vector: Array.from(floats), hitCount: r.hit_count };
    });
    this.centroidCache.set(collection, { fp: this.centroidFingerprint(collection), at: now, centroids });
    return centroids;
  }

  private centroidFingerprint(collection: string): string {
    const r = this.db
      .query(`SELECT COUNT(*) n, COALESCE(MAX(cluster_id), 0) mx FROM vec_cluster_centroids WHERE collection_name = ?`)
      .get(collection) as { n: number; mx: number };
    return r.n + ':' + r.mx;
  }

  /** How many vectors the collection held when its centroids were last seeded, or null when that was not recorded (an index
   *  built before this existed: the caller reads it as K x targetPerCluster, the size a bootstrap would have chosen K for). */
  bootstrapSize(collection: string): number | null {
    try {
      const r = this.db.query(`SELECT vectors FROM vec_index_bootstrap WHERE collection_name = ?`).get(collection) as { vectors: number } | null;
      return r ? r.vectors : null;
    } catch { return null; }   // a store opened read-only on a file that predates the table
  }

  /** Replace the full centroid set for a collection. Does not touch other
   *  collections' centroids. `bootstrapVectors` is passed by the bootstrap only (a seeding, not a drift update): it is
   *  recorded in the same transaction, so the set and the size it was built for never disagree, and any split in progress is
   *  dropped with the set it belonged to. */
  setCentroids(collection: string, centroids: Centroid[], bootstrapVectors?: number): void {
    const del = this.db.query(`DELETE FROM vec_cluster_centroids WHERE collection_name = ?`);
    const ins = this.db.query(
      `INSERT INTO vec_cluster_centroids (collection_name, cluster_id, hit_count, centroid) VALUES (?, ?, ?, ?)`
    );
    const tx = this.db.transaction(() => {
      del.run(collection);
      for (const c of centroids) {
        const blob = new Uint8Array(new Float32Array(c.vector).buffer);
        ins.run(collection, c.clusterId, c.hitCount, blob);
      }
      if (bootstrapVectors !== undefined) {
        this.db.query(`INSERT OR REPLACE INTO vec_index_bootstrap (collection_name, vectors) VALUES (?, ?)`).run(collection, bootstrapVectors);
        this.db.query(`DELETE FROM vec_index_split WHERE collection_name = ?`).run(collection);   // its ids are gone with the set
        this.db.query(`DELETE FROM vec_index_unsplittable WHERE collection_name = ?`).run(collection);
      }
    });
    tx();
    // Write-through, rounded to float32 exactly as a re-read would return it. Dropping the entry instead made the
    // sweep's next getCentroids re-read and Array.from 477 x 1024 floats: 215-293 ms on the writer every minute.
    this.centroidCache.set(collection, {
      fp: this.centroidFingerprint(collection), at: Date.now(), own: true,
      centroids: centroids.map(c => ({ clusterId: c.clusterId, vector: Array.from(new Float32Array(c.vector)), hitCount: c.hitCount })),
    });
  }

  /** Write back centroids whose vector or hit_count moved, leaving every other row of the set as it is. setCentroids replaces the
   *  whole set, which a slice that moved at most sweepBatch of K centroids does not need: one UPDATE each, in one transaction.
   *  A cluster id the set does not hold is not created. The cached set is updated to match, rounded to float32 as a re-read
   *  would return it.
   *
   *  MEASURED on a copy of the dev store (2026-10-14, nice 19, box at load 8-13), next to a full rewrite of the same set timed in
   *  the same slice: rebalance slices (477 centroids), 7 centroids moved per slice (max 18): 3.9 ms p50 / 11.7 p95 against
   *  196 ms p50 / 423 p95; assign slices (931 centroids), 11 moved (max 28): 6.6 ms p50 / 35 max against 510 ms p50 / 1.5 s p95.
   *  The 477-centroid rewrite had been 252-269 ms p50 in the earlier runs. */
  updateCentroids(collection: string, changed: Centroid[]): void {
    if (changed.length === 0) return;
    const current = this.getCentroids(collection);
    const upd = this.db.query(`UPDATE vec_cluster_centroids SET hit_count = ?, centroid = ? WHERE collection_name = ? AND cluster_id = ?`);
    this.db.transaction(() => {
      for (const c of changed) upd.run(c.hitCount, new Uint8Array(new Float32Array(c.vector).buffer), collection, c.clusterId);
    })();
    const byId = new Map(changed.map(c => [c.clusterId, c]));
    this.centroidCache.set(collection, {
      fp: this.centroidFingerprint(collection), at: Date.now(), own: true,
      centroids: current.map(c => {
        const n = byId.get(c.clusterId);
        return n ? { clusterId: n.clusterId, vector: Array.from(new Float32Array(n.vector)), hitCount: n.hitCount } : c;
      }),
    });
  }

  /** The split in progress for the collection (see startSplit), or null. */
  splitInProgress(collection: string): { clusterId: number; seedLo: number; seedHi: number } | null {
    try {
      const r = this.db.query(`SELECT cluster_id, seed_lo, seed_hi FROM vec_index_split WHERE collection_name = ?`)
        .get(collection) as { cluster_id: number; seed_lo: number; seed_hi: number } | null;
      return r ? { clusterId: r.cluster_id, seedLo: r.seed_lo, seedHi: r.seed_hi } : null;
    } catch { return null; }   // a read-only handle on a file that predates the table
  }

  /** The largest of `clusterIds` holding more than `over` vectors, or null (none, or a shadow layout this code does not know).
   *  Each partition's chunk slots bound its count from above (chunks are part-filled after deletes and moves), so the exact
   *  count is taken only while a bound can still beat both `over` and the best found. Run once per converged sweep tick and
   *  once per split. MEASURED on a copy of the dev store (400,797 vectors, 477 clusters, 2026-11-23, box at load 9-14, warm):
   *  93-136 ms p50, 160 ms max, almost all of it the bounds GROUP BY (none past `over`: 93 ms); 3 s on a cold cache. */
  largestCluster(clusterIds: readonly number[], over = 0): { clusterId: number; size: number } | null {
    try {
      const live = new Set(clusterIds);
      const bounds = this.db.query(`SELECT partition00 AS p, SUM(size) AS slots FROM vec_chunks_p_chunks
                                     WHERE partition00 >= 0 GROUP BY 1 ORDER BY 2 DESC`).all() as Array<{ p: number; slots: number }>;
      let best: { clusterId: number; size: number } | null = null;
      for (const b of bounds) {
        if (b.slots <= over || (best && b.slots <= best.size)) break;
        if (!live.has(b.p)) continue;
        const n = this.clusterSize(b.p);
        if (n > over && (!best || n > best.size)) best = { clusterId: b.p, size: n };
      }
      return best;
    } catch { return null; }
  }

  /** Vectors in one cluster, exactly (0.5 ms for 3,761 rows on the store measured above). Throws on an unknown shadow layout. */
  private clusterSize(clusterId: number): number {
    return (this.db.query(`SELECT COUNT(*) AS n FROM vec_chunks_p_chunks c
                            CROSS JOIN vec_chunks_p_rowids r ON r.chunk_id = c.chunk_id WHERE c.partition00 = ?`)
      .get(clusterId) as { n: number }).n;
  }

  /** Vectors in each of `clusterIds`, in order: the children of a finished split, once per split. */
  clusterSizes(clusterIds: readonly number[]): number[] {
    return clusterIds.map(id => this.clusterSize(id));
  }

  /** Clusters a split could not divide (see finishSplit), or none. */
  unsplittableClusters(collection: string): number[] {
    try {
      return (this.db.query(`SELECT cluster_id FROM vec_index_unsplittable WHERE collection_name = ?`).all(collection) as Array<{ cluster_id: number }>)
        .map(r => r.cluster_id);
    } catch { return []; }   // a read-only handle on a file that predates the table
  }

  /** Up to `limit` vectors of one cluster (its leading rows), or null when the shadow layout is unknown. */
  clusterRows(clusterId: number, limit: number): Array<{ chunkId: string; embedding: Float32Array }> | null {
    const ids = this.shadowIdsInCluster(clusterId, true, limit);
    return ids && this.vecRowsById(ids).map(r => ({
      chunkId: r.chunk_id,
      embedding: new Float32Array(r.embedding.buffer, r.embedding.byteOffset, r.embedding.byteLength / 4),
    }));
  }

  /** Up to `limit` vectors with a direction, drawn at random from one cluster: the seeds of its split. */
  sampleClusterVectors(clusterId: number, limit: number): Array<{ chunkId: string; embedding: Float32Array }> {
    const ids = this.shadowIdsInCluster(clusterId, true, Number.MAX_SAFE_INTEGER) ?? [];
    const out: Array<{ chunkId: string; embedding: Float32Array }> = [];
    for (const i of defaultSample(ids.length, limit * 3)) {
      const [r] = this.vecRowsById([ids[i]!]);
      if (!r) continue;
      const embedding = new Float32Array(r.embedding.buffer, r.embedding.byteOffset, r.embedding.byteLength / 4);
      if (hasDirection(embedding)) out.push({ chunkId: r.chunk_id, embedding });
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Begin splitting `clusterId`: its seeds (consecutive ids from allocateClusterIds) join the set and the split is recorded,
   *  in one transaction. The cluster keeps its centroid, so its rows stay probed, until finishSplit. */
  startSplit(collection: string, clusterId: number, seeds: Centroid[]): void {
    const current = this.getCentroids(collection);
    const ids = seeds.map(c => c.clusterId);
    const ins = this.db.query(`INSERT INTO vec_cluster_centroids (collection_name, cluster_id, hit_count, centroid) VALUES (?, ?, ?, ?)`);
    this.db.transaction(() => {
      for (const c of seeds) ins.run(collection, c.clusterId, c.hitCount, new Uint8Array(new Float32Array(c.vector).buffer));
      this.db.query(`INSERT OR REPLACE INTO vec_index_split (collection_name, cluster_id, seed_lo, seed_hi) VALUES (?, ?, ?, ?)`)
        .run(collection, clusterId, Math.min(...ids), Math.max(...ids));
    })();
    this.centroidCache.set(collection, {
      fp: this.centroidFingerprint(collection), at: Date.now(), own: true,
      centroids: [...current, ...seeds.map(c => ({ clusterId: c.clusterId, vector: Array.from(new Float32Array(c.vector)), hitCount: c.hitCount }))],
    });
  }

  /** End the split: forget it and, with `dropCentroid` (every row has moved), remove the cluster's centroid, in one
   *  transaction, together with `more.dropIds` (seeds that won no row) and the `more.unsplittable` mark. add() checks its
   *  cluster against the live set right before it writes, so nothing lands under a dropped id. */
  finishSplit(collection: string, clusterId: number, dropCentroid: boolean, more?: { dropIds: number[]; unsplittable?: number }): void {
    const current = this.getCentroids(collection);
    const gone = new Set([...(dropCentroid ? [clusterId] : []), ...(more?.dropIds ?? [])]);
    const del = this.db.query(`DELETE FROM vec_cluster_centroids WHERE collection_name = ? AND cluster_id = ?`);
    this.db.transaction(() => {
      for (const id of gone) del.run(collection, id);
      this.db.query(`DELETE FROM vec_index_split WHERE collection_name = ?`).run(collection);
      if (more?.unsplittable !== undefined) {
        this.db.query(`INSERT OR IGNORE INTO vec_index_unsplittable (collection_name, cluster_id) VALUES (?, ?)`).run(collection, more.unsplittable);
      }
    })();
    this.centroidCache.set(collection, {
      fp: this.centroidFingerprint(collection), at: Date.now(), own: true,
      centroids: current.filter(c => !gone.has(c.clusterId)),
    });
  }

  /** Allocate `n` globally-unique cluster ids (never reused, never reset per
   *  collection — see Global Constraints), so a bare `cluster_id IN (...)`
   *  filter on vec_chunks_p is always collection-correct with no join needed.
   *  Backed by a real persisted sequence (reserved atomically, immediately —
   *  not derived from what's already committed to vec_cluster_centroids,
   *  which would hand out the same range twice if called again before the
   *  first allocation's centroids are persisted). */
  allocateClusterIds(_collection: string, n: number): number[] {
    const tx = this.db.transaction((): number => {
      const row = this.db.query(`SELECT next_id FROM vec_cluster_id_seq WHERE id = 1`).get() as { next_id: number };
      this.db.query(`UPDATE vec_cluster_id_seq SET next_id = ? WHERE id = 1`).run(row.next_id + n);
      return row.next_id;
    });
    const start = tx();
    return Array.from({ length: n }, (_, i) => start + i);
  }

  /** Chunk ids still carrying the unclustered sentinel, oldest first, up to `limit`. */
  getUnclusteredChunks(collection: string, limit: number): Array<{ chunkId: string; embedding: Float32Array }> {
    // TWO STEPS, deliberately. The obvious single JOIN measured 5,141 ms for 64 rows against the
    // real store versus 115 ms this way — 45x — and that cost was per sweep slice, on the writer
    // thread, which is what made an index build take the worker offline rather than merely take
    // a while.
    //
    // The plan explains it: SQLite drives from vec_chunk_meta, scanning every one of its 141k rows
    // for the collection and probing the virtual table for each, because LIMIT cannot be applied
    // until after the join. Taking candidates from the vec table FIRST bounds the work to `limit`
    // rows, and the collection check is then a prefix match on the (collection_name, chunk_id)
    // primary key over exactly those ids.
    const ids = this.shadowIdsInCluster(UNCLUSTERED, true, limit);
    const candidates = ids ? this.vecRowsById(ids) : this.db
      .query(`SELECT chunk_id, embedding FROM vec_chunks_p WHERE cluster_id = ${UNCLUSTERED} LIMIT ?`)
      .all(limit) as Array<{ chunk_id: string; embedding: Uint8Array }>;
    return this.filterToCollection(collection, candidates);
  }

  /** Keep only the rows belonging to `collection`. Indexed prefix lookup over the ids given,
   *  rather than a join that would scan the whole meta table. */
  private filterToCollection<T extends { chunk_id: string; embedding: Uint8Array }>(
    collection: string, rows: T[],
  ): Array<{ chunkId: string; embedding: Float32Array }> {
    if (rows.length === 0) return [];
    const placeholders = rows.map(() => '?').join(',');
    const inCollection = new Set(
      (this.db
        .query(`SELECT chunk_id FROM vec_chunk_meta WHERE collection_name = ? AND chunk_id IN (${placeholders})`)
        .all(collection, ...rows.map(r => r.chunk_id)) as Array<{ chunk_id: string }>)
        .map(r => r.chunk_id),
    );
    return rows
      .filter(r => inCollection.has(r.chunk_id))
      .map(r => ({
        chunkId: r.chunk_id,
        embedding: new Float32Array(r.embedding.buffer, r.embedding.byteOffset, r.embedding.byteLength / 4),
      }));
  }

  /** Up to `limit` vectors that have a direction (hasDirection), drawn at random from a collection regardless of cluster
   *  state: the bootstrap's seeds, and ONLY that, since every row is unclustered then.
   *
   *  The ids come from vec_chunk_meta, an ordinary table, and the vectors are read by key. This used to be
   *  `SELECT ... FROM vec_chunks_p LIMIT ?`: the first rows of the table, every call. An outside user's store was
   *  seeded from rows that were nearly all zero vectors (an embed failure stored them until 0.48.0), so 10 of its 11
   *  centroids were all-zero and every vector landed in the 11th. Three times `limit` ids are drawn so zero vectors can
   *  be skipped; the reads stop at `limit` usable ones.
   *
   *  MEASURED on a copy of the dev store (272,019 vectors x 1024, 2026-10-14): the draw (ORDER BY RANDOM() LIMIT 2721) is
   *  219 ms; a read by key is 2.1 ms cold, 0.9 ms warm, against 0.18 ms a row for a sequential scan of the first rows.
   *  The 907 seeds that store would get took 5.6-7.4 s reading 3x as many in one go; stopping at `limit` usable ones and
   *  yielding every 32 reads (~70 ms) takes 3.0-3.2 s in all, with the event loop stalled at most 232-477 ms (the draw
   *  plus one batch, once). Async, because the sweep awaits it. Fewer than `limit` come back only when the store holds
   *  fewer usable vectors. */
  async sampleAnyVectors(collection: string, limit: number): Promise<Array<{ chunkId: string; embedding: Float32Array }>> {
    const pool = (this.db
      .query(`SELECT chunk_id FROM vec_chunk_meta WHERE collection_name = ? ORDER BY RANDOM() LIMIT ?`)
      .all(collection, limit * 3) as Array<{ chunk_id: string }>).map(r => r.chunk_id);
    const q = this.db.query('SELECT chunk_id, embedding FROM vec_chunks_p WHERE chunk_id = ?');
    const out: Array<{ chunkId: string; embedding: Float32Array }> = [];
    for (let i = 0; i < pool.length && out.length < limit; i++) {
      const r = q.get(pool[i]!) as { chunk_id: string; embedding: Uint8Array } | null;
      if (r) {
        const embedding = new Float32Array(r.embedding.buffer, r.embedding.byteOffset, r.embedding.byteLength / 4);
        if (hasDirection(embedding)) out.push({ chunkId: r.chunk_id, embedding });
      }
      if (i % 32 === 31) await new Promise<void>(res => setImmediate(res));
    }
    return out;
  }

  /** `limit` vectors that sit in a cluster (cluster_id >= 0: not unclustered, not parked) of the collection, with each one's
   *  current cluster, for the periodic rebalance: the rows after a cursor in rowid order, wrapping at the end, so successive
   *  calls walk the whole corpus. sampleClusteredVectors returned the same leading rows every call, which pinned the
   *  rebalance (and every hit_count) to 64 rows for good: on the dev store all 64 sat in cluster 0, a cluster of 101.
   *
   *  A move is delete + insert, which gives the row a new, higher rowid (AUTOINCREMENT, verified), so a row moved during a
   *  lap is met once more before the lap ends, by then already in its nearest cluster.
   *
   *  The cursor is in memory and starts at a random rowid: a lap is corpus/64 sweeps (73 h on the dev store at the converged
   *  cadence), longer than a worker usually stays up, so a start at 0 would rebalance the head and never reach the rest.
   *  A layout of the shadow tables this code does not know falls back to the leading rows.
   *
   *  MEASURED on a copy of the dev store (279,227 vectors x 1024, 477 centroids, 2026-10-14, nice 19 on a box at load ~15),
   *  190 real sweep slices in two runs from random starts: the cursor read alone (64 ids) 5.2 ms p50, 25 p95, 63 max; with the
   *  64 reads by key (cold, where the same leading rows stayed warm) the sample is 89 ms p50, 206-350 p95, 725 max. A whole
   *  slice 1.3 s p50, 1.9-2.6 p95: nearest-centroid ranking (~0.9 s, yielding between rows) and the rewrite of all 477
   *  centroids (252-269 ms, unchanged by this) are most of it. Rows moved per slice: 3.9 and 9.7 mean (max 21); a 2,000-row
   *  random sample says 13.6% of the rows are not in the cluster of their nearest centroid, so a lap moves ~38k rows, ~100 s of
   *  write time in all. The move transaction: 41-54 ms p50, 184 p95, 501 max (929 p95 and 6.8 s max in a run whose disk was
   *  starved by ionice idle). Busy 2.3-2.4% of the 60 s interval, 0.6-0.8% of it holding the write lock. */
  sampleRebalanceVectors(
    collection: string,
    limit: number,
  ): Array<{ chunkId: string; embedding: Float32Array; clusterId: number }> {
    try {
      const page = this.db.query(
        `SELECT r.rowid AS rid, r.id AS id
           FROM vec_chunks_p_rowids r
           CROSS JOIN vec_chunks_p_chunks c ON c.chunk_id = r.chunk_id
           CROSS JOIN vec_chunk_meta m ON m.collection_name = ? AND m.chunk_id = r.id
          WHERE r.rowid > ? AND r.rowid <= ? AND c.partition00 >= 0
          ORDER BY r.rowid LIMIT ?`,
      );
      let after = this.rebalanceCursor.get(collection);
      if (after === undefined) {
        const top = this.db.query('SELECT MAX(rowid) AS m FROM vec_chunks_p_rowids').get() as { m: number | null };
        after = Math.floor(Math.random() * (top.m ?? 0));
      }
      const read = (lo: number, hi: number, n: number) => page.all(collection, lo, hi, n) as Array<{ rid: number; id: string }>;
      let rows = read(after, Number.MAX_SAFE_INTEGER, limit);
      if (rows.length < limit) rows = rows.concat(read(0, after, limit - rows.length));   // past the end: wrap to the head
      if (rows.length === 0) return [];
      this.rebalanceCursor.set(collection, rows[rows.length - 1]!.rid);
      return this.vecRowsById(rows.map(r => r.id)).map(r => ({
        chunkId: r.chunk_id,
        embedding: new Float32Array(r.embedding.buffer, r.embedding.byteOffset, r.embedding.byteLength / 4),
        clusterId: r.cluster_id,
      }));
    } catch { return this.sampleClusteredVectors(collection, limit); }
  }

  /** Sample of already-clustered vectors (cluster_id != sentinel) for a
   *  collection, including each one's current cluster. A plain LIMIT, not ORDER BY RANDOM() (that would force a full-table
   *  sort every tick), so it returns the same leading rows every call. That is what the repair's drain wants, which empties
   *  the set it reads from; the rebalance reads sampleRebalanceVectors instead, which rotates. */
  sampleClusteredVectors(
    collection: string,
    limit: number,
  ): Array<{ chunkId: string; embedding: Float32Array; clusterId: number }> {
    // Two-step, as above. This one also needs each row's current cluster, so it keeps its own
    // map rather than going through filterToCollection.
    const ids = this.shadowIdsInCluster(UNCLUSTERED, false, limit);
    const candidates = ids ? this.vecRowsById(ids) : this.db
      .query(`SELECT chunk_id, embedding, cluster_id FROM vec_chunks_p
               WHERE cluster_id != ${UNCLUSTERED} LIMIT ?`)
      .all(limit) as Array<{ chunk_id: string; embedding: Uint8Array; cluster_id: number }>;
    if (candidates.length === 0) return [];
    const placeholders = candidates.map(() => '?').join(',');
    const inCollection = new Set(
      (this.db
        .query(`SELECT chunk_id FROM vec_chunk_meta WHERE collection_name = ? AND chunk_id IN (${placeholders})`)
        .all(collection, ...candidates.map(c => c.chunk_id)) as Array<{ chunk_id: string }>)
        .map(r => r.chunk_id),
    );
    return candidates
      .filter(r => inCollection.has(r.chunk_id))
      .map(r => ({
        chunkId: r.chunk_id,
        embedding: new Float32Array(r.embedding.buffer, r.embedding.byteOffset, r.embedding.byteLength / 4),
        clusterId: r.cluster_id,
      }));
  }

  /** Move a chunk to a new cluster. UPDATE on a partition-key column is
   *  rejected by vec0 (spiked directly) — every reassignment is delete then
   *  reinsert. `embedding` is passed in (not re-read) since callers already
   *  have it from whichever batch-read produced this chunk. */
  /**
   * Move a batch of chunks to their assigned clusters in ONE transaction.
   *
   * `cluster_id` is a PARTITION KEY on the vec0 table, so changing it means delete + reinsert —
   * there is no UPDATE path. The cost that mattered was never that pair, though: the original
   * code prepared both statements INSIDE the per-row function and opened a transaction per row,
   * so assigning a corpus meant N statement preparations and N WAL commits.
   *
   * MEASURED on the real 143k-vector store: 49.13 ms/row one at a time versus 2.62 ms/row
   * batched — 18.7x, and the difference between a ~2 hour index build and a ~6 minute one. The
   * build being unaffordable is why IVF had never run on a large install at all, which in turn
   * is why every vector query brute-forced the whole store (615 ms each) and why theme discovery
   * was confined to the surfaced ninth of the corpus.
   *
   * Statements are prepared once and reused (see the class fields) rather than per call.
   */
  reassignClusterBatch(items: Array<{ chunkId: string; embedding: Float32Array; clusterId: number; fromClusterId?: number }>): number {
    if (items.length === 0) return 0;
    const del = this.reassignDelStmt ??= this.db.query(`DELETE FROM vec_chunks_p WHERE chunk_id = ?`);
    const ins = this.reassignInsStmt ??= this.db.query(
      `INSERT INTO vec_chunks_p (chunk_id, cluster_id, embedding) VALUES (?, ?, ?)`);
    const sel = this.reassignSelStmt ??= this.db.query(`SELECT embedding, cluster_id FROM vec_chunks_p WHERE chunk_id = ?`);
    let moved = 0;
    const tx = this.db.transaction(() => {
      for (const it of items) {
        const blob = new Uint8Array(it.embedding.buffer, it.embedding.byteOffset, it.embedding.byteLength);
        // Only re-insert what is still there AND unchanged: the sweep reads vectors, awaits nearestInBatch,
        // then lands here. A chunk deleted in that gap (re-index, orphan sweep) came back as a vec0 row with
        // no vec_chunk_meta row, which no orphan check can see; one re-embedded in that gap under the same
        // chunk_id (pending-embed, the zero-vector repair) got its old vector written back over the new one.
        // The read is inside the transaction, so nothing can change between it and the delete.
        // MEASURED on a copy of the dev store (230,653 vectors x 1024, 2026-10-01, 40 batches of 64, twice):
        // the 64 key reads are 8.4-9.0 ms p50 (0.15-0.19 ms/row; p95 26-36 ms) on a transaction that was
        // 30-34 ms p50 without them and is 37-40 ms with; the tail (p95 160-270 ms, the WAL commit) is unchanged.
        // One batch per 60 s sweep tick, so the writer's duty cycle stays under 0.5%.
        // `fromClusterId` (compactSlice): the row must also still sit in that cluster, or a move made since the read is undone.
        const stored = sel.get(it.chunkId) as { embedding: Uint8Array; cluster_id: number } | null;
        if (!stored || Buffer.compare(stored.embedding, blob) !== 0) continue;
        if (it.fromClusterId !== undefined && stored.cluster_id !== it.fromClusterId) continue;
        del.run(it.chunkId);
        ins.run(it.chunkId, it.clusterId, blob);
        moved++;
      }
    });
    tx();
    return moved;
  }

  /** Single-row form, kept for callers that genuinely move one chunk. Delegates so there is one
   *  implementation of the delete+reinsert rule. */
  reassignCluster(chunkId: string, embedding: Float32Array, clusterId: number): void {
    this.reassignClusterBatch([{ chunkId, embedding, clusterId }]);
  }

  /** Re-pack the index online, one transaction at a time. sqlite-vec 0.1.9 frees a chunk only once ALL its rows are deleted and
   *  never refills a hole in a chunk that is not its partition's last (inserts go to the last), so the rebalance's moves leave
   *  every partition sparser for good. Here the live rows of whole sparse chunks (fewer than COMPACT_BELOW_ROWS, sparsest first,
   *  at most `maxRows` rows) are deleted and re-inserted into the SAME cluster: each chunk empties and is freed, its rows land in
   *  the partition's last chunk. Never a partition's last chunk (its rows would land back in it), the unclustered or parked
   *  partitions, or the cluster a split is draining. Only the vec0 table is written: no centroid, hit_count or vec_chunk_meta
   *  row, so writeMark (and the finders' corpusMark) do not move. The rows are read and written with no await in between, and
   *  the write skips a row whose embedding or cluster changed since (reassignClusterBatch's guard).
   *  A layout of the shadow tables this code does not know compacts nothing. */
  compactSlice(maxRows: number = COMPACT_SLICE_ROWS): { moved: number; freedChunks: number } {
    const none = { moved: 0, freedChunks: 0 };
    let c = this.compactCandidates;
    // Used up: read again at once, unless nothing in it could be compacted (a split's chunks, say): then it waits out the TTL.
    if (!c || Date.now() - c.at > COMPACT_CANDIDATES_TTL_MS || (c.next >= c.list.length && c.used)) {
      c = this.compactCandidates = { at: Date.now(), next: 0, used: false, list: this.compactionCandidates() };
    }
    if (c.next >= c.list.length) return none;
    const splitting = new Set((this.db.query('SELECT cluster_id FROM vec_index_split').all() as Array<{ cluster_id: number }>)
      .map(r => r.cluster_id));
    const lastQ = this.db.query('SELECT MAX(chunk_id) AS last FROM vec_chunks_p_chunks WHERE partition00 = ?');
    const idsQ = this.db.query('SELECT id FROM vec_chunks_p_rowids WHERE chunk_id = ?');
    const taken: number[] = [];
    const items: Array<{ chunkId: string; embedding: Float32Array; clusterId: number; fromClusterId: number }> = [];
    for (; c.next < c.list.length; c.next++) {
      const { chunkId, clusterId } = c.list[c.next]!;
      // The list may be an hour old: a chunk freed since, or now its partition's last (the last one was freed), is passed over.
      if (splitting.has(clusterId) || (lastQ.get(clusterId) as { last: number | null }).last === chunkId) continue;
      const ids = (idsQ.all(chunkId) as Array<{ id: string }>).map(r => r.id);
      if (ids.length === 0) continue;
      if (items.length + ids.length > maxRows) {   // whole chunks only: this one leads the next slice (one past maxRows alone is skipped)
        if (items.length > 0) break;
        continue;
      }
      taken.push(chunkId);
      for (const r of this.vecRowsById(ids)) {
        items.push({
          chunkId: r.chunk_id, clusterId, fromClusterId: clusterId,
          embedding: new Float32Array(r.embedding.buffer, r.embedding.byteOffset, r.embedding.byteLength / 4),
        });
      }
    }
    if (items.length === 0) return none;
    c.used = true;
    const moved = this.reassignClusterBatch(items);
    const exists = this.db.query('SELECT 1 FROM vec_chunks_p_chunks WHERE chunk_id = ?');
    return { moved, freedChunks: taken.filter(id => !exists.get(id)).length };
  }

  /** Non-last chunks of real clusters with fewer than COMPACT_BELOW_ROWS live rows (popcount of the chunk's validity bitmap),
   *  sparsest first. Every chunk row is read: 168-246 ms for 6,905 chunks (3,186 candidates), so compactSlice caches the list. */
  private compactionCandidates(): Array<{ chunkId: number; clusterId: number }> {
    try {
      const rows = this.db.query('SELECT chunk_id, partition00 AS p, validity FROM vec_chunks_p_chunks WHERE partition00 >= 0')
        .all() as Array<{ chunk_id: number; p: number; validity: Uint8Array }>;
      const last = new Map<number, number>();
      for (const r of rows) if ((last.get(r.p) ?? -1) < r.chunk_id) last.set(r.p, r.chunk_id);
      const live = (b: Uint8Array) => { let n = 0; for (let x of b) for (; x; x &= x - 1) n++; return n; };
      return rows
        .filter(r => r.chunk_id !== last.get(r.p))
        .map(r => ({ chunkId: r.chunk_id, clusterId: r.p, n: live(r.validity) }))
        .filter(r => r.n < COMPACT_BELOW_ROWS)
        .sort((a, b) => a.n - b.n || a.chunkId - b.chunkId)
        .map(({ chunkId, clusterId }) => ({ chunkId, clusterId }));
    } catch { return []; }
  }

  /** Give at most `maxPages` free pages back to the file system, keeping `reservePages` on the freelist for the next inserts
   *  (a compaction re-inserts into new chunks). No-op, 0, unless the file is at auto_vacuum = INCREMENTAL (see
   *  setIncrementalAutoVacuum). Returns the pages released. One write transaction, ~0.1-0.2 ms a page (INCREMENTAL_VACUUM_MAX_PAGES);
   *  the file itself shrinks at the next checkpoint. */
  incrementalVacuumSlice(maxPages: number, reservePages: number): number {
    const pragma = (p: string) => Object.values(this.db.query(`PRAGMA ${p}`).get() as Record<string, number>)[0]!;
    if (pragma('auto_vacuum') !== 2) return 0;
    const free = pragma('freelist_count');
    const n = Math.floor(Math.min(maxPages, free - reservePages));
    if (n <= 0) return 0;   // incremental_vacuum(0), or below, empties the WHOLE freelist
    this.db.query(`PRAGMA incremental_vacuum(${n})`).all();
    return free - pragma('freelist_count');
  }

  /** Re-read the index's fill (live / slots), which sets the probe width (probeClustersFor). Two counts off the shadow tables,
   *  never the vec0 table: 55-59 ms warm (242 cold) on the 450k-vector copy, against 790-860 ms for vectorOccupancy. Null, and the plain width, when the layout is unknown. */
  refreshFill(): number | null {
    try {
      const live = (this.db.query('SELECT COUNT(*) AS n FROM vec_chunks_p_rowids').get() as { n: number }).n;
      const slots = (this.db.query('SELECT COALESCE(SUM(size), 0) AS n FROM vec_chunks_p_chunks').get() as { n: number }).n;
      return this.fill = slots > 0 ? live / slots : null;
    } catch { return this.fill = null; }
  }

  /**
   * Cheap index summary for /stats. Every query here was MEASURED before being wired in, because
   * /stats is polled every 2 s by `top`:
   *
   *   COUNT centroids                       11.6 ms   ok
   *   COUNT from vec_chunk_meta             13.7 ms   ok
   *   SUM(hit_count) from centroids          6.9 ms   ok  (no longer the progress figure, see below)
   *   COUNT vec_chunks_p WHERE cluster_id  1329.0 ms   REJECTED — would be a self-inflicted outage
   *
   * `assigned` is the vectors minus the rows at the unclustered sentinel, counted off the shadow tables' two indexes
   * (never the vec0 table above). It was the summed hit_count, which counts assignments ever made, not membership: it
   * read 100% through a repair's reset phase while every row went back to unclustered. MEASURED on a copy of the dev
   * store (400,797 vectors, 2026-11-23, box at load 25): 6 rows at -1 0.0 ms p50; the worst case, a first build with
   * every row still at -1, walks all of them: 141 ms p50 / 155 max (timed as the same count over every placed row).
   * The sentinel is shared by every collection in the file (a worker writes one); a layout this code does not know falls
   * back to the hit_count figure, clamped.
   */
  indexSummary(collection: string): { centroids: number; vectors: number; assigned: number; zeroCentroids: number } {
    const c = this.db
      .query(`SELECT COUNT(*) n, COALESCE(SUM(hit_count),0) h FROM vec_cluster_centroids WHERE collection_name = ?`)
      .get(collection) as { n: number; h: number };
    const v = this.db
      .query(`SELECT COUNT(*) n FROM vec_chunk_meta WHERE collection_name = ?`)
      .get(collection) as { n: number };
    // From the cached centroid set, not a SQL compare of the blobs: that read 477 x 4 KB of overflow pages on every /stats
    // poll, a path polled every 2 s. Measured on the 272k-vector dev copy: 43.7 ms p50 this way against 44.4 ms for the
    // summary without it; the SQL compare was 50.3 ms.
    const zeroCentroids = c.n === 0 ? 0 : this.getCentroids(collection).filter(x => isZeroVector(x.vector)).length;
    const unclustered = this.countUnclustered();
    return { centroids: c.n, vectors: v.n, assigned: unclustered === null ? Math.min(c.h, v.n) : Math.max(0, v.n - unclustered), zeroCentroids };
  }

  /** Rows at the unclustered sentinel (every collection), or null when the shadow layout is unknown. */
  private countUnclustered(): number | null {
    try {
      return (this.db.query(`SELECT COUNT(*) AS n FROM vec_chunks_p_chunks c
                               CROSS JOIN vec_chunks_p_rowids r ON r.chunk_id = c.chunk_id
                              WHERE c.partition00 = ${UNCLUSTERED}`).get() as { n: number }).n;
    } catch { return null; }
  }

  /** Count of rows still in the pre-A2 `vec_chunks` table (0 once fully
   *  migrated, or on a fresh install where that table was never populated). */
  countLegacyRows(): number {
    const row = this.db.query(`SELECT count(*) as n FROM vec_chunks`).get() as { n: number };
    return row.n;
  }

  /** Copy up to `limit` rows out of the legacy `vec_chunks` table into
   *  `vec_chunks_p` (with the unclustered sentinel), deleting them from the
   *  legacy table as they're copied. `vec_chunks` is never renamed or dropped
   *  — see Global Constraints. Returns how many rows were migrated. */
  migrateLegacyBatch(limit: number): number {
    const rows = this.db
      .query(`SELECT chunk_id, embedding FROM vec_chunks LIMIT ?`)
      .all(limit) as Array<{ chunk_id: string; embedding: Uint8Array }>;
    if (rows.length === 0) return 0;

    const insertNew = this.db.query(
      `INSERT INTO vec_chunks_p (chunk_id, cluster_id, embedding) VALUES (?, ?, ?)`
    );
    const deleteOld = this.db.query(`DELETE FROM vec_chunks WHERE chunk_id = ?`);
    const tx = this.db.transaction(() => {
      for (const row of rows) {
        insertNew.run(row.chunk_id, UNCLUSTERED, row.embedding);
        deleteOld.run(row.chunk_id);
      }
    });
    tx();
    return rows.length;
  }

  close(): void {
    this.db.close();
  }
}
