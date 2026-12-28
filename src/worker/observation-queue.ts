import { Database } from 'bun:sqlite';
import type { RawObservationEvent, ObservationQueueStatus } from '../shared/types.ts';
import { applyMigrations } from './migrations.ts';
import type { Migration } from './migrations.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS observation_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL,
  retries INTEGER NOT NULL DEFAULT 0,
  created_at_epoch INTEGER NOT NULL,
  processed_at_epoch INTEGER
);
CREATE INDEX IF NOT EXISTS idx_obsq_status ON observation_queue(status, created_at_epoch);
CREATE INDEX IF NOT EXISTS idx_obsq_session ON observation_queue(session_id, status);
`;

export const OBSERVATION_QUEUE_MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'add_last_error',
    up: (db) => db.exec('ALTER TABLE observation_queue ADD COLUMN last_error TEXT'),
  },
];

export interface ObservationQueueRow {
  id: number;
  session_id: string;
  project_id: string;
  payload: RawObservationEvent;
  status: ObservationQueueStatus;
  retries: number;
  created_at_epoch: number;
}

/** Turns already summarised: the dedupe key (dedupePending) and when. A finished row leaves observation_queue for one row here.
 *  It used to stay as status 'done' with its payload trimmed in place; the freed bytes stayed inside its page, where new rows
 *  (always appended) never went: 375,540 done rows held 912 MB of nothing in a 1.06 GB queue.db (28 Dec 2026).
 *  A deleted row gives its page back to the next ones. 'done' rows from before this are still read and pruned;
 *  `captain-memo vacuum` moves them over (moveDoneRows).
 *  MEASURED on a copy of a real queue (28 Dec 2026, 376k done rows, nice 10, load ~5), before -> after: markDone of 20 rows p50/p95/max
 *  0.49 / 13.8 / 120 -> 0.41 / 0.93 / 91 ms; 10,000 more finished rows grew the file by 38 MB -> 0; dedupe dry run 10.5 -> 10.6 ms.
 *  moveDoneRows (offline) 12.0 s: 376,265 rows -> 6,158 turns; the file after VACUUM 91 MB -> 2.9 MB, integrity ok. */
const DONE_SCHEMA = `
CREATE TABLE IF NOT EXISTS observation_done (
  session_id TEXT NOT NULL,
  prompt_number INTEGER NOT NULL,
  done_at_epoch INTEGER NOT NULL,
  PRIMARY KEY (session_id, prompt_number)
) WITHOUT ROWID;
`;

/** Record the turns of the rows matching `where` (first bound value: the time, NULL = each row's own) and delete the rows. A
 *  payload without a prompt number has no key to keep. Call it inside a transaction. */
function finishRows(db: Database, where: string, at: number | null, ids: number[] = []): number {
  const pn = "json_extract(payload, '$.prompt_number')", sid = "json_extract(payload, '$.session_id')";
  db.query(
    `INSERT INTO observation_done (session_id, prompt_number, done_at_epoch)
       SELECT ${sid}, ${pn}, MAX(COALESCE(?, processed_at_epoch, created_at_epoch)) FROM observation_queue
       WHERE ${where} AND ${sid} IS NOT NULL AND ${pn} IS NOT NULL GROUP BY 1, 2
     ON CONFLICT DO UPDATE SET done_at_epoch = MAX(done_at_epoch, excluded.done_at_epoch)`,
  ).run(at, ...ids);
  return Number(db.query(`DELETE FROM observation_queue WHERE ${where}`).run(...ids).changes ?? 0);
}

/** Move every 'done' row an older version left in the queue to observation_done. For `captain-memo vacuum`, with the worker
 *  stopped, just before the VACUUM that hands the space back. Returns the rows moved. */
export function moveDoneRows(db: Database): number {
  db.exec(DONE_SCHEMA);
  return db.transaction(() => finishRows(db, "status = 'done'", null))();
}

export class ObservationQueue {
  private db: Database;

  /** `recoverProcessing` is for the worker's own boot only: a CLI opener (queue retry/dedupe, maintenance) running
   *  beside a live worker would otherwise push the worker's claimed rows back to pending and get them summarized twice. */
  constructor(path: string, opts: { recoverProcessing?: boolean } = {}) {
    this.db = new Database(path);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');   // see observations-store.ts
    this.db.exec(SCHEMA);
    this.db.exec(DONE_SCHEMA);
    applyMigrations(this.db, OBSERVATION_QUEUE_MIGRATIONS);
    // Startup recovery: rows stuck in 'processing' from a worker crash should
    // be retried, not abandoned. Without this, the queue.processing counter
    // grows monotonically across restarts.
    if (opts.recoverProcessing) this.db.exec(`UPDATE observation_queue SET status = 'pending' WHERE status = 'processing'`);
  }

  enqueue(event: RawObservationEvent): number {
    const result = this.db
      .query(
        `INSERT INTO observation_queue
          (session_id, project_id, payload, status, retries, created_at_epoch)
         VALUES (?, ?, ?, 'pending', 0, ?)`
      )
      .run(
        event.session_id,
        event.project_id,
        JSON.stringify(event),
        Math.floor(Date.now() / 1000)
      );
    return Number(result.lastInsertRowid);
  }

  /**
   * Atomically claim up to `limit` pending rows; flips them to processing. With `sessionId` (non-empty) only
   * that session's rows: the Stop hook's flush summarizes its own session, the tick (no id) drains everyone.
   * EXPLAIN QUERY PLAN (scratch DB, 5,000 rows): SEARCH USING INDEX idx_obsq_session (session_id=? AND status=?).
   */
  takeBatch(limit: number, sessionId?: string): ObservationQueueRow[] {
    const rows = this.db.transaction(() => {
      const selected = this.db
        .query(
          `SELECT id, session_id, project_id, payload, status, retries, created_at_epoch
           FROM observation_queue
           WHERE status = 'pending'${sessionId ? ' AND session_id = ?' : ''}
           ORDER BY created_at_epoch ASC, id ASC
           LIMIT ?`
        )
        .all(...(sessionId ? [sessionId, limit] : [limit])) as Array<{
          id: number; session_id: string; project_id: string;
          payload: string; status: ObservationQueueStatus;
          retries: number; created_at_epoch: number;
        }>;
      if (selected.length === 0) return [];
      const ids = selected.map(r => r.id);
      const placeholders = ids.map(() => '?').join(',');
      this.db
        .query(`UPDATE observation_queue SET status = 'processing' WHERE id IN (${placeholders})`)
        .run(...ids);
      return selected.map(r => ({
        ...r,
        status: 'processing' as const,
        payload: JSON.parse(r.payload) as RawObservationEvent,
      }));
    })();
    return rows;
  }

  /** Drop pending rows that are re-enqueued copies of a turn this queue already holds.
   *
   *  Repair tool for the capture amplification bug: a growing session's marker (mtime:size) changed on
   *  every append while extract() had no cursor, so the whole file was re-enqueued each tick. An
   *  affected install carries tens of thousands of pending rows that re-summarise turns it already has,
   *  and each one is a real LLM call — draining them costs money to produce nothing.
   *
   *  Identity is (session_id, prompt_number): for transcript readers a 1-based index within the session, stable across
   *  re-extracts of an append-only log. Deliberately NOT the whole payload — codex-source seeds its
   *  clock from now() when a session carries no timestamps, so ts_epoch can differ between extracts of
   *  the same turn and payload equality would miss real duplicates.
   *
   *  Only rows a transcript reader enqueued (source 'capture:*', agy excepted: its pieces share prompt 1 by design) are candidates. Hook rows (Claude Code, native Codex,
   *  pre-compact) are one row per tool call, so several rows of one prompt share the key by design: deleting "duplicates"
   *  there drops real, unsummarised work (#1663: with every Claude Code row at prompt 0, a dry run on the live queue flagged
   *  every pending row).
   *
   *  Two classes are removed, and nothing else:
   *    1. a pending row whose turn is already `done` — it has been summarised; re-doing it is waste;
   *    2. pending rows duplicating another pending row — the lowest id is kept.
   *  Rows in `processing` are never touched, and never used to justify deleting a sibling: a row being
   *  summarised right now must not have its only twin removed out from under the worker.
   *
   *  `apply: false` (the default) reports what it WOULD do and changes nothing. */
  dedupePending(opts: { apply?: boolean } = {}): {
    duplicate_of_done: number; duplicate_pending: number; pending_before: number; applied: boolean;
  } {
    const apply = opts.apply === true;
    const key = "json_extract(payload,'$.session_id') || '|' || json_extract(payload,'$.prompt_number')";
    // capture:agy is out too: it numbers every piece of a session 1 on purpose (agy-source.ts, one observation window), so its
    // pieces 2..N would read as duplicates of piece 1.
    const captured = "json_extract(payload,'$.source') LIKE 'capture:%' AND json_extract(payload,'$.source') <> 'capture:agy'";
    const pendingBefore = this.pendingCount();

    const ofDone = this.db.query(
      `SELECT id FROM observation_queue WHERE status = 'pending' AND ${captured} AND ${key} IN
         (SELECT ${key} FROM observation_queue WHERE status = 'done'
          UNION ALL SELECT session_id || '|' || prompt_number FROM observation_done)`,
    ).all() as Array<{ id: number }>;

    const dupPending = this.db.query(
      `SELECT id FROM observation_queue WHERE status = 'pending' AND ${captured}
         AND id NOT IN (SELECT MIN(id) FROM observation_queue WHERE status = 'pending' AND ${captured} GROUP BY ${key})
         AND id NOT IN (${ofDone.map(r => r.id).join(',') || '-1'})`,
    ).all() as Array<{ id: number }>;

    if (apply) {
      const ids = [...ofDone, ...dupPending].map(r => r.id);
      const tx = this.db.transaction(() => {
        for (let i = 0; i < ids.length; i += 500) {
          const slice = ids.slice(i, i + 500);
          this.db.query(`DELETE FROM observation_queue WHERE id IN (${slice.map(() => '?').join(',')})`)
            .run(...slice);
        }
      });
      tx();
    }
    return {
      duplicate_of_done: ofDone.length,
      duplicate_pending: dupPending.length,
      pending_before: pendingBefore,
      applied: apply,
    };
  }

  /** How many finished turns are being retained (plus the 'done' rows of an older version). */
  doneCount(): number {
    return (this.db.query("SELECT (SELECT COUNT(*) FROM observation_done) + (SELECT COUNT(*) FROM observation_queue WHERE status = 'done') AS n")
      .get() as { n: number }).n;
  }

  /** Test seam: backdate a turn's completion so retention can be exercised deterministically. */
  _setDoneAt(sessionId: string, promptNumber: number, epochSeconds: number): void {
    this.db.query('UPDATE observation_done SET done_at_epoch = ? WHERE session_id = ? AND prompt_number = ?').run(epochSeconds, sessionId, promptNumber);
  }

  /** Forget the finished turns completed before `olderThanEpoch` (and an older version's 'done' rows). Returns how many went;
   *  `dryRun` only counts them.
   *
   *  ONLY finished work is eligible. pending/processing/failed are live or actionable state: a failed row
   *  is a thing an operator may still want to see, and deleting a processing row would pull work out from
   *  under the worker mid-flight.
   *
   *  The trade to know about: dedupePending reads finished turns to recognise "this turn was already
   *  summarised", so a shorter window makes that repair blind to older work. It still catches
   *  duplicate-of-pending either way, and the amplification that made the repair necessary is fixed —
   *  but this is why the default window is generous rather than a day or two. */
  pruneDone(olderThanEpoch: number, dryRun = false): number {
    // `created_at_epoch < ?1` is implied (processed_at was stamped at completion, so processed >= created) and
    // lets idx_obsq_status(status, created_at_epoch) range-scan only the eligible rows. Without it every done row's
    // fat payload was read to test processed_at: 1.3 s on the writer every hour even when nothing was due (118k rows).
    const eligible = [
      "observation_queue WHERE status = 'done' AND created_at_epoch < ?1 AND processed_at_epoch < ?1",
      'observation_done WHERE done_at_epoch < ?1',
    ];
    let n = 0;
    for (const from of eligible) {
      n += dryRun
        ? (this.db.query(`SELECT COUNT(*) AS n FROM ${from}`).get(olderThanEpoch) as { n: number }).n
        : Number(this.db.query(`DELETE FROM ${from}`).run(olderThanEpoch).changes ?? 0);
    }
    return n;
  }

  /** Return freed pages to the filesystem. SQLite does NOT shrink a file on DELETE — the pages go on the
   *  free list and the 610 MB stays 610 MB — so a prune without this reclaims nothing an operator can
   *  see. VACUUM rewrites the file and needs room for a copy, which is why it is a separate, deliberate
   *  call rather than something folded into every prune. Returns false when the checkpoint could not
   *  complete (another connection held the WAL), i.e. the file has not shrunk yet. */
  reclaim(): boolean {
    this.db.exec('VACUUM');
    // …and CHECKPOINT, or in WAL mode the rewrite lands in the -wal file and the main database is
    // exactly as large as before. Measured: VACUUM alone left a 2.8 MB test file at 2.8 MB.
    const r = this.db.query('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number } | null;
    return !r || r.busy === 0;
  }

  /** FORGET: the queued turns whose EVENT time is in [since, until] and that still hold their text (pending, processing,
   *  failed; a finished turn keeps only its key). created_at_epoch (enqueue time) is never before the event, so it bounds
   *  the scan through idx_obsq_status. MEASURED on a copy of a real queue (184,679 rows): a day's window 0.37 s, worst case. */
  forgetWindow(sinceEpoch: number, untilEpoch: number, apply: boolean): number {
    const where = "status IN ('pending','processing','failed') AND created_at_epoch >= ?1 AND json_extract(payload, '$.ts_epoch') BETWEEN ?1 AND ?2";
    if (!apply) return (this.db.query(`SELECT COUNT(*) AS n FROM observation_queue WHERE ${where}`).get(sinceEpoch, untilEpoch) as { n: number }).n;
    return Number(this.db.query(`DELETE FROM observation_queue WHERE ${where}`).run(sinceEpoch, untilEpoch).changes ?? 0);
  }

  /** True when none of `ids` is still queued: a forget removed the turns while their summary was being written. */
  allGone(ids: number[]): boolean {
    if (ids.length === 0) return false;
    return !this.db.query(`SELECT 1 FROM observation_queue WHERE id IN (${ids.map(() => '?').join(',')}) LIMIT 1`).get(...ids);
  }

  /** The rows are summarised: they leave the queue, their turns go to observation_done. */
  markDone(ids: number[]): void {
    if (ids.length === 0) return;
    this.db.transaction(() => finishRows(this.db, `id IN (${ids.map(() => '?').join(',')})`, Math.floor(Date.now() / 1000), ids))();
  }

  /**
   * Increment retries; if retries < maxRetries flip back to pending,
   * otherwise mark failed permanently. Stores the most recent error message
   * so /stats and doctor can surface why a row failed.
   */
  markFailed(ids: number[], maxRetries = 3, errorMessage?: string): void {
    if (ids.length === 0) return;
    const tx = this.db.transaction(() => {
      for (const id of ids) {
        const row = this.db
          .query('SELECT retries FROM observation_queue WHERE id = ?')
          .get(id) as { retries: number } | undefined;
        if (!row) continue;
        const next = row.retries + 1;
        const status = next >= maxRetries ? 'failed' : 'pending';
        this.db
          .query(`UPDATE observation_queue SET status = ?, retries = ?, last_error = ? WHERE id = ?`)
          .run(status, next, errorMessage ?? null, id);
      }
    });
    tx();
  }

  /**
   * Mark rows as permanently failed regardless of retries — for errors that
   * would never succeed on retry (auth failure, schema rejection, etc.).
   * Stops the retry-storm pattern that would otherwise burn API quota.
   */
  markPermanent(ids: number[], errorMessage: string): void {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(',');
    this.db
      .query(`UPDATE observation_queue SET status = 'failed', last_error = ? WHERE id IN (${placeholders})`)
      .run(errorMessage, ...ids);
  }

  /**
   * Flip rows back to 'pending' WITHOUT counting a retry — for a transient outage
   * (summarizer API overloaded/unreachable) that must NOT dead-letter observations.
   * The obs-batch backoff cooldown handles the spacing; markFailed's retry counter
   * is reserved for genuine per-item failures that should eventually dead-letter.
   */
  requeue(ids: number[]): void {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(',');
    this.db
      .query(`UPDATE observation_queue SET status = 'pending' WHERE id IN (${placeholders})`)
      .run(...ids);
  }

  /**
   * Revive dead-lettered rows: 'failed' → 'pending', retry counter cleared.
   *
   * markPermanent is right to give up — a retry storm against an auth failure burns quota to no end —
   * but giving up was the WHOLE story: nothing ever tried again, and the rows sat 'failed' forever. So a
   * captain whose credentials lapsed for an afternoon lost every observation queued in that window,
   * permanently and silently. Observed on one workstation: 37 rows dead-lettered while its OAuth token was
   * stale, every one of which would summarise fine now.
   *
   * `dryRun` reports what WOULD move without touching anything, because "unlose my memory" deserves a
   * look before it runs. `limit` bounds a revival on a corpus with a large dead-letter pile — each row
   * is a real model call, so releasing 40,000 at once is a bill, not a repair.
   *
   * ponytail: revives ALL failed rows, not just the auth-shaped ones. last_error is free text from
   * whatever threw, so classifying it here would be guesswork; a row that fails again just dead-letters
   * again, which costs one call and is self-correcting. Filter by reason when a real case needs it.
   */
  retryFailed(opts: { limit?: number; dryRun?: boolean } = {}): { revived: number; failedRemaining: number } {
    const limit = opts.limit ?? 1000;
    const ids = (this.db
      .query(`SELECT id FROM observation_queue WHERE status = 'failed' ORDER BY id ASC LIMIT ?`)
      .all(limit) as Array<{ id: number }>).map(r => r.id);
    if (ids.length > 0 && !opts.dryRun) {
      const placeholders = ids.map(() => '?').join(',');
      this.db
        .query(`UPDATE observation_queue SET status = 'pending', retries = 0, last_error = NULL WHERE id IN (${placeholders})`)
        .run(...ids);
    }
    // A live release has ALREADY left the count; a dry run has not, so only that path subtracts.
    const failedRemaining = opts.dryRun ? this.failedCount() - ids.length : this.failedCount();
    return { revived: ids.length, failedRemaining };
  }

  pendingCount(): number {
    return (this.db
      .query(`SELECT COUNT(*) AS n FROM observation_queue WHERE status = 'pending'`)
      .get() as { n: number }).n;
  }

  processingCount(): number {
    return (this.db
      .query(`SELECT COUNT(*) AS n FROM observation_queue WHERE status = 'processing'`)
      .get() as { n: number }).n;
  }

  failedCount(): number {
    return (this.db
      .query(`SELECT COUNT(*) AS n FROM observation_queue WHERE status = 'failed'`)
      .get() as { n: number }).n;
  }

  close(): void {
    this.db.close();
  }
}
