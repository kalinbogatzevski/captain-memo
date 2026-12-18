import { existsSync, statSync, statfsSync } from 'fs';
import { dirname, join } from 'path';
import { Database } from 'bun:sqlite';
import { workerHealth } from '../client.ts';
import { fmtBytes } from '../../shared/format.ts';
import { VectorStore, VEC_CHUNK_SIZE, VECTOR_JOURNAL_SIZE_LIMIT, setIncrementalAutoVacuum } from '../../worker/vector-store.ts';
import { DATA_DIR, DEFAULT_WORKER_PORT, META_DB_PATH, QUEUE_DB_PATH, VECTOR_DB_DIR } from '../../shared/paths.ts';
import { stubDonePayloads } from '../../worker/observation-queue.ts';
import { isWindows } from '../../shared/platform.ts';
import { getServiceManager } from '../../services/service-manager/index.ts';
import { acquireVacuumLock, releaseVacuumLock } from '../../shared/vacuum-lock.ts';

const TARGETS: Array<{ label: string; path: string }> = [
  { label: 'meta.sqlite3', path: META_DB_PATH },
  { label: 'vector-db/embeddings.db', path: join(VECTOR_DB_DIR, 'embeddings.db') },
  { label: 'queue.db', path: QUEUE_DB_PATH },
];

/** Size of a SQLite database AS IT SITS ON DISK — the main file plus its -wal and -shm. A store
 *  mid-checkpoint can carry a -wal as large as the database itself, so measuring the main file
 *  alone reports a saving the user cannot see in `du`. */
function fileSize(path: string): number {
  let total = 0;
  for (const p of [path, `${path}-wal`, `${path}-shm`]) {
    if (!existsSync(p)) continue;
    try { total += statSync(p).size; } catch { /* raced with a checkpoint; treat as 0 */ }
  }
  return total;
}

// Bounded (3 s): a listener that never answers must not hang the command.
async function workerIsRunning(): Promise<boolean> {
  return (await workerHealth()).healthy;
}


/** Free space a VACUUM needs, as a multiple of the file's LIVE pages ((page_count - freelist_count) x page_size): the rewritten copy
 *  in a temp file plus the same again in the WAL (2.45 GB here), both held until the checkpoint after it. MEASURED on copies of the
 *  dev store's vector file (2026-12-05, 450,057 vectors, after compaction: 3.73 GB file, 2.44 GB live): df used rose 4.90 GB during
 *  the VACUUM = 2.01x live (both auto_vacuum modes), and 4.99 GB = 2.05x in the end-to-end `captain-memo vacuum` rehearsal (a
 *  shared box, so df includes other writers). 2.2 is ~7% over the larger. Counted against the data dir's file system even when
 *  SQLITE_TMPDIR / TMPDIR puts the temp copy elsewhere: there it over-asks, the safe side. */
export const VACUUM_PEAK_FACTOR = 2.2;

/** Whether `free` bytes are enough to VACUUM `db` (VACUUM_PEAK_FACTOR x its live pages), and what it needs. `free` NaN (no figure
 *  on this platform): room, so the VACUUM runs unchecked as it always did. */
export function vacuumRoom(db: Database, free: number): { room: boolean; need: number } {
  const pragma = (p: string) => Object.values(db.query(`PRAGMA ${p}`).get() as Record<string, number>)[0]!;
  const need = Math.ceil(VACUUM_PEAK_FACTOR * (pragma('page_count') - pragma('freelist_count')) * pragma('page_size'));
  return { room: !(free < need), need };   // NaN compares false
}

/** Free bytes on the file system holding `dir`; throws where the platform cannot say. */
export function freeBytesOn(dir: string): number {
  const s = statfsSync(dir);
  return Number(s.bavail) * Number(s.bsize);
}

/** The partitioned vector table's embedding width, chunk size (null: no chunk_size clause, vec0's 1024) and live rows, or null when this file
 *  has none (meta.sqlite3) or a shape this code does not recognise. */
function vectorTable(path: string): { dim: number; chunkSize: number | null; live: number } | null {
  const db = new Database(path, { readonly: true });
  try {
    const sql = (db.query(`SELECT sql FROM sqlite_master WHERE type='table' AND name='vec_chunks_p'`).get() as { sql: string } | null)?.sql;
    const m = sql ? /embedding\s+FLOAT\s*\[\s*(\d+)\s*\]/i.exec(sql) : null;
    if (!m) return null;
    const c = /chunk_size\s*=\s*(\d+)/.exec(sql!);
    let live = 0;
    try { live = (db.query('SELECT COUNT(*) AS n FROM vec_chunks_p_rowids').get() as { n: number }).n; } catch { /* unknown shadow layout: compactSlice moves nothing */ }
    return { dim: Number(m[1]), chunkSize: c ? Number(c[1]) : null, live };
  } finally { db.close(); }
}

/** Pack the vector index, if this file has one. Built at another chunk size: re-laid at VEC_CHUNK_SIZE (copy out, drop, recreate,
 *  copy back; chunk_size is fixed at CREATE time). Already at VEC_CHUNK_SIZE: compacted, VectorStore.compactSlice until it moves
 *  nothing, each slice its own transaction. That replaces the same-size re-pack, which copied every vector twice in ONE
 *  transaction (past 50 min on the dev store, 2026-12-05). Compaction on a copy of that store (450,057 vectors, 6,905 chunks):
 *  passes at <16..<64 live rows moved 93,889 rows in 4 passes, 6,905 -> 4,453 chunks, 1.285 GB to the freelist, the same ids and
 *  distances; the VACUUM after it hands that back. End to end in `captain-memo vacuum` on that copy (nice 19, ionice idle, box at
 *  load 12-16): the drain moved the same 93,889 rows and freed 3,186 chunks in 307 s, and the 50 queries checked after the VACUUM
 *  returned the same ids and distances. Null when the file has no vector table.
 *
 *  Failure is reported and swallowed: packing is an optimisation and must never be the reason a vacuum aborts. A compaction
 *  stopped part-way leaves every slice before it committed and the index whole. */
export function packVectorIndex(path: string): { relaid: number; moved: number; freedChunks: number } | null {
  let store: VectorStore | null = null;
  const done = { relaid: 0, moved: 0, freedChunks: 0 };
  try {
    const t = vectorTable(path);
    if (!t) return null;
    store = new VectorStore({ dbPath: path, dimension: t.dim });
    if (t.chunkSize !== VEC_CHUNK_SIZE) {
      done.relaid = store.rebuildChunkLayout(VEC_CHUNK_SIZE)?.moved ?? 0;
      return done;
    }
    // Every slice frees the chunks it empties, so the drain ends; the cap is for a layout that would not (a vec0 change).
    for (let r = store.compactSlice(); r.moved > 0 && done.moved < 2 * t.live; r = store.compactSlice()) {
      done.moved += r.moved;
      done.freedChunks += r.freedChunks;
    }
    return done;
  } catch (err) {
    console.log(`  (vector index packing stopped: ${(err as Error).message})`);
    return done;
  } finally {
    store?.close();
  }
}

/** #1628: the lock is taken BEFORE the worker is stopped and dropped only after everything else (the worker restart
 *  included), so no self-heal, auto-update or Restart=always start can open a store mid-vacuum; a worker that does start
 *  waits in its entrypoint (shared/vacuum-lock.ts). A killed vacuum stops blocking at once: the lock is live only while
 *  this process is. */
export async function vacuumCommand(args: string[] = []): Promise<number> {
  const lock = acquireVacuumLock();
  if (!lock.ok) {
    console.error(`Another vacuum is running (pid ${lock.holder.pid}, since ${lock.holder.started_at}).`);
    return 1;
  }
  try { return await vacuumLocked(args); } finally { releaseVacuumLock(); }
}

async function vacuumLocked(args: string[]): Promise<number> {
  const force = args.includes('--force');

  // VACUUM acquires an exclusive write lock — racing with the worker corrupts
  // nothing but will block one side or fail. With --force we stop the worker
  // ourselves around the VACUUM and restart it after; otherwise we refuse and
  // tell the user how to stop it (OS-aware: no systemctl text on Windows).
  let stoppedByUs = false;
  if (await workerIsRunning()) {
    if (!force) {
      const stopHint = isWindows
        ? 'Stop the worker first so VACUUM can take an exclusive lock:\n' +
          '  captain-memo stop          (or disable the captain-memo-worker Scheduled Task)\n' +
          '  captain-memo vacuum\n' +
          '  captain-memo start'
        : 'Stop the worker first so VACUUM can take an exclusive lock:\n' +
          '  systemctl --user stop captain-memo-worker\n' +
          '  captain-memo vacuum\n' +
          '  systemctl --user start captain-memo-worker';
      console.error(
        'Worker is running. ' + stopHint +
        '\n\nOr re-run with --force to stop it automatically, VACUUM, then restart.',
      );
      return 1;
    }
    // --force: stop gracefully (POST /shutdown releases the SQLite lock cleanly).
    const svc = getServiceManager();
    console.log('Stopping worker for VACUUM ...');
    await svc.stop('captain-memo-worker', { graceful: true, port: DEFAULT_WORKER_PORT });
    stoppedByUs = true;
  }

  console.log(`Vacuuming ${DATA_DIR}/ ...`);
  let totalBefore = 0;
  let relaidChunks = 0;
  let totalAfter = 0;

  try {
    for (const t of TARGETS) {
      if (!existsSync(t.path)) {
        console.log(`  ${t.label.padEnd(32)} (missing — skipped)`);
        continue;
      }
      const before = fileSize(t.path);
      const t0 = performance.now();
      const packed = packVectorIndex(t.path);
      relaidChunks += packed?.relaid ?? 0;
      if (packed?.moved) {
        console.log(`  vector index compacted: ${packed.moved.toLocaleString()} vectors moved, ${packed.freedChunks.toLocaleString()} chunks freed `
          + `(${((performance.now() - t0) / 1000).toFixed(0)} s)`);
      }
      const db = new Database(t.path);
      try {
        // Per connection, not stored in the file: with it the WAL is cut back to 64 MiB whenever it restarts, so a checkpoint
        // that cannot TRUNCATE (below) still does not leave a WAL as large as the file (VECTOR_JOURNAL_SIZE_LIMIT).
        db.exec(`PRAGMA journal_size_limit = ${VECTOR_JOURNAL_SIZE_LIMIT}`);
        // Checkpoint the WAL first so VACUUM sees the latest state on disk
        // (without this, freed pages held only in WAL frames don't get reclaimed).
        try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* not all DBs are WAL */ }
        // Re-lay the vector index if it predates the chunk_size default. vec0 fixes chunk_size at
        // CREATE time and scans whole chunks, so a store built at the stock 1024 against ~300-vector
        // clusters carries ~70% empty space AND pays for scanning it. Measured on a 144k-vector
        // store: 1888 MB -> 578 MB, p50 62.7 ms -> 36.4 ms, results byte-identical.
        //
        // It belongs here rather than in the sweep: chunk_size cannot be altered in place, so the
        // rebuild is copy-out/drop/recreate/copy-back, and that needs the exclusive lock VACUUM has
        // already taken with the worker stopped. Running it under a live worker is not safe.
        let room = true;
        if (packed) {
          let free = NaN;
          try { free = freeBytesOn(dirname(t.path)); } catch { /* no statfs here: the VACUUM runs unchecked, as it always did */ }
          const r = vacuumRoom(db, free);
          room = r.room;
          const need = r.need;
          if (!room) {
            console.log(`  ${t.label} NOT vacuumed: it needs ${fmtBytes(need)} free (its live pages copied to a temp file and again `
              + `to the WAL) and ${dirname(t.path)} has ${fmtBytes(free)}. The compaction stands; its freed pages stay in the file for new vectors.`);
          } else {
            // INCREMENTAL, so the worker hands back what its own compaction frees (incrementalVacuumSlice). It takes effect at this
            // VACUUM, and every later VACUUM keeps it.
            setIncrementalAutoVacuum(db);
          }
        }
        if (t.path === QUEUE_DB_PATH) {
          const n = stubDonePayloads(db);
          if (n > 0) console.log(`  queue: ${n.toLocaleString()} finished rows trimmed to their dedupe key`);
        }
        if (room) db.exec('VACUUM;');
        // And checkpoint AFTER. VACUUM rewrites the entire database, and in WAL mode that rewrite
        // goes THROUGH the WAL — so vacuuming a 730 MB store leaves a ~730 MB -wal beside it and
        // the reported saving is fiction until it drains. Checkpointing before only (which is what
        // this did) made `vacuum` claim 1.17 GB freed while 734 MB sat in the WAL.
        try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* not all DBs are WAL */ }
      } finally {
        db.close();
      }
      const after = fileSize(t.path);
      totalBefore += before;
      totalAfter += after;
      const saved = before - after;
      let pct = '';
      if (before > 0 && saved > 0) {
        pct = ` (-${((saved / before) * 100).toFixed(0)}%)`;
      }
      console.log(`  ${t.label.padEnd(32)} ${fmtBytes(before)} → ${fmtBytes(after)}${pct} (${((performance.now() - t0) / 1000).toFixed(0)} s)`);
    }
  } finally {
    // Always restart the worker if we stopped it — even if VACUUM threw.
    if (stoppedByUs) {
      console.log('Restarting worker ...');
      await getServiceManager().start('captain-memo-worker');
    }
  }

  const totalSaved = totalBefore - totalAfter;
  console.log('─────────────────────────────────────────────');
  if (relaidChunks > 0) {
    console.log(`  Vector index re-laid at ${VEC_CHUNK_SIZE} vectors/chunk (${relaidChunks.toLocaleString()} vectors)`);
  }
  console.log(`  Total: ${fmtBytes(totalBefore)} → ${fmtBytes(totalAfter)}  (saved ${fmtBytes(totalSaved)})`);
  return 0;
}
