import { Database } from 'bun:sqlite';
import type { Observation, ObservationType, RetrievalSource } from '../shared/types.ts';
import { applyMigrations } from './migrations.ts';
import type { Migration } from './migrations.ts';
import type { TideConfig, TideRow, TideState } from './tide.ts';
import { groupBySimilarity, DEFAULT_SIMILARITY_THRESHOLD } from '../shared/title-similarity.ts';
import { mergeBlocked } from '../shared/merge-guard.ts';
import { parseVersion, compareVersion } from './version-parse.ts';
import { asOriginAgent } from '../shared/origin-agent.ts';
import type { OriginAgent } from '../shared/origin-agent.ts';
import { readPaged, PAGE_ROWS } from '../shared/paged-read.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  prompt_number INTEGER NOT NULL,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  narrative TEXT NOT NULL DEFAULT '',
  facts TEXT NOT NULL DEFAULT '[]',
  concepts TEXT NOT NULL DEFAULT '[]',
  files_read TEXT NOT NULL DEFAULT '[]',
  files_modified TEXT NOT NULL DEFAULT '[]',
  created_at_epoch INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_obs_session ON observations(session_id, created_at_epoch);
CREATE INDEX IF NOT EXISTS idx_obs_project ON observations(project_id, created_at_epoch DESC);
`;

export const OBSERVATIONS_STORE_MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'add_branch',
    up: (db) => db.exec('ALTER TABLE observations ADD COLUMN branch TEXT'),
  },
  {
    version: 2,
    name: 'add_work_tokens',
    up: (db) => db.exec('ALTER TABLE observations ADD COLUMN work_tokens INTEGER'),
  },
  {
    version: 3,
    name: 'add_stored_tokens',
    up: (db) => db.exec('ALTER TABLE observations ADD COLUMN stored_tokens INTEGER'),
  },
  {
    version: 4,
    name: 'add_retrieval_tracking',
    up: (db) => {
      db.exec('ALTER TABLE observations ADD COLUMN retrieval_count INTEGER NOT NULL DEFAULT 0');
      db.exec('ALTER TABLE observations ADD COLUMN last_retrieved_at INTEGER');
    },
  },
  {
    // v5 — retrieval provenance: split the single retrieval_count into three
    // per-source counters (auto = /inject/context; search = /search/*; drill =
    // /get_full) plus a last_surfaced_at stamp. Pre-v5 bumps came exclusively
    // from /search/* and /get_full, so we backfill them into from_search (the
    // dominant pre-v5 path) to preserve the historical signal without losing
    // it. Going forward, retrieval_count and last_retrieved_at are vestigial
    // — readers consult the new columns; the worker no longer writes them.
    version: 5,
    name: 'add_retrieval_provenance',
    up: (db) => {
      db.exec('ALTER TABLE observations ADD COLUMN from_auto INTEGER NOT NULL DEFAULT 0');
      db.exec('ALTER TABLE observations ADD COLUMN from_search INTEGER NOT NULL DEFAULT 0');
      db.exec('ALTER TABLE observations ADD COLUMN from_drill INTEGER NOT NULL DEFAULT 0');
      db.exec('ALTER TABLE observations ADD COLUMN last_surfaced_at INTEGER');
      db.exec(`
        UPDATE observations
           SET from_search = retrieval_count,
               last_surfaced_at = last_retrieved_at
         WHERE retrieval_count > 0
      `);
    },
  },
  {
    // v6 — Local Dreaming scaffold: archived flag + theme back-references.
    // No semantic change for live behavior; columns are inert until the
    // `captain-memo dream` command writes them. `archived` is a soft-delete:
    // archived rows stay in place (queryable with ?include_archived=1) so the
    // operation is reversible by a single UPDATE.
    //
    // Partial index keeps the default search path (archived = FALSE) cheap
    // by indexing only the small archived subset.
    //
    // Spec: docs/specs/2026-05-27-local-dreaming-design.md (revised 2026-05-28).
    version: 6,
    name: 'add_dreaming_scaffold',
    up: (db) => {
      db.exec('ALTER TABLE observations ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
      db.exec('ALTER TABLE observations ADD COLUMN archived_into_theme_id INTEGER');
      db.exec('ALTER TABLE observations ADD COLUMN theme_member_ids TEXT');
      db.exec('CREATE INDEX IF NOT EXISTS idx_obs_archived ON observations(archived) WHERE archived = 1');
    },
  },
  {
    // v7 — record WHICH source drove the most recent surfacing, so the live
    // "last surfaced … via auto/search/drill" pulse can name the path. NULL for
    // history (pre-v7 last_surfaced_at bumps didn't capture the source).
    version: 7,
    name: 'add_last_surfaced_source',
    up: (db) => {
      db.exec('ALTER TABLE observations ADD COLUMN last_surfaced_source TEXT');
    },
  },
  {
    // v8 — Tide memory-lifecycle scaffold (A7). Adds the per-row stability and
    // lifecycle-state columns the Tide model needs. INERT until
    // CAPTAIN_MEMO_TIDE_ENABLED=1: every column has a benign default
    // (tide_state='active', is_anchored=0, stability_days=NULL ⇒ seed from the
    // channel S0 at read time), so a migrated DB behaves exactly as before until
    // Tide is switched on. Partial index mirrors the v6 archived trick — only the
    // non-active minority is indexed, so the default 'active' path stays index-free.
    //
    // Spec: docs/tide-quartermaster.md (Track A7).
    version: 8,
    name: 'add_tide_lifecycle',
    up: (db) => {
      db.exec('ALTER TABLE observations ADD COLUMN stability_days REAL');
      db.exec("ALTER TABLE observations ADD COLUMN tide_state TEXT NOT NULL DEFAULT 'active'");
      db.exec('ALTER TABLE observations ADD COLUMN tide_state_changed_at INTEGER');
      db.exec('ALTER TABLE observations ADD COLUMN is_anchored INTEGER NOT NULL DEFAULT 0');
      db.exec("CREATE INDEX IF NOT EXISTS idx_obs_tide_state ON observations(tide_state) WHERE tide_state != 'active'");
    },
  },
  {
    // v9 — append-only merge ledger. One row per folded member, written in the
    // SAME tx as mergeDuplicateGroup, capturing that member's contributed counts
    // so a second merge into a hot survivor can never clobber the first's record.
    // unmerge reads WHERE survivor_id=? AND undone=0. theme_member_ids kept for
    // display only. Spec: docs/tide-quartermaster.md (Risks — nested-merge clobber).
    version: 9,
    name: 'add_merge_events',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS merge_events (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          survivor_id   INTEGER NOT NULL,
          member_id     INTEGER NOT NULL,
          summed_auto   INTEGER NOT NULL DEFAULT 0,
          summed_search INTEGER NOT NULL DEFAULT 0,
          summed_drill  INTEGER NOT NULL DEFAULT 0,
          merged_at     INTEGER NOT NULL,
          job           TEXT NOT NULL DEFAULT 'dedup',
          undone        INTEGER NOT NULL DEFAULT 0,
          -- Survivor's last_surfaced_at BEFORE this merge advanced it, so undo can
          -- restore it (nullable: NULL means the survivor was never surfaced).
          survivor_prev_surfaced_at INTEGER
        )
      `);
      db.exec('CREATE INDEX IF NOT EXISTS idx_merge_events_survivor ON merge_events(survivor_id) WHERE undone = 0');
    },
  },
  {
    // v10 — Quartermaster auto-dedup audit trail. One row per scheduled job run,
    // capturing how much it scanned, how many groups it merged, and whether it
    // bailed early to yield to a live ingest. Pure audit/observability — nothing
    // in the live recall path reads it. Spec: docs/tide-quartermaster.md.
    version: 10,
    name: 'add_qm_runs',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS qm_runs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          job TEXT NOT NULL,
          started_at_epoch INTEGER NOT NULL,
          finished_at_epoch INTEGER,
          rows_scanned INTEGER NOT NULL DEFAULT 0,
          merges INTEGER NOT NULL DEFAULT 0,
          aborted_for_ingest INTEGER NOT NULL DEFAULT 0,
          skipped_no_vector INTEGER NOT NULL DEFAULT 0,
          errored INTEGER NOT NULL DEFAULT 0
        )
      `);
    },
  },
  {
    // v11 — promotion provenance/idempotency. `promoted_at` (epoch seconds) is
    // stamped the moment the opt-in promotion job folds an observation into a
    // curated memory file, so a later run can exclude it and never promote the
    // same row twice. NULL = never promoted; the candidate query filters on it.
    // Partial index mirrors the v6/v8 trick — only the promoted minority is
    // indexed, so the default (promoted_at IS NULL) majority stays index-free.
    // Spec: docs/superpowers/specs/2026-06-13-captain-remember-design.md §7.
    version: 11,
    name: 'add_promoted_at',
    up: (db) => {
      db.exec('ALTER TABLE observations ADD COLUMN promoted_at INTEGER');
      db.exec('CREATE INDEX IF NOT EXISTS idx_obs_promoted ON observations(promoted_at) WHERE promoted_at IS NOT NULL');
    },
  },
  {
    version: 12,
    name: 'add_superseded_by',
    up: (db) => {
      db.exec('ALTER TABLE observations ADD COLUMN superseded_by INTEGER');
      db.exec('CREATE INDEX IF NOT EXISTS idx_obs_superseded ON observations(superseded_by) WHERE superseded_by IS NOT NULL');
      db.exec(`
        CREATE TABLE IF NOT EXISTS supersede_events (
          id               INTEGER PRIMARY KEY AUTOINCREMENT,
          older_id         INTEGER NOT NULL,
          newer_id         INTEGER NOT NULL,
          entity_key       TEXT NOT NULL,
          older_version    TEXT NOT NULL,
          newer_version    TEXT NOT NULL,
          created_at_epoch  INTEGER NOT NULL,
          undone           INTEGER NOT NULL DEFAULT 0
        )
      `);
      db.exec('CREATE INDEX IF NOT EXISTS idx_supersede_events_older ON supersede_events(older_id) WHERE undone = 0');
    },
  },
  {
    // v13 — C1 vendor provenance: tag each observation with the AI agent that
    // authored it, mirroring how federation tags origin_peer at the captain
    // layer. Nullable with NO default: pre-v13 rows stay NULL (rendered
    // 'unknown' to consumers), and a hook that sends no agent signal also
    // stores NULL. Purely additive — the live recall path never filters on
    // it; it's carried into chunk/document metadata so search / get_full can
    // surface who wrote a memory.
    version: 13,
    name: 'add_origin_agent',
    up: (db) => db.exec('ALTER TABLE observations ADD COLUMN origin_agent TEXT'),
  },
  {
    // Index for countByOrigin()'s GROUP BY (the "AI sources" chart in /stats,
    // hit every ~2s under `top`). Turns the full-table SCAN + temp b-tree into
    // an index scan — cheap now, and it keeps /stats flat as the corpus grows.
    version: 14,
    name: 'add_origin_agent_index',
    up: (db) => db.exec('CREATE INDEX IF NOT EXISTS idx_obs_origin ON observations(origin_agent)'),
  },
  {
    // PARTIAL indexes for the two remaining full-scan counts in getTideStats()
    // (run every ~2s under `top`). Partial ⇒ they index ONLY strengthened /
    // anchored rows, so with Tide off they're empty and the counts are instant,
    // at near-zero write cost. (dormant/archived already have idx_obs_tide_state;
    // paired-token SUM + recall's computed ORDER BY read most rows and aren't
    // cheaply indexable, so they're left as scans.)
    version: 15,
    name: 'add_stability_index',
    up: (db) => db.exec('CREATE INDEX IF NOT EXISTS idx_obs_stability ON observations(stability_days) WHERE stability_days IS NOT NULL'),
  },
  {
    version: 16,
    name: 'add_anchored_index',
    up: (db) => db.exec('CREATE INDEX IF NOT EXISTS idx_obs_anchored ON observations(is_anchored) WHERE is_anchored = 1'),
  },
  {
    // The four remaining full-scan queries in getRecallStats() + sumPairedTokens() were
    // the bulk of /stats' ~1s synchronous cost (hit every ~2s under `top`, and it runs
    // ON the event loop, so that scan stalls every concurrent request). The v15 note that
    // these "aren't cheaply indexable" was wrong: surfaced rows are a small fraction
    // (~12% measured) and the paired-token SUM reads just two narrow columns, so PARTIAL
    // and COVERING indexes turn each into an index-only search. Measured: ~1040ms → ~100ms.
    //
    // v17 — covering PARTIAL index for surfaced_candidates (filter + ORDER BY on the same
    // computed score) AND the rewritten recall aggregate (COUNT + SUMs over surfaced rows
    // only — non-surfaced rows contribute 0). The three from_* columns are included so
    // both queries are index-only.
    version: 17,
    name: 'add_recall_score_index',
    up: (db) => db.exec('CREATE INDEX IF NOT EXISTS idx_obs_recall_score ON observations((from_auto + from_search + from_drill) DESC, last_surfaced_at DESC, from_auto, from_search, from_drill) WHERE archived = 0 AND (from_auto + from_search + from_drill) > 0'),
  },
  {
    // v18 — partial index for recalled_candidates (from_drill > 0 is a tiny subset).
    version: 18,
    name: 'add_drill_index',
    up: (db) => db.exec('CREATE INDEX IF NOT EXISTS idx_obs_drill ON observations(from_drill DESC, last_surfaced_at DESC) WHERE archived = 0 AND from_drill > 0'),
  },
  {
    // v19 — partial index for getRecentlySurfaced() (only surfaced rows carry last_surfaced_at).
    version: 19,
    name: 'add_last_surfaced_index',
    up: (db) => db.exec('CREATE INDEX IF NOT EXISTS idx_obs_last_surfaced ON observations(last_surfaced_at DESC, id DESC) WHERE last_surfaced_at IS NOT NULL AND archived = 0'),
  },
  {
    // v20 — covering index for sumPairedTokens(): summing two narrow columns off the index
    // instead of scanning the full-row table cuts it from ~185ms to ~12ms.
    version: 20,
    name: 'add_paired_tokens_index',
    up: (db) => db.exec('CREATE INDEX IF NOT EXISTS idx_obs_paired_tokens ON observations(work_tokens, stored_tokens) WHERE work_tokens IS NOT NULL'),
  },
  {
    // v21 — bring stability back under its own cap. nextStability multiplied without a ceiling,
    // so `stabilityCapDays` named a bound the code never enforced: on the reference corpus a
    // 45-day-old row reached 11,730 days (32 years) off 81 searches, and 500 recalls reach
    // 132,764. Both the JS and the SQL now clamp, but rows written BEFORE that keep their
    // inflated value until their next recall — and a row that stable may never be recalled
    // again in a way that would fix it. Clamping here makes the correction immediate.
    //
    // Hard-coded 365 rather than read from config on purpose: a migration must produce the same
    // database on every machine, and CAPTAIN_MEMO_TIDE_STAB_CAP_DAYS differs per install. An
    // operator running a larger cap simply sees their rows grow back to it.
    version: 21,
    name: 'clamp_runaway_stability',
    up: (db) => db.exec('UPDATE observations SET stability_days = 365 WHERE stability_days > 365'),
  },
  {
    // v22 — remember which clusters the judge refused.
    //
    // Without this the theme pass starved itself. findThemeClusters returns a stable order and the
    // pass takes the first themeMaxClusters of it, so the SAME head was re-judged every tick while
    // everything past it stayed unreachable. Measured over one night: 75 runs, 279 clusters
    // considered, 279 declined, 0 written — the same 5 clusters judged 56 times, and 279 model
    // calls spent re-reaching an answer that was known after the first.
    version: 22,
    name: 'add_theme_declines',
    up: (db) => db.exec(`CREATE TABLE IF NOT EXISTS theme_declines (
      cluster_key TEXT PRIMARY KEY,
      declined_at_epoch INTEGER NOT NULL
    )`),
  },
  {
    // v23 — promotion gets the memory v22 gave themes, plus a shadow ledger.
    //
    // THE SAME DEFECT, unfixed on this path. runPromotionSlice stamps `promoted_at` only on a
    // successful WRITE, so a judged-and-declined row stays NULL and promotionCandidates —
    // `ORDER BY created_at_epoch DESC LIMIT n` — hands back the identical head next tick. Measured
    // on this corpus: 12,103 candidates, 0 promoted, and at 5-per-run on a 6h timer the backlog is
    // never reached at all; only new arrivals are ever judged, repeatedly. v22's note records the
    // theme version of this exactly: "279 clusters considered, 279 declined, 0 written — the same 5
    // clusters judged 56 times".
    //
    // TWO tables, deliberately, because they answer to different owners:
    //  - promotion_declines: a LIVE run's "I considered this and said no". Binding.
    //  - promotion_shadow:   a DRY run's full distilled verdict, keeps AND declines. It must NOT
    //    bind live behaviour — the whole point of shadowing an unvalidated judge is that its
    //    verdicts are evidence, not decisions. Shadow excludes on its own table only.
    version: 23,
    name: 'add_promotion_declines_and_shadow',
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS promotion_declines (
        observation_id INTEGER PRIMARY KEY,
        declined_at_epoch INTEGER NOT NULL
      )`);
      // The distilled entry is stored in full: it is the artifact a human reviews to decide whether
      // this judge is trustworthy. Ids alone would answer "how many", never "is it any good".
      db.exec(`CREATE TABLE IF NOT EXISTS promotion_shadow (
        observation_id INTEGER PRIMARY KEY,
        at_epoch INTEGER NOT NULL,
        verdict TEXT NOT NULL,
        type TEXT,
        name TEXT,
        description TEXT,
        body TEXT
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_promotion_shadow_verdict ON promotion_shadow(verdict)');
    },
  },
  {
    // v24 — the idle passes' reads, which run ON the writer and stalled every request behind them.
    // Measured on the 209k-row reference corpus (316 MB), 2026-09-29:
    //   lastActivityEpoch        1 006 ms → 0.0 ms   (two index MAXes instead of a full scan)
    //   sameSessionCandidateRows 3 927 ms → ~26 ms SQL (index-only; ~180 ms with building the JS rows)
    //   themeCandidateRows         557 ms → ~26 ms SQL
    // The from_* columns were added last, after the large text columns, so reading them from the table
    // walks each row's overflow pages; idx_obs_surfaced_rank carries every column both reads return.
    version: 24,
    name: 'add_idle_pass_indexes',
    up: (db) => {
      db.exec('CREATE INDEX IF NOT EXISTS idx_obs_created ON observations(created_at_epoch)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_obs_surfaced_at ON observations(last_surfaced_at) WHERE last_surfaced_at IS NOT NULL');
      db.exec(`CREATE INDEX IF NOT EXISTS idx_obs_surfaced_session ON observations(session_id)
                 WHERE archived = 0 AND (from_auto + from_search + from_drill) > 0`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_obs_surfaced_rank ON observations(
                 COALESCE(last_surfaced_at, created_at_epoch) DESC, id DESC, session_id, type, title, project_id, branch,
                 created_at_epoch, from_auto, from_search, from_drill, archived, last_surfaced_at)
                 WHERE archived = 0 AND (from_auto + from_search + from_drill) > 0`);
    },
  },
  {
    // v25 — two more full scans of the fat table, measured on the 209k-row reference corpus (2026-09-29):
    //   tierSweepCandidates   ~1 060 ms x 2 passes, every 60 s tide sweep → 25 ms (covering, no sort)
    //   countMissingStoredTokens  ~1 000 ms at every boot, for 0 rows       → ~0 ms
    version: 25,
    name: 'add_tide_sweep_and_stored_null_indexes',
    up: (db) => {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_obs_tide_sweep ON observations(
                 tide_state, COALESCE(last_surfaced_at, created_at_epoch), id, created_at_epoch, last_surfaced_at, stability_days)
                 WHERE is_anchored = 0 AND from_drill = 0`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_obs_stored_null ON observations(id) WHERE stored_tokens IS NULL');
    },
  },
  {
    // v26 — an UNDONE fold is remembered. merge_events only says "this fold was undone"; nothing stopped the next
    // dedup / `consolidate --semantic --backlog` finding the same two rows and folding them again (a tester's three
    // wrong folds were the first real case). `dedup --undo` writes one row here per
    // (survivor, member) pair it reverses, and every folding path skips a pair found here, whichever of the two
    // rows would lead (see refoldBlockedPartners). New table only: no existing table or row is touched.
    //
    // Backfill: a fold undone BEFORE this release has undone=1 in the ledger and no marker. Marked here, in the
    // same transaction as the table. INSERT OR IGNORE on the pair keeps a second run a no-op.
    version: 26,
    name: 'add_refold_blocks',
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS refold_blocks (
        survivor_id INTEGER NOT NULL,
        member_id   INTEGER NOT NULL,
        marked_at   INTEGER NOT NULL,
        PRIMARY KEY (survivor_id, member_id)
      ) WITHOUT ROWID`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_refold_blocks_member ON refold_blocks(member_id)');
      db.query(
        `INSERT OR IGNORE INTO refold_blocks (survivor_id, member_id, marked_at)
         SELECT DISTINCT survivor_id, member_id, ? FROM merge_events WHERE undone = 1`,
      ).run(Math.floor(Date.now() / 1000));
    },
  },
];

export type NewObservation = Omit<
  Observation,
  'id' | 'stored_tokens'
  | 'retrieval_count' | 'last_retrieved_at'
  | 'from_auto' | 'from_search' | 'from_drill'
  | 'last_surfaced_at' | 'last_surfaced_source'
  | 'archived' | 'archived_into_theme_id' | 'theme_member_ids'
  | 'stability_days' | 'tide_state' | 'tide_state_changed_at' | 'is_anchored'
  | 'superseded_by' | 'origin_agent'
> & { origin_agent?: OriginAgent | null };

/** Per-source breakdown for one observation in the top lists. */
export interface RecallTopEntry {
  id: number;
  type: ObservationType;
  title: string;
  from_auto: number;
  from_search: number;
  from_drill: number;
  last_surfaced_at: number | null;
  /** How many near-duplicate observations were collapsed into this entry.
   *  1 = no collapse; >1 means the counts above are summed across `variants`
   *  near-identical rows. Display shows "(+N similar)". */
  variants: number;
}

/** One row of the live "recently surfaced" pulse — ordered by recency, not
 *  count. `source` names the path that drove the most recent surfacing. */
export interface RecentSurfacedEntry {
  id: number;
  type: ObservationType;
  title: string;
  last_surfaced_at: number;
  source: RetrievalSource | null;
}

/** Shape returned by getRecallStats — drives the RECALL section of /stats. */
export interface RecallStats {
  /** Distinct observations with at least one bump from any source. */
  surfaced_count: number;
  /** Distinct observations with at least one /get_full bump (drilled-in). */
  recalled_count: number;
  /** Grand totals across the corpus, per source — useful for sanity checks. */
  totals: { auto: number; search: number; drill: number };
  /** Top by (from_auto + from_search + from_drill), ties broken by last_surfaced_at.
   *  Near-duplicate titles are collapsed (see RecallTopEntry.variants). */
  top_surfaced: RecallTopEntry[];
  /** Top by from_drill, ties broken by last_surfaced_at — the strongest signal. */
  top_recalled: RecallTopEntry[];
  /** Most-recently-surfaced observations (recency order), for the live pulse. */
  recent_surfaced: RecentSurfacedEntry[];
}

/** Shape returned by getTideStats — drives the TIDE section of /stats. Meaningful
 *  even when Tide is disabled (then `strengthened` stays 0 and everything is active). */
export interface TideStats {
  /** Observations whose `stability_days` has been written — i.e. recalled at least
   *  once with Tide on (the writer's bumpRetrieval strengthening fired). */
  strengthened: number;
  /** Lifecycle-tier breakdown. The MVP never leaves `active`; dormant/archived
   *  populate once Phase 2 (Tide tiering) lands. */
  by_state: { active: number; dormant: number; archived: number };
  /** Rows folded into a survivor or a theme (`archived = 1`). Not live, so never counted in `by_state.active`;
   *  `dormant` / `archived` are Tide's own states and may include some of them. */
  folded: number;
  /** Observations pinned with `is_anchored = 1` — they never ebb. */
  anchored: number;
  /** Largest `stability_days` in the corpus (days), or null if none strengthened. */
  max_stability_days: number | null;
}

/** Which population the `top` table is showing. */
export type RecallView = 'surfaced' | 'recalled' | 'recent' | 'themes';
/** Column the `top` table is sorted by. */
export type RecallSort = 'total' | 'auto' | 'search' | 'drill' | 'recency';

export interface RecallQuery {
  view: RecallView;
  sort: RecallSort;
  type?: string;          // exact observation type filter
  q?: string;             // case-insensitive title substring
  limit: number;
  offset: number;
  collapse: boolean;      // fold near-duplicate titles (sum counts)
}

export interface RecallRow {
  id: number;
  type: ObservationType;
  title: string;
  from_auto: number;
  from_search: number;
  from_drill: number;
  total: number;
  last_surfaced_at: number | null;
  last_surfaced_source: RetrievalSource | null;
  variants: number;       // 1 unless collapsed
}

export interface RecallPage {
  rows: RecallRow[];
  total: number;          // full match count (pre-paging)
}

/** One entry in a duplicate group (survivor or member). */
export interface DuplicateEntry {
  id: number;
  type: ObservationType;
  title: string;
  total: number;
}

/** A set of near-identical observations the dedup command can fold together.
 *  `survivor` is the highest-count phrasing; `members` would be archived into it. */
export interface DuplicateGroup {
  survivor: DuplicateEntry;
  members: DuplicateEntry[];
}

/** One older→newest version pair emitted by supersedeCandidateWindow. */
export interface SupersedeCandidate {
  older: { id: number; version: string };
  newer: { id: number; version: string };
  entityKey: string;
}

/** Audit input for one Quartermaster job run (recordQmRun). Booleans are stored
 *  as 0/1; `finishedAt` is null while a run is in flight. `errored` defaults to
 *  false on the success path and is set true only when the slice itself threw. */
export interface QmRunInput {
  job: string;
  startedAt: number;
  finishedAt: number | null;
  rowsScanned: number;
  merges: number;
  skippedNoVector: number;
  abortedForIngest: boolean;
  errored: boolean;
}

/** One persisted Quartermaster run (latestQmRuns). Mirrors QmRunInput plus the
 *  row id; `abortedForIngest` and `errored` are rehydrated back to booleans. */
export interface QmRun extends QmRunInput {
  id: number;
}

/** A qm_runs row as SQLite returns it; `toQmRun` rehydrates it. Shared by every qm_runs reader. */
const QM_RUN_COLS = 'id, job, started_at_epoch, finished_at_epoch, rows_scanned, merges, aborted_for_ingest, skipped_no_vector, errored';
interface QmRunRow {
  id: number; job: string; started_at_epoch: number; finished_at_epoch: number | null;
  rows_scanned: number; merges: number; aborted_for_ingest: number;
  skipped_no_vector: number; errored: number;
}
function toQmRun(r: QmRunRow): QmRun {
  return {
    id: r.id,
    job: r.job,
    startedAt: r.started_at_epoch,
    finishedAt: typeof r.finished_at_epoch === 'number' ? r.finished_at_epoch : null,
    rowsScanned: r.rows_scanned,
    merges: r.merges,
    skippedNoVector: r.skipped_no_vector,
    abortedForIngest: r.aborted_for_ingest === 1,
    errored: r.errored === 1,
  };
}

/** What `selectMergeEvents` filters on. Every field present must match (AND). */
export interface MergeSelector {
  /** merge_events.member_id in this list. */
  memberIds?: number[];
  /** The merges one qm_runs row made (see selectMergeEvents for how a run maps to merges). */
  runId?: number;
  /** merged_at at or after this epoch (seconds). */
  since?: number;
  /** 'dedup' or 'semantic'. */
  job?: string;
}

/** One merge_events row as `selectMergeEvents` returns it; `undone` is the raw 0/1 cell and
 *  `member_title` is null when the member row no longer exists. */
export interface MergeEventRow {
  id: number; survivor_id: number; member_id: number; merged_at: number; job: string;
  undone: number; member_title: string | null;
}

/** One refold_blocks row as `listRefoldBlocks` returns it, with each side's title (null when the row is gone). */
export interface RefoldBlockRow {
  survivor_id: number; member_id: number; marked_at: number;
  survivor_title: string | null; member_title: string | null;
}

/** Narrow an unknown DB cell to a RetrievalSource. */
function isRetrievalSource(v: unknown): v is RetrievalSource {
  return v === 'auto' || v === 'search' || v === 'drill';
}

/** Upper bound on rows pulled into the in-memory near-dup collapse. */
const CANDIDATE_CAP = 200;

interface RawTopRow {
  id: number; type: string; title: string;
  from_auto: number; from_search: number; from_drill: number;
  last_surfaced_at: number | null;
}

const totalMetric = (e: RecallTopEntry): number => e.from_auto + e.from_search + e.from_drill;
const drillMetric = (e: RecallTopEntry): number => e.from_drill;

interface RawRecallRow extends RawTopRow {
  last_surfaced_source: unknown;
}

/** Map a raw DB row to a RecallRow (no collapse → variants 1). */
function rawToRecallRow(r: RawRecallRow): RecallRow {
  return {
    id: r.id,
    type: r.type as ObservationType,
    title: r.title,
    from_auto: r.from_auto,
    from_search: r.from_search,
    from_drill: r.from_drill,
    total: r.from_auto + r.from_search + r.from_drill,
    last_surfaced_at: r.last_surfaced_at,
    last_surfaced_source: isRetrievalSource(r.last_surfaced_source) ? r.last_surfaced_source : null,
    variants: 1,
  };
}

/** Fold a similarity group (representative leads) into one RecallRow with
 *  summed counts. last_surfaced_* come from the most-recently-surfaced member,
 *  so the row's recency reflects the group's freshest activity. */
function collapseToRecallRow(group: RawRecallRow[]): RecallRow {
  const rep = group[0]!;
  let auto = 0, search = 0, drill = 0;
  let freshest = rep;
  for (const r of group) {
    auto += r.from_auto; search += r.from_search; drill += r.from_drill;
    // Explicit null handling (matches collapseTop): a null timestamp is never
    // "fresher" than a real one, and never coerced to a sentinel like 0 or -1.
    if (r.last_surfaced_at !== null
      && (freshest.last_surfaced_at === null || r.last_surfaced_at > freshest.last_surfaced_at)) {
      freshest = r;
    }
  }
  return {
    id: rep.id,
    type: rep.type as ObservationType,
    title: rep.title,
    from_auto: auto,
    from_search: search,
    from_drill: drill,
    total: auto + search + drill,
    last_surfaced_at: freshest.last_surfaced_at,
    last_surfaced_source: isRetrievalSource(freshest.last_surfaced_source) ? freshest.last_surfaced_source : null,
    variants: group.length,
  };
}

/** Collapse near-identical titles among already-metric-sorted candidate rows,
 *  sum each group's counts into its representative (the highest-count phrasing,
 *  which leads the group), then re-rank by the metric and take the top N. */
function collapseTop(
  rows: RawTopRow[],
  metric: (e: RecallTopEntry) => number,
  topN: number,
): RecallTopEntry[] {
  const groups = groupBySimilarity(rows, r => r.title, DEFAULT_SIMILARITY_THRESHOLD);
  const collapsed: RecallTopEntry[] = groups.map(group => {
    const rep = group[0]!;
    let auto = 0, search = 0, drill = 0, maxTs: number | null = null;
    for (const r of group) {
      auto += r.from_auto; search += r.from_search; drill += r.from_drill;
      if (r.last_surfaced_at !== null && (maxTs === null || r.last_surfaced_at > maxTs)) {
        maxTs = r.last_surfaced_at;
      }
    }
    return {
      id: rep.id,
      type: rep.type as ObservationType,
      title: rep.title,
      from_auto: auto,
      from_search: search,
      from_drill: drill,
      last_surfaced_at: maxTs,
      variants: group.length,
    };
  });
  collapsed.sort((a, b) =>
    metric(b) - metric(a)
    || (b.last_surfaced_at ?? 0) - (a.last_surfaced_at ?? 0)
    || b.id - a.id);   // id tiebreaker → deterministic order on full ties
  return collapsed.slice(0, topN);
}

export class ObservationsStore {
  private db: Database;
  private tideConfig: TideConfig | null;
  /** Folded rows Tide still calls active, with the counts it was derived at (see getTideStats). */
  private foldedActive: { key: string; n: number } | null = null;

  constructor(path: string, opts?: { readonly?: boolean; tideConfig?: TideConfig }) {
    this.db = new Database(path, opts?.readonly ? { readonly: true } : undefined);
    this.tideConfig = opts?.tideConfig ?? null;
    // SQLite's default busy_timeout is 0: a locked DB throws SQLITE_BUSY instantly rather
    // than waiting. With WAL and several processes (worker, CLI, doctor, hooks) on one file
    // that turns routine contention into hard errors — and it made the half-applied-migration
    // case likelier, since a migration aborting mid-way is exactly what SQLITE_BUSY causes.
    // Readers need it too: a checkpoint can lock them out just as easily.
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (!opts?.readonly) {
      this.db.exec('PRAGMA journal_mode = WAL;');
      // WAL + NORMAL: commits stop waiting on an fsync (the WAL is synced at checkpoint). No corruption risk;
      // an OS crash or power cut can lose the last commits, an app crash cannot. Insert 5.5 → 0.7 ms (2026-09-29).
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.db.exec(SCHEMA);
      applyMigrations(this.db, OBSERVATIONS_STORE_MIGRATIONS);
    }
  }

  insert(obs: NewObservation): number {
    const result = this.db
      .query(
        `INSERT INTO observations
          (session_id, project_id, prompt_number, type, title, narrative,
           facts, concepts, files_read, files_modified, created_at_epoch, branch, work_tokens, origin_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        obs.session_id, obs.project_id, obs.prompt_number, obs.type, obs.title,
        obs.narrative,
        JSON.stringify(obs.facts),
        JSON.stringify(obs.concepts),
        JSON.stringify(obs.files_read),
        JSON.stringify(obs.files_modified),
        obs.created_at_epoch,
        obs.branch ?? null,
        obs.work_tokens ?? null,
        obs.origin_agent ?? null,
      );
    return Number(result.lastInsertRowid);
  }

  private hydrate(row: Record<string, unknown>): Observation {
    return {
      id: Number(row.id),
      session_id: String(row.session_id),
      project_id: String(row.project_id),
      prompt_number: Number(row.prompt_number),
      type: row.type as ObservationType,
      title: String(row.title),
      narrative: String(row.narrative),
      facts: JSON.parse(String(row.facts)),
      concepts: JSON.parse(String(row.concepts)),
      files_read: JSON.parse(String(row.files_read)),
      files_modified: JSON.parse(String(row.files_modified)),
      created_at_epoch: Number(row.created_at_epoch),
      branch: typeof row.branch === 'string' ? row.branch : null,
      // Pre-v13 rows (no column) and rows captured with no agent signal read back
      // NULL; an unrecognized stored value also narrows to null (never throws).
      origin_agent: asOriginAgent(row.origin_agent),
      work_tokens: typeof row.work_tokens === 'number' ? row.work_tokens : null,
      stored_tokens: typeof row.stored_tokens === 'number' ? row.stored_tokens : null,
      retrieval_count: typeof row.retrieval_count === 'number' ? row.retrieval_count : 0,
      last_retrieved_at: typeof row.last_retrieved_at === 'number' ? row.last_retrieved_at : null,
      from_auto: typeof row.from_auto === 'number' ? row.from_auto : 0,
      from_search: typeof row.from_search === 'number' ? row.from_search : 0,
      from_drill: typeof row.from_drill === 'number' ? row.from_drill : 0,
      last_surfaced_at: typeof row.last_surfaced_at === 'number' ? row.last_surfaced_at : null,
      last_surfaced_source: isRetrievalSource(row.last_surfaced_source)
        ? row.last_surfaced_source : null,
      archived: row.archived === 1 || row.archived === true,
      archived_into_theme_id:
        typeof row.archived_into_theme_id === 'number' ? row.archived_into_theme_id : null,
      theme_member_ids: typeof row.theme_member_ids === 'string'
        ? (JSON.parse(row.theme_member_ids) as number[])
        : null,
      stability_days: typeof row.stability_days === 'number' ? row.stability_days : null,
      tide_state: row.tide_state === 'dormant' || row.tide_state === 'archived'
        ? row.tide_state : 'active',
      tide_state_changed_at:
        typeof row.tide_state_changed_at === 'number' ? row.tide_state_changed_at : null,
      is_anchored: row.is_anchored === 1 || row.is_anchored === true,
      superseded_by: typeof row.superseded_by === 'number' ? row.superseded_by : null,
    };
  }

  findById(id: number): Observation | null {
    const row = this.db.query('SELECT * FROM observations WHERE id = ?').get(id) as
      | Record<string, unknown> | undefined;
    return row ? this.hydrate(row) : null;
  }

  listForSession(sessionId: string): Observation[] {
    const rows = this.db
      .query('SELECT * FROM observations WHERE session_id = ? ORDER BY created_at_epoch ASC, id ASC')
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map(r => this.hydrate(r));
  }

  /** The most recent observation for a session (its current "voyage" summary), or null. Used to enrich a work
   *  claim's meaning text so the board reads "Wire SP1 gateway into portal-api", not "editing 3 files". */
  latestForSession(sessionId: string): Observation | null {
    const row = this.db
      .query('SELECT * FROM observations WHERE session_id = ? ORDER BY created_at_epoch DESC, id DESC LIMIT 1')
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? this.hydrate(row) : null;
  }

  listRecent(limit: number): Observation[] {
    const rows = this.db
      .query('SELECT * FROM observations ORDER BY created_at_epoch DESC, id DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map(r => this.hydrate(r));
  }

  *iterateAll(): Generator<Observation> {
    const rows = this.db
      .query('SELECT * FROM observations ORDER BY id ASC')
      .iterate() as IterableIterator<Record<string, unknown>>;
    for (const row of rows) yield this.hydrate(row);
  }

  countAll(): number {
    return (this.db.query('SELECT COUNT(*) AS n FROM observations').get() as { n: number }).n;
  }

  /** Observation counts grouped by originating AI agent (origin_agent), for the
   *  "AI sources" chart in /stats and `top`. null → 'unknown'. */
  countByOrigin(): Record<string, number> {
    // Grouped on the bare column so idx_obs_origin streams in order; grouping on COALESCE(...) sorted all 209k
    // entries in a temp b-tree (340 → ~90 ms, 2026-09-29). null → 'unknown' here instead.
    const rows = this.db
      .query('SELECT origin_agent AS o, COUNT(*) AS n FROM observations GROUP BY origin_agent')
      .all() as Array<{ o: string | null; n: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) { const k = r.o ?? 'unknown'; out[k] = (out[k] ?? 0) + r.n; }
    return out;
  }

  /**
   * Aggregate Tide lifecycle counters for /stats, each on a partial index. The WHERE must restate the index
   * predicate literally: `tide_state = 'dormant'` does not imply idx_obs_tide_state's `tide_state != 'active'` to
   * SQLite's planner, and a bare MAX(stability_days) does not use idx_obs_stability, so both were full scans of
   * the fat table, ~1.1 s each (2026-09-29; now ~30 ms). `active` is derived by subtraction.
   */
  getTideStats(total: number = this.countAll()): TideStats {
    const n = (sql: string): number =>
      (this.db.query(sql).get() as { n: number }).n;
    const byState = new Map((this.db
      .query("SELECT tide_state AS s, COUNT(*) AS n FROM observations WHERE tide_state != 'active' GROUP BY tide_state")
      .all() as Array<{ s: string; n: number }>).map(r => [r.s, r.n]));
    const dormant = byState.get('dormant') ?? 0;
    const archived = byState.get('archived') ?? 0;
    // A folded row (archived = 1) is not live whatever Tide says of it. Counting it as `active` is what let an outside
    // user read "active 40722 · archived 0" as "nothing was ever folded" over 4,101 folds (2026-10-13). The folded count
    // is idx_obs_archived alone: 0.7 ms on 252k rows. How many of them Tide still calls active needs each row's
    // tide_state, a fetch from the fat table: 117 ms warm for 9,169 folded rows, growing with the folded count. So it is
    // derived again only when a count that could move it has changed (folds and tier moves are rare next to the 5 s
    // /stats poll), never per poll.
    const folded = n('SELECT COUNT(*) AS n FROM observations WHERE archived = 1');
    const foldedKey = `${folded}:${dormant}:${archived}`;
    if (this.foldedActive?.key !== foldedKey) {
      this.foldedActive = {
        key: foldedKey,
        n: folded === 0 ? 0 : n("SELECT COUNT(*) AS n FROM observations WHERE archived = 1 AND tide_state = 'active'"),
      };
    }
    const strengthened = n('SELECT COUNT(*) AS n FROM observations WHERE stability_days IS NOT NULL');
    const anchored = n('SELECT COUNT(*) AS n FROM observations WHERE is_anchored = 1');
    const maxRow = this.db
      .query('SELECT MAX(stability_days) AS m FROM observations WHERE stability_days IS NOT NULL')
      .get() as { m: number | null };
    return {
      strengthened,
      by_state: { active: total - dormant - archived - this.foldedActive.n, dormant, archived },
      folded,
      anchored,
      max_stability_days: typeof maxRow.m === 'number' ? maxRow.m : null,
    };
  }

  setStoredTokens(id: number, tokens: number): void {
    this.db
      .query('UPDATE observations SET stored_tokens = ? WHERE id = ?')
      .run(tokens, id);
  }

  /**
   * Aggregate retrieval stats for the stats CLI's RECALL section. Archived
   * observations (folded into a survivor by dedup) are excluded everywhere.
   *
   * Returns:
   *  - surfaced_count: distinct (non-archived) observations bumped by ANY source
   *  - recalled_count: distinct (non-archived) observations bumped by /get_full
   *  - totals: grand totals per source (auto/search/drill)
   *  - top_surfaced: top-N by total bumps, with near-duplicate titles COLLAPSED
   *    (counts summed, RecallTopEntry.variants set)
   *  - top_recalled: top-N by drill bumps, same collapse
   *  - recent_surfaced: most-recently-surfaced rows for the live pulse
   *
   * Safe to call on every /stats hit: a few indexed queries plus an in-memory
   * collapse bounded by CANDIDATE_CAP.
   */
  getRecallStats(topN: number): RecallStats {
    // Aggregate over SURFACED rows only (non-surfaced rows contribute 0 to every SUM and
    // are neither surfaced nor recalled), so this rides idx_obs_recall_score as a covering
    // index-only search instead of scanning the whole table. `surfaced` is therefore just
    // the row count of the filtered set.
    const counts = this.db
      .query(
        `SELECT
           COUNT(*)                                        AS surfaced,
           SUM(CASE WHEN from_drill > 0 THEN 1 ELSE 0 END) AS recalled,
           COALESCE(SUM(from_auto),   0) AS total_auto,
           COALESCE(SUM(from_search), 0) AS total_search,
           COALESCE(SUM(from_drill),  0) AS total_drill
         FROM observations
         WHERE archived = 0 AND (from_auto + from_search + from_drill) > 0`,
      )
      .get() as {
        surfaced: number | null;
        recalled: number | null;
        total_auto: number;
        total_search: number;
        total_drill: number;
      };

    // Over-fetch candidates, then collapse near-identical titles in memory.
    // The cap bounds the collapse cost; low-count dupes beyond it can't reach
    // the top list anyway.
    const surfacedCandidates = this.db
      .query(
        `SELECT id, type, title, from_auto, from_search, from_drill, last_surfaced_at
           FROM observations
          WHERE archived = 0 AND (from_auto + from_search + from_drill) > 0
          ORDER BY (from_auto + from_search + from_drill) DESC, last_surfaced_at DESC
          LIMIT ?`,
      )
      .all(CANDIDATE_CAP) as RawTopRow[];

    const recalledCandidates = this.db
      .query(
        `SELECT id, type, title, from_auto, from_search, from_drill, last_surfaced_at
           FROM observations
          WHERE archived = 0 AND from_drill > 0
          ORDER BY from_drill DESC, last_surfaced_at DESC
          LIMIT ?`,
      )
      .all(CANDIDATE_CAP) as RawTopRow[];

    return {
      surfaced_count: counts.surfaced ?? 0,
      recalled_count: counts.recalled ?? 0,
      totals: {
        auto:   counts.total_auto,
        search: counts.total_search,
        drill:  counts.total_drill,
      },
      top_surfaced: collapseTop(surfacedCandidates, totalMetric, topN),
      top_recalled: collapseTop(recalledCandidates, drillMetric, topN),
      recent_surfaced: this.getRecentlySurfaced(topN),
    };
  }

  /**
   * Most-recently-surfaced observations (recency order, newest first), for the
   * live pulse. Never-surfaced and archived rows are excluded.
   */
  getRecentlySurfaced(limit: number): RecentSurfacedEntry[] {
    const rows = this.db
      .query(
        `SELECT id, type, title, last_surfaced_at, last_surfaced_source
           FROM observations
          WHERE last_surfaced_at IS NOT NULL AND archived = 0
          ORDER BY last_surfaced_at DESC, id DESC
          LIMIT ?`,
      )
      .all(limit) as Array<{
        id: number; type: string; title: string;
        last_surfaced_at: number; last_surfaced_source: unknown;
      }>;
    return rows.map(r => ({
      id: r.id,
      type: r.type as ObservationType,
      title: r.title,
      last_surfaced_at: r.last_surfaced_at,
      source: isRetrievalSource(r.last_surfaced_source) ? r.last_surfaced_source : null,
    }));
  }

  /**
   * Server-side sort / filter / page / collapse for the `top` table. One
   * population (surfaced | recalled | recent), one sort column, optional type
   * and title-substring filters, optional near-dup collapse. Archived rows are
   * always excluded. `total` is the full match count for paging UIs.
   */
  queryRecall(qy: RecallQuery): RecallPage {
    const popPred: Record<RecallView, string> = {
      surfaced: '(from_auto + from_search + from_drill) > 0',
      recalled: 'from_drill > 0',
      recent:   'last_surfaced_at IS NOT NULL',
      // Themes are the rows the Captain WROTE. No surfacing predicate: a theme written an hour
      // ago has not been retrieved yet and must still be visible — that is exactly when you want
      // to read it and decide whether to keep it.
      themes:   "session_id = 'theme'",
    };
    const orderExpr: Record<RecallSort, string> = {
      total:   '(from_auto + from_search + from_drill)',
      auto:    'from_auto',
      search:  'from_search',
      drill:   'from_drill',
      recency: 'COALESCE(last_surfaced_at, 0)',
    };

    const where: string[] = ['archived = 0', popPred[qy.view]];
    const params: Array<string | number> = [];
    if (qy.type) { where.push('type = ?'); params.push(qy.type); }
    if (qy.q)    { where.push('LOWER(title) LIKE ?'); params.push(`%${qy.q.toLowerCase()}%`); }
    const whereSql = where.join(' AND ');
    const orderSql = `${orderExpr[qy.sort]} DESC, COALESCE(last_surfaced_at, 0) DESC, id DESC`;
    const cols = 'id, type, title, from_auto, from_search, from_drill, last_surfaced_at, last_surfaced_source';

    // True match count (pre-collapse) — the RecallPage `total` contract. Used
    // by both paths so paging UIs see the real number of matching rows.
    const total = (this.db
      .query(`SELECT COUNT(*) AS n FROM observations WHERE ${whereSql}`)
      .get(...params) as { n: number }).n;

    if (!qy.collapse) {
      const rows = this.db
        .query(`SELECT ${cols} FROM observations WHERE ${whereSql} ORDER BY ${orderSql} LIMIT ? OFFSET ?`)
        .all(...params, qy.limit, qy.offset) as RawRecallRow[];
      return { rows: rows.map(rawToRecallRow), total };
    }

    // Collapse path: pull a candidate set large enough to cover the requested
    // window (never fewer than CANDIDATE_CAP), fold near-dupes, re-rank by the
    // requested metric with an id tiebreaker, then page in memory. `total`
    // stays the pre-collapse match count; callers report group count via rows.
    const fetchLimit = Math.max(CANDIDATE_CAP, qy.offset + qy.limit);
    const candidates = this.db
      .query(`SELECT ${cols} FROM observations WHERE ${whereSql} ORDER BY ${orderSql} LIMIT ?`)
      .all(...params, fetchLimit) as RawRecallRow[];
    const groups = groupBySimilarity(candidates, r => r.title, DEFAULT_SIMILARITY_THRESHOLD);
    const collapsed = groups.map(collapseToRecallRow);
    const metricOf = (r: RecallRow): number =>
      qy.sort === 'recency' ? (r.last_surfaced_at ?? 0)
      : qy.sort === 'total' ? r.total
      : qy.sort === 'auto'  ? r.from_auto
      : qy.sort === 'search' ? r.from_search
      : r.from_drill;
    collapsed.sort((a, b) => metricOf(b) - metricOf(a)
      || (b.last_surfaced_at ?? 0) - (a.last_surfaced_at ?? 0)
      || b.id - a.id);
    return {
      rows: collapsed.slice(qy.offset, qy.offset + qy.limit),
      total,
    };
  }

  /** Which of `ids` search must not show: archived, or GONE (a forget deleted the row while its index document is still
   *  being removed behind it, see index.ts runForgetCleanup). Every surfacing path drops these (index.ts dropArchived). */
  hiddenAmong(ids: number[]): Set<number> {
    if (ids.length === 0) return new Set();
    const live = this.db.query(`SELECT id FROM observations WHERE archived = 0 AND id IN (${ids.map(() => '?').join(',')})`)
      .all(...ids) as Array<{ id: number }>;
    const keep = new Set(live.map((r) => r.id));
    return new Set(ids.filter((id) => !keep.has(id)));
  }

  /**
   * Of the given ids, return the subset that is archived. One indexed query;
   * used by the worker's search post-filter to drop archived hits in a batch
   * (avoids a per-hit findById round-trip). Empty input → empty set.
   */
  archivedAmong(ids: number[]): Set<number> {
    if (ids.length === 0) return new Set();
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .query(`SELECT id FROM observations WHERE archived = 1 AND id IN (${placeholders})`)
      .all(...ids) as Array<{ id: number }>;
    return new Set(rows.map(r => r.id));
  }

  /**
   * Link an older observation as superseded by a newer one (P3). Mirrors the
   * merge_events ledger: flips superseded_by and appends a reversible event, in one
   * transaction. Idempotent — if the older row is already superseded (or gone), it is
   * a no-op, so re-running the sweep never double-links or double-records.
   */
  linkSupersede(
    olderId: number,
    newerId: number,
    meta: { entityKey: string; olderVersion: string; newerVersion: string; atEpoch: number },
  ): void {
    const tx = this.db.transaction(() => {
      const row = this.db
        .query('SELECT superseded_by FROM observations WHERE id = ?')
        .get(olderId) as { superseded_by: number | null } | undefined;
      if (!row) return;                          // older row gone
      if (row.superseded_by !== null) return;    // already superseded ⇒ idempotent no-op
      this.db.query('UPDATE observations SET superseded_by = ? WHERE id = ?').run(newerId, olderId);
      this.db
        .query(
          `INSERT INTO supersede_events
             (older_id, newer_id, entity_key, older_version, newer_version, created_at_epoch, undone)
           VALUES (?, ?, ?, ?, ?, ?, 0)`,
        )
        .run(olderId, newerId, meta.entityKey, meta.olderVersion, meta.newerVersion, meta.atEpoch);
    });
    tx();
  }

  /** Reverse a supersession: clear superseded_by and mark its open ledger rows undone. */
  unlinkSupersede(olderId: number): void {
    const tx = this.db.transaction(() => {
      this.db.query('UPDATE observations SET superseded_by = NULL WHERE id = ?').run(olderId);
      this.db.query('UPDATE supersede_events SET undone = 1 WHERE older_id = ? AND undone = 0').run(olderId);
    });
    tx();
  }

  /** Count of currently-superseded observations (open links). */
  supersedeLinkCount(): number {
    const row = this.db
      .query('SELECT COUNT(*) AS n FROM observations WHERE superseded_by IS NOT NULL')
      .get() as { n: number };
    return row.n;
  }

  /** Open supersede links, newest first — for /stats and the undo CLI's `list`. */
  listSupersedeEvents(limit = 100): Array<{
    older_id: number; newer_id: number; entity_key: string;
    older_version: string; newer_version: string; created_at_epoch: number;
  }> {
    return this.db
      .query(
        `SELECT older_id, newer_id, entity_key, older_version, newer_version, created_at_epoch
           FROM supersede_events
          WHERE undone = 0
          ORDER BY created_at_epoch DESC
          LIMIT ?`,
      )
      .all(limit) as Array<{
        older_id: number; newer_id: number; entity_key: string;
        older_version: string; newer_version: string; created_at_epoch: number;
      }>;
  }

  /** Which of `ids` are currently superseded (superseded_by IS NOT NULL). Mirrors archivedAmong. */
  supersededAmong(ids: number[]): Set<number> {
    if (ids.length === 0) return new Set();
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .query(`SELECT id FROM observations WHERE superseded_by IS NOT NULL AND id IN (${placeholders})`)
      .all(...ids) as Array<{ id: number }>;
    return new Set(rows.map(r => r.id));
  }

  /**
   * Of the given ids, return a map id → the buoyancy inputs the Tide re-rank needs
   * (created_at_epoch, last_surfaced_at, stability_days, from_drill, is_anchored).
   * One indexed `WHERE id IN (…)` — the batched accessor the search hot path uses
   * so it never does a per-hit findById round-trip inside the recall budget.
   */
  tideRowsAmong(ids: number[]): Map<number, TideRow> {
    if (ids.length === 0) return new Map();
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .query(
        `SELECT id, created_at_epoch, last_surfaced_at, stability_days, from_drill, is_anchored
           FROM observations WHERE id IN (${placeholders})`,
      )
      .all(...ids) as Array<{
        id: number;
        created_at_epoch: number;
        last_surfaced_at: number | null;
        stability_days: number | null;
        from_drill: number;
        is_anchored: number;
      }>;
    return new Map(rows.map(r => [r.id, {
      created_at_epoch: r.created_at_epoch,
      last_surfaced_at: r.last_surfaced_at,
      stability_days: r.stability_days,
      from_drill: r.from_drill,
      is_anchored: r.is_anchored === 1,
    }]));
  }

  /**
   * Of the given ids, return the subset that is *sunk* (tide_state ∈ {dormant,
   * archived}) — the set excluded from the auto-inject default candidate set.
   * Rides the partial index `idx_obs_tide_state` (WHERE tide_state != 'active').
   * Distinct from `archivedAmong` (the v6 dedup `archived` flag, routed through
   * dropArchived); sunk rows stay in /search, down-ranked, one recall from surfacing.
   */
  sunkAmong(ids: number[]): Set<number> {
    if (ids.length === 0) return new Set();
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .query(`SELECT id FROM observations WHERE tide_state != 'active' AND id IN (${placeholders})`)
      .all(...ids) as Array<{ id: number }>;
    return new Set(rows.map(r => r.id));
  }

  /** Set a row's lifecycle tier (writer-only). Stamps tide_state_changed_at for the audit trail. */
  setTideState(id: number, state: TideState, atEpoch: number): void {
    this.db
      .query('UPDATE observations SET tide_state = ?, tide_state_changed_at = ? WHERE id = ?')
      .run(state, atEpoch, id);
  }

  /**
   * Restore a sunk row to active (the per-row reversal the CLI exposes). Three-way so
   * the caller can tell a real restore from a harmless no-op from a typo'd id — the
   * last distinction matters because restore is the user's manual recovery lever and a
   * "not found" must never read as "already fine".
   */
  restoreObservation(id: number, atEpoch: number): 'restored' | 'already_active' | 'not_found' {
    const row = this.db.query('SELECT tide_state FROM observations WHERE id = ?').get(id) as
      { tide_state: string } | undefined;
    if (!row) return 'not_found';
    if (row.tide_state === 'active') return 'already_active';
    this.db
      .query("UPDATE observations SET tide_state = 'active', tide_state_changed_at = ? WHERE id = ?")
      .run(atEpoch, id);
    return 'restored';
  }

  /**
   * Bounded, oldest-first candidates for one sweep pass, filtered to a single source
   * tier. The sweep runs two passes — `'active'` rows for the ebb pass, `'dormant'`
   * rows for the archive pass — because a *combined* scan would wedge: once the oldest
   * rows ebb to dormant they'd permanently occupy the oldest-first LIMIT window
   * (dormant rows that can't archive yet are re-returned forever), starving newer
   * active rows of progress. Filtering by the exact source tier means an ebbed row
   * leaves the active scan, so it always advances. Cheap permanent gates (never
   * drilled, not anchored) and the minimum age are pre-filtered in SQL; the precise
   * buoyancy/age gates are applied in JS by tierDecision.
   */
  tierSweepCandidates(
    state: 'active' | 'dormant', limit: number, olderThanEpoch: number,
    gate?: import('./tide-sweep.ts').TideSweepGate,
  ): Array<TideRow & { id: number; tide_state: TideState }> {
    // gate: computeBuoyancy < threshold, rearranged so SQL can test it on indexed columns:
    // 1/(1 + w20*age/S) < T  <=>  w20*age > (1/T - 1)*S, for S > 0 (S <= 0 reads as buoyancy 1: never flips).
    // `>=` rather than `>`: a boundary row is left to tierDecision, never dropped by float rounding here.
    const gateSql = gate
      ? `AND COALESCE(stability_days, ?4) > 0
         AND ?5 * (?6 - COALESCE(last_surfaced_at, created_at_epoch)) >= ?7 * COALESCE(stability_days, ?4) * 86400`
      : '';
    const params: Array<string | number> = [state, olderThanEpoch, limit];
    if (gate) params.push(gate.s0, gate.w20, gate.nowEpoch, 1 / gate.threshold - 1);
    const rows = this.db
      .query(
        `SELECT id, created_at_epoch, last_surfaced_at, stability_days, from_drill, is_anchored
           FROM observations
          WHERE tide_state = ?1 AND is_anchored = 0 AND from_drill = 0
            AND COALESCE(last_surfaced_at, created_at_epoch) < ?2
            ${gateSql}
          ORDER BY COALESCE(last_surfaced_at, created_at_epoch) ASC
          LIMIT ?3`,
      )
      .all(...params) as Array<{
        id: number;
        created_at_epoch: number;
        last_surfaced_at: number | null;
        stability_days: number | null;
        from_drill: number;
        is_anchored: number;
      }>;
    return rows.map(r => ({
      id: r.id,
      tide_state: state,
      created_at_epoch: r.created_at_epoch,
      last_surfaced_at: r.last_surfaced_at,
      stability_days: r.stability_days,
      from_drill: r.from_drill,
      is_anchored: r.is_anchored === 1,
    }));
  }

  /** List rows in a given lifecycle tier, most-recently-changed first — drives the
   *  `memory --show-archived/--ebbed` CLI. */
  listByTideState(
    state: TideState, limit: number,
  ): Array<{ id: number; type: string; title: string; tide_state: TideState; tide_state_changed_at: number | null; last_surfaced_at: number | null }> {
    return this.db
      .query(
        `SELECT id, type, title, tide_state, tide_state_changed_at, last_surfaced_at
           FROM observations WHERE tide_state = ?
          ORDER BY tide_state_changed_at DESC NULLS LAST, id DESC LIMIT ?`,
      )
      .all(state, limit) as Array<{
        id: number; type: string; title: string; tide_state: TideState;
        tide_state_changed_at: number | null; last_surfaced_at: number | null;
      }>;
  }

  /**
   * Bounded candidate set for the opt-in promotion job. Returns the most-recent
   * `limit` observations restricted to DURABLE types (decision/feature/discovery
   * — spec §7) that carry a recall signal (from_auto + from_search + from_drill ≥
   * minRecall) and have NOT already been promoted (promoted_at IS NULL). Archived
   * rows are excluded — a folded duplicate is represented by its survivor. The
   * promotion slice judges these further; this only narrows the corpus cheaply.
   */
  promotionCandidates(opts: { limit: number; minRecall: number }): Observation[] {
    const rows = this.db
      .query(
        `SELECT o.* FROM observations o
          WHERE o.promoted_at IS NULL
            AND o.archived = 0
            AND o.type IN ('decision', 'feature', 'discovery')
            AND (o.from_auto + o.from_search + o.from_drill) >= ?
            AND NOT EXISTS (SELECT 1 FROM promotion_declines d WHERE d.observation_id = o.id)
          ORDER BY (o.from_auto + o.from_search + o.from_drill) DESC, o.created_at_epoch DESC, o.id DESC
          LIMIT ?`,
      )
      .all(opts.minRecall, opts.limit) as Array<Record<string, unknown>>;
    return rows.map(r => this.hydrate(r));
  }

  /** Candidates for a SHADOW pass: same durability/recall filter, but excluding rows this shadow
   *  has already judged (its own ledger — never `promoted_at`/`promotion_declines`, which belong to
   *  live runs). Ordered by RECALL DESC so the highest-signal rows are judged first and the report a
   *  human reads is front-loaded with the best candidates rather than the newest.
   *
   *  The exclusion is the whole point: without it a shadow pass re-judges its own head forever, which
   *  is the v22/v23 defect this feature exists to avoid repeating. */
  shadowCandidates(opts: { limit: number; minRecall: number }): Observation[] {
    const rows = this.db
      .query(
        `SELECT o.* FROM observations o
          WHERE o.promoted_at IS NULL
            AND o.archived = 0
            AND o.type IN ('decision', 'feature', 'discovery')
            AND (o.from_auto + o.from_search + o.from_drill) >= ?
            AND NOT EXISTS (SELECT 1 FROM promotion_shadow s WHERE s.observation_id = o.id)
          ORDER BY (o.from_auto + o.from_search + o.from_drill) DESC, o.created_at_epoch DESC, o.id DESC
          LIMIT ?`,
      )
      .all(opts.minRecall, opts.limit) as Array<Record<string, unknown>>;
    return rows.map(r => this.hydrate(r));
  }

  /** The rows this shadow has ALREADY judged, oldest-recorded first — for re-judging the identical
   *  set after changing the prompt. Without this, "re-run the shadow" silently judges the NEXT batch
   *  (shadowCandidates excludes anything in the ledger), and you end up comparing prompt A on one
   *  sample against prompt B on a different one — which measures nothing. Snapshot the ledger before
   *  re-judging: the upsert overwrites the baseline. */
  shadowJudgedCandidates(limit: number): Observation[] {
    const rows = this.db
      .query(
        `SELECT o.* FROM observations o
          JOIN promotion_shadow s ON s.observation_id = o.id
          ORDER BY s.at_epoch ASC, o.id ASC
          LIMIT ?`,
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map(r => this.hydrate(r));
  }

  /** Record one shadow verdict — keeps AND declines both, so the ledger doubles as the
   *  "already judged" marker and the reviewable artifact. */
  recordShadowVerdict(v: {
    observationId: number; atEpoch: number; verdict: 'keep' | 'decline';
    type?: string; name?: string; description?: string; body?: string;
  }): void {
    this.db
      .query(
        `INSERT INTO promotion_shadow (observation_id, at_epoch, verdict, type, name, description, body)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(observation_id) DO UPDATE SET
           at_epoch = excluded.at_epoch, verdict = excluded.verdict, type = excluded.type,
           name = excluded.name, description = excluded.description, body = excluded.body`,
      )
      .run(v.observationId, v.atEpoch, v.verdict, v.type ?? null, v.name ?? null,
           v.description ?? null, v.body ?? null);
  }

  /** Totals for the shadow report: how many judged, kept, declined. */
  shadowTotals(): { judged: number; kept: number; declined: number } {
    const r = this.db.query(
      `SELECT COUNT(*) AS judged,
              SUM(CASE WHEN verdict = 'keep' THEN 1 ELSE 0 END) AS kept,
              SUM(CASE WHEN verdict = 'decline' THEN 1 ELSE 0 END) AS declined
       FROM promotion_shadow`).get() as { judged: number; kept: number | null; declined: number | null };
    return { judged: r.judged, kept: r.kept ?? 0, declined: r.declined ?? 0 };
  }

  /** The kept entries, newest first — what a live run WOULD have written. */
  shadowKeeps(limit: number): Array<{ observation_id: number; type: string; name: string; description: string; body: string }> {
    return this.db.query(
      `SELECT observation_id, type, name, description, body FROM promotion_shadow
       WHERE verdict = 'keep' ORDER BY at_epoch DESC, observation_id DESC LIMIT ?`)
      .all(limit) as Array<{ observation_id: number; type: string; name: string; description: string; body: string }>;
  }

  /** LIVE decline marker — the counterpart of markPromoted, and the thing that makes a live run
   *  advance instead of re-judging its own head (v23; themes got this in v22). */
  markDeclined(id: number, atEpoch: number): void {
    this.db
      .query('INSERT INTO promotion_declines (observation_id, declined_at_epoch) VALUES (?, ?) ' +
             'ON CONFLICT(observation_id) DO UPDATE SET declined_at_epoch = excluded.declined_at_epoch')
      .run(id, atEpoch);
  }

  /** Stamp an observation as promoted (epoch seconds) so it is never promoted
   *  again. Idempotent: re-stamping just overwrites the timestamp; the row is
   *  already excluded from promotionCandidates by the promoted_at IS NULL filter. */
  markPromoted(id: number, atEpoch: number): void {
    this.db
      .query('UPDATE observations SET promoted_at = ? WHERE id = ?')
      .run(atEpoch, id);
  }

  /**
   * Fold `memberIds` into `survivorId`: add the members' per-source counts onto
   * the survivor, advance the survivor's last_surfaced_at to the group max,
   * archive each member (archived=1, archived_into_theme_id=survivorId), and
   * record one append-only `merge_events` row per folded member capturing that
   * member's contributed counts + `atEpoch` + `job`. theme_member_ids is still
   * written, but for display only — the ledger is the reversal source of truth.
   *
   * Reversible via unmergeDuplicateGroup. Reuses the v6 `archived_into_theme_id`
   * column to mean "folded into observation id" — the survivor need not be a
   * synthesized theme for a plain title-dedup.
   *
   * The ledger fixes a data-loss bug: a SECOND merge into the same survivor used
   * to overwrite the first merge's theme_member_ids, so --undo could only
   * recover the last batch. Per-member rows in an append-only table never clobber.
   *
   * Runs in a single transaction so a crash mid-merge can't leave counts summed
   * but members un-archived (or vice-versa).
   *
   * A member whose pair with the survivor was undone (refold_blocks) is not folded either.
   *
   * Returns the number of members it ACTUALLY archived (after the cross-scope
   * eligibility filter) — so the auto-dedup slice can tally an honest merge count
   * instead of over-reporting members the filter silently dropped. 0 on every
   * early return (no candidates / survivor gone / nothing eligible).
   */
  mergeDuplicateGroup(survivorId: number, memberIds: number[], atEpoch: number, job = 'dedup'): number {
    const candidates = memberIds.filter(id => id !== survivorId);
    if (candidates.length === 0) return 0;

    const tx = this.db.transaction((): number => {
      // Defense-in-depth: only fold members that share the survivor's
      // (project_id, branch). A caller passing a cross-scope member must never
      // corrupt the survivor's counters. NULL branch compared as ''.
      const survivor = this.db
        .query('SELECT project_id, branch, last_surfaced_at FROM observations WHERE id = ?')
        .get(survivorId) as { project_id: string; branch: string | null; last_surfaced_at: number | null } | undefined;
      if (!survivor) return 0;
      const scopePlaceholders = candidates.map(() => '?').join(',');
      const eligibleRows = this.db
        .query(
          `SELECT id, project_id, branch, from_auto, from_search, from_drill, last_surfaced_at
             FROM observations WHERE id IN (${scopePlaceholders})`,
        )
        .all(...candidates) as Array<{
          id: number; project_id: string; branch: string | null;
          from_auto: number; from_search: number; from_drill: number;
          last_surfaced_at: number | null;
        }>;
      const inScope = eligibleRows.filter(m => m.project_id === survivor.project_id
        && (m.branch ?? '') === (survivor.branch ?? ''));
      // A pair the user undid stays undone, whoever proposed it (dedup, semantic, any caller): the finders skip it
      // too, but THIS is the one place every fold passes through, so it cannot be bypassed. Measured on the dev
      // corpus copy (9,075 markers, load ~34): 69-122 us a group against 6-11 ms for the whole fold, 1-2%.
      const marked = this.refoldBlockedPartners(survivorId, inScope.map(m => m.id));
      const eligible = marked.size > 0 ? inScope.filter(m => !marked.has(m.id)) : inScope;
      if (eligible.length === 0) return 0;
      const ids = eligible.map(m => m.id);
      const placeholders = ids.map(() => '?').join(',');

      // Aggregate from the per-member values we already hold (single scan).
      let a = 0, s = 0, d = 0, maxts: number | null = null;
      for (const m of eligible) {
        a += m.from_auto; s += m.from_search; d += m.from_drill;
        if (m.last_surfaced_at !== null) {
          maxts = maxts === null ? m.last_surfaced_at : Math.max(maxts, m.last_surfaced_at);
        }
      }

      // Append-only ledger: one row per folded member, with its exact counts.
      // survivor_prev_surfaced_at captures the survivor's last_surfaced_at BEFORE
      // the UPDATE below advances it, so undo can restore the pre-merge recency.
      const insertEvent = this.db.query(
        `INSERT INTO merge_events
           (survivor_id, member_id, summed_auto, summed_search, summed_drill, merged_at, job, undone, survivor_prev_surfaced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      );
      for (const m of eligible) {
        insertEvent.run(survivorId, m.id, m.from_auto, m.from_search, m.from_drill, atEpoch, job, survivor.last_surfaced_at);
      }

      this.db
        .query(
          // last_surfaced_at advances to the group max, but stays NULL when
          // neither the survivor nor any member was ever surfaced (don't coerce
          // "never" to epoch 0).
          `UPDATE observations
              SET from_auto   = from_auto   + ?,
                  from_search = from_search + ?,
                  from_drill  = from_drill  + ?,
                  last_surfaced_at = CASE
                    WHEN last_surfaced_at IS NULL THEN ?
                    WHEN ? IS NULL THEN last_surfaced_at
                    ELSE MAX(last_surfaced_at, ?)
                  END,
                  theme_member_ids = ?
            WHERE id = ?`,
        )
        .run(a, s, d, maxts, maxts, maxts, JSON.stringify(ids), survivorId);

      this.db
        .query(
          `UPDATE observations
              SET archived = 1, archived_into_theme_id = ?
            WHERE id IN (${placeholders})`,
        )
        .run(survivorId, ...ids);
      return ids.length;
    });
    return tx();
  }

  /**
   * Find groups of near-identical SURFACED observations (total > 0) that the
   * dedup command could fold together. Survivor = highest-count phrasing.
   * Only groups with at least one member (size > 1) are returned. Scans the
   * surfaced subset for speed and because those are the dupes that actually
   * bloat the stats/search surface.
   */
  findDuplicateGroups(threshold: number): DuplicateGroup[] {
    const rows = this.db
      .query(
        `SELECT id, type, title, from_auto, from_search, from_drill, project_id, branch
           FROM observations
          WHERE archived = 0 AND (from_auto + from_search + from_drill) > 0
          ORDER BY (from_auto + from_search + from_drill) DESC, id ASC`,
      )
      .all() as Array<RawTopRow & { project_id: string; branch: string | null }>;
    return this.groupSurfacedRows(rows, threshold);
  }

  /** Bounded, recency-ordered window of surfaced rows — the shared source for both the
   *  dedup and supersede candidate windows (same SELECT; different downstream grouping). */
  /**
   * Every live observation, as dedup candidate rows. No surfaced gate and no window: the
   * cluster-local finder does not compare them pairwise, it only looks inside clusters the index
   * already built, so the population costs a single scan rather than a cross-product. Measured
   * 2026-08-11: 130,555 rows read in 456 ms, walked in 28.5 s, 882 groups / 1,846 rows folded.
   */
  allDedupCandidateRows(yieldToLoop?: () => Promise<void>): Promise<Array<RawTopRow & { project_id: string; branch: string | null }>> {
    // Paged (shared/paged-read.ts): one .all() of 201k rows held the writer for 2.4 s.
    const q = this.db.query(
      `SELECT id, type, title, project_id, branch, from_auto, from_search, from_drill
         FROM observations WHERE archived = 0 AND id > ? ORDER BY id LIMIT ?`,
    );
    return readPaged(
      (after, limit) => q.all(after, limit) as Array<RawTopRow & { project_id: string; branch: string | null }>,
      r => r.id, yieldToLoop,
    );
  }

  private surfacedWindowRows(
    windowLimit: number,
  ): Array<RawTopRow & { project_id: string; branch: string | null }> {
    return this.db
      .query(
        `SELECT id, type, title, project_id, branch, from_auto, from_search, from_drill
           FROM observations
          WHERE archived = 0 AND (from_auto + from_search + from_drill) > 0
          ORDER BY COALESCE(last_surfaced_at, created_at_epoch) DESC
          LIMIT ?`,
      )
      .all(windowLimit) as Array<RawTopRow & { project_id: string; branch: string | null }>;
  }

  /**
   * Bounded window of supersede candidates: within each (project_id, branch) partition,
   * group surfaced rows by parsed entityKey, and for every entity with ≥2 differing
   * clean-semver versions, emit one pair per strictly-older row → the single newest
   * version (newest-wins; ties broken by lowest id for a deterministic head). This is
   * entityKey-exact, independent of the dedup grouper — these are exactly the
   * version-mismatched pairs the merge guard keeps OUT of dedup. The cosine confirm
   * (in runQmSupersedeSlice) is what guards against same-entityKey-but-different facts.
   */
  /** Rows eligible for VERSION supersession — every live row, not just the surfaced ones.
   *
   *  This deliberately does NOT reuse surfacedWindowRows. Dedup targets surfaced rows because those are
   *  the duplicates bloating the surface; supersession wants the opposite population — a stale fact that
   *  has never surfaced is exactly the one that ambushes you the day it finally does. On a real corpus
   *  the surfaced filter left 11.7% of rows reachable, and requiring both halves of a pair inside one
   *  500-row recency slice left 0 of 294 real version pairs visible.
   *
   *  Affordable because the population is tiny: only ~2% of titles parse a version at all, so the scan
   *  is ~450 ms on 122k rows, once an hour. `windowLimit` caps how many PAIRS are emitted.
   *
   *  `superseded_by IS NULL` is what makes the sweep CONVERGE. Selecting on `archived = 0` alone kept a
   *  pair a candidate forever after it was linked: linkSupersede is idempotent so nothing corrupted, but
   *  every hour the sweep re-proposed the same finished work and paid a vector read plus a cosine compare
   *  per re-proposal. An already-superseded row is never the newest version of its entity, so excluding
   *  it can never hide a head — it only stops us re-deciding what we already decided. */
  private async versionCandidateRows(yieldToLoop?: () => Promise<void>): Promise<Array<{ id: number; title: string; project_id: string; branch: string | null; created_at_epoch: number }>> {
    type Row = { id: number; title: string; project_id: string; branch: string | null; created_at_epoch: number };
    // Paged by id (one .all() held the writer 2.0 s), then put back in the newest-first order it had.
    const q = this.db.query(
      `SELECT id, title, project_id, branch, created_at_epoch
         FROM observations
        WHERE archived = 0 AND superseded_by IS NULL AND id > ? ORDER BY id LIMIT ?`,
    );
    return readPaged((after, limit) => q.all(after, limit) as Row[], r => r.id, yieldToLoop);
  }

  async supersedeCandidateWindow(windowLimit: number, yieldToLoop?: () => Promise<void>): Promise<SupersedeCandidate[]> {
    // Parse first, with a yield every PAGE_ROWS rows: ~2% of titles carry a version, and parsing all
    // 200k in one go held the writer ~1 s. Only the parsed rows are then sorted back newest-first.
    const rows: Array<{ id: number; project_id: string; branch: string | null; created_at_epoch: number; pv: NonNullable<ReturnType<typeof parseVersion>> }> = [];
    let n = 0;
    for (const r of await this.versionCandidateRows(yieldToLoop)) {
      const pv = parseVersion(r.title);
      if (pv) rows.push({ id: r.id, project_id: r.project_id, branch: r.branch, created_at_epoch: r.created_at_epoch, pv });
      if (++n % PAGE_ROWS === 0) await yieldToLoop?.();
    }
    rows.sort((a, b) => b.created_at_epoch - a.created_at_epoch || b.id - a.id);
    const partitions = new Map<string, typeof rows>();
    for (const r of rows) {
      const key = JSON.stringify([r.project_id, r.branch]);
      const bucket = partitions.get(key);
      if (bucket) bucket.push(r);
      else partitions.set(key, [r]);
    }
    const out: SupersedeCandidate[] = [];
    for (const bucket of partitions.values()) {
      const byEntity = new Map<string, Array<{ id: number; version: import('./version-parse.ts').SemVer; created_at_epoch: number }>>();
      for (const r of bucket) {
        const pv = r.pv;
        const arr = byEntity.get(pv.entityKey);
        const item = { id: r.id, version: pv.version, created_at_epoch: r.created_at_epoch };
        if (arr) arr.push(item);
        else byEntity.set(pv.entityKey, [item]);
      }
      for (const [entityKey, items] of byEntity) {
        if (items.length < 2) continue;
        let head = items[0]!;
        for (const it of items) {
          const c = compareVersion(it.version, head.version);
          if (c > 0 || (c === 0 && it.id < head.id)) head = it;
        }
        for (const it of items) {
          if (it.id === head.id) continue;
          // CREATION ORDER MUST AGREE. A calendar-style version parses as semver — ERP's
          // "2026.0512.24" reads as 2026.512.24 and dominates a real "v3.12" — so version order alone
          // would mark the NEWER note stale, the one outcome this feature must never produce. Two rows
          // whose version and creation order disagree are exactly where the machine should stay out.
          // Reject only a STRICT inversion. Rows written in the same second are the common case — a
          // session emits many observations per second — and `>=` rejected every one of them, which
          // disabled supersession for exactly the pairs it should catch. When the timestamps tie, the
          // monotonic id says which row was actually written first.
          const inverted = it.created_at_epoch > head.created_at_epoch
            || (it.created_at_epoch === head.created_at_epoch && it.id > head.id);
          if (inverted) continue;
          if (compareVersion(it.version, head.version) < 0) {
            out.push({
              older: { id: it.id, version: it.version.raw },
              newer: { id: head.id, version: head.version.raw },
              entityKey,
            });
          }
        }
      }
    }
    // Honour the cap the doc has always claimed. Matches dedup's behaviour for the same setting:
    // a window of 0 means no work, not unlimited work.
    return out.slice(0, windowLimit);
  }

  /**
   * Shared near-dup grouper for both findDuplicateGroups (full surfaced set) and
   * dedupCandidateWindow (bounded window). Partitions by (project_id, branch) so
   * a group never spans two projects or branches — folding across scopes corrupts
   * the survivor's counters — then groups each partition by title similarity with
   * the negation/identifier merge guard, keeping only multi-member groups. The
   * survivor is each group's representative (highest-count row, since callers feed
   * rows count-desc within a partition).
   */
  private groupSurfacedRows(
    rows: Array<RawTopRow & { project_id: string; branch: string | null }>,
    threshold: number,
  ): DuplicateGroup[] {
    const toEntry = (r: RawTopRow): DuplicateEntry => ({
      id: r.id, type: r.type as ObservationType, title: r.title,
      total: r.from_auto + r.from_search + r.from_drill,
    });
    const partitions = new Map<string, typeof rows>();
    for (const r of rows) {
      const key = JSON.stringify([r.project_id, r.branch]);
      const bucket = partitions.get(key);
      if (bucket) bucket.push(r);
      else partitions.set(key, [r]);
    }
    const out: DuplicateGroup[] = [];
    for (const bucket of partitions.values()) {
      for (const g of groupBySimilarity(bucket, r => r.title, threshold, mergeBlocked)) {
        if (g.length > 1) out.push({ survivor: toEntry(g[0]!), members: g.slice(1).map(toEntry) });
      }
    }
    return out;
  }

  /**
   * Candidate rows for the idle SEMANTIC pass: live, surfaced observations belonging to a
   * session that holds at least two of them.
   *
   * The session filter is the safety property, not an optimisation. Cosine alone cannot tell a
   * restatement from a build progression — measured, three stages of one feature scored
   * 0.971-0.979 — but two high-cosine observations emitted inside ONE session are the summarizer
   * describing one event twice. See docs/specs/2026-08-01-semantic-consolidation-findings.md.
   *
   * Surfaced-only matches dedup's target: a row that never reached the user is not bloating
   * anything. Ordered newest-activity-first so a truncating `limit` keeps the live end.
   */
  /**
   * @param includeUnsurfaced  Drop the "has been surfaced at least once" gate — the BACKLOG sweep.
   *
   * Steady state deliberately keeps the gate: dedup targets what actually reaches the user, and a
   * never-surfaced row is not bloating anyone's context. But on a real corpus that gate hides most
   * of the collection — measured 2026-08-10, 118,471 of 135,060 observations had never surfaced —
   * and the duplicates in there are just as real. Measured at cosine 0.94:
   *
   *     surfaced only     15,565 rows →     82 groups,    90 foldable,   9.9 s
   *     everything       134,016 rows →  3,005 groups,  4,035 foldable, 247.2 s
   *
   * 247 s is far too much for a recurring idle pass, and it is a ONE-TIME backlog: once folded, new
   * duplicates only accrue as fast as new observations arrive. So this is opt-in per run
   * (`captain-memo consolidate --semantic --backlog`), not a new default.
   */
  sameSessionCandidateRows(limit: number, includeUnsurfaced = false): Array<{
    id: number; type: string; title: string; session_id: string;
    project_id: string; branch: string | null;
    from_auto: number; from_search: number; from_drill: number;
  }> {
    // Interpolated, never parameterised: it is a fixed string chosen by a boolean, not user input.
    const surfacedGate = includeUnsurfaced ? '' : 'AND (from_auto + from_search + from_drill) > 0';
    return this.db
      .query(
        `SELECT id, type, title, session_id, project_id, branch,
                from_auto, from_search, from_drill
           FROM observations
          WHERE archived = 0 ${surfacedGate}
            -- The unary + keeps the planner off idx_obs_session for this term, so the outer read
            -- walks idx_obs_surfaced_rank (v24) in order, index-only: 3.9 s → ~26 ms.
            AND +session_id IN (
              SELECT session_id FROM observations
               WHERE archived = 0 ${surfacedGate}
               GROUP BY session_id HAVING COUNT(*) > 1
            )
          ORDER BY COALESCE(last_surfaced_at, created_at_epoch) DESC, id DESC
          LIMIT ?`,
      )
      .all(limit) as Array<{
        id: number; type: string; title: string; session_id: string;
        project_id: string; branch: string | null;
        from_auto: number; from_search: number; from_drill: number;
      }>;
  }

  /**
   * Newest moment the corpus saw activity — a row written OR a row surfaced — or null when it
   * has never seen either. Feeds the idle gate's hard floor.
   *
   * A recall counts: a user searching their memory is using the machine even when nothing new
   * is written. Null rather than 0 so a fresh install reads as "unknown", which the gate treats
   * as idle; returning 0 would read as "active in 1970" and be indistinguishable from a bug.
   */
  lastActivityEpoch(): number | null {
    const row = this.db
      .query(
        // Two index MAXes (v24), not a scan of every row: 1 006 ms → 0.0 ms. Scalar max() is NULL
        // when the table is empty, so a fresh install still reads as unknown.
        `SELECT MAX(COALESCE((SELECT MAX(last_surfaced_at) FROM observations WHERE last_surfaced_at IS NOT NULL), 0),
                    (SELECT MAX(created_at_epoch) FROM observations)) AS t`,
      )
      .get() as { t: number | null } | undefined;
    return row?.t ?? null;
  }

  /**
   * Candidate rows for the idle THEME pass: every live, surfaced observation.
   *
   * Deliberately NOT sameSessionCandidateRows. That query keeps only sessions holding two or
   * more rows, which is precisely inverted for this purpose: a row that is alone in its session
   * is a PRIME theme candidate — one session learned a fact once, another session learned it
   * again weeks later, and neither would qualify under the same-session filter. Themes are
   * cross-session by definition, so the session shape must not restrict the population.
   *
   * Themes themselves (session_id 'theme') are excluded: a theme of themes would compound
   * generated text on generated text, drifting further from anything actually observed.
   *
   * KNOWN CEILING — this sees the SURFACED ninth of the corpus, not the corpus. On the reference
   * install that is 13,835 of 124,799 live rows (11.1%). The filter is wrong in principle for
   * themes for exactly the reason versionCandidateRows documents (a fact LEARNED repeatedly is
   * not a fact RETRIEVED repeatedly), but it is load-bearing in practice: all-pairs over the full
   * corpus is 1.34 BILLION in-partition comparisons, ~48 minutes per pass. The real fix is k-NN
   * against the vector index instead of brute force — see docs/specs/2026-08-02-theme-reach.md.
   */
  /** @param includeUnsurfaced  BACKLOG sweep — drop the "has surfaced at least once" gate. Only
   *  affordable since the clusterer became evidence-driven: the cross-product over the full
   *  population is 1.46 BILLION pairs, the evidence among it is 44,100. */
  themeCandidateRows(limit: number, includeUnsurfaced = false): Array<{
    id: number; type: string; title: string; session_id: string; created_at_epoch: number;
    project_id: string; branch: string | null;
    from_auto: number; from_search: number; from_drill: number;
  }> {
    const themeGate = includeUnsurfaced ? '' : 'AND (from_auto + from_search + from_drill) > 0';
    return this.db
      .query(
        `SELECT id, type, title, session_id, created_at_epoch, project_id, branch,
                from_auto, from_search, from_drill
           FROM observations
          WHERE archived = 0 ${themeGate}
            AND session_id != 'theme'
          ORDER BY COALESCE(last_surfaced_at, created_at_epoch) DESC, id DESC
          LIMIT ?`,
      )
      .all(limit) as Array<{
        id: number; type: string; title: string; session_id: string; created_at_epoch: number;
        project_id: string; branch: string | null;
        from_auto: number; from_search: number; from_drill: number;
      }>;
  }

  /**
   * Write a THEME: one generated observation standing for a cross-session cluster, with its
   * members archived beneath it. Stage 2 of semantic consolidation, and the first writer of the
   * theme_member_ids / archived_into_theme_id columns migration v6 added.
   *
   * Distinct from a dedup fold in what it claims. A fold says "these were the same event, keep
   * the best-worn copy". A theme says "these were separate learnings of one durable fact, here
   * is that fact" — so the theme is a NEW row rather than a promoted member, and the members are
   * preserved beneath it rather than absorbed into one of their own.
   *
   * Counters are summed onto the theme because surfacing counts are evidence of usefulness: a
   * theme that inherited none would look brand new, and the tide would treat a well-worn fact as
   * unproven. Reversible in one call — see unmakeTheme.
   */
  createTheme(
    draft: { title: string; narrative: string; facts: string[]; concepts: string[] },
    memberIds: number[],
    ctx: { project_id: string; branch: string | null; atEpoch: number },
  ): number {
    if (memberIds.length < 2) {
      throw new Error(`createTheme needs at least 2 members, got ${memberIds.length}`);
    }
    const tx = this.db.transaction((): number => {
      const placeholders = memberIds.map(() => '?').join(',');
      const sums = this.db
        .query(
          `SELECT COALESCE(SUM(from_auto),0) a, COALESCE(SUM(from_search),0) s,
                  COALESCE(SUM(from_drill),0) d, MAX(last_surfaced_at) ls
             FROM observations WHERE id IN (${placeholders}) AND archived = 0`,
        )
        .get(...memberIds) as { a: number; s: number; d: number; ls: number | null };

      // session_id 'theme' marks provenance: this row was written by the machine, not captured
      // from a session. Anything reading observations can tell generated text from observed text.
      const themeId = Number(this.db
        .query(
          `INSERT INTO observations
             (session_id, project_id, prompt_number, type, title, narrative, facts, concepts,
              files_read, files_modified, created_at_epoch, branch,
              from_auto, from_search, from_drill, last_surfaced_at, theme_member_ids)
           VALUES ('theme', ?, 0, 'discovery', ?, ?, ?, ?, '[]', '[]', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(ctx.project_id, draft.title, draft.narrative, JSON.stringify(draft.facts),
          JSON.stringify(draft.concepts), ctx.atEpoch, ctx.branch,
          sums.a, sums.s, sums.d, sums.ls, JSON.stringify(memberIds)).lastInsertRowid);

      this.db
        .query(
          `UPDATE observations SET archived = 1, archived_into_theme_id = ?
            WHERE id IN (${placeholders}) AND archived = 0`,
        )
        .run(themeId, ...memberIds);
      return themeId;
    });
    return tx();
  }

  /**
   * Reverse a theme: un-archive every member and retire the generated row. Returns the number of
   * members restored (0 when the id is not a live theme, so it is safe to call on anything and
   * idempotent on a theme already undone).
   *
   * The theme is archived rather than deleted — the same never-hard-delete rule the fold path
   * follows, and it keeps the audit trail of what the machine once believed.
   */
  unmakeTheme(themeId: number): number {
    const tx = this.db.transaction((): number => {
      // session_id='theme' is what makes a row a theme. theme_member_ids alone is NOT enough:
      // mergeDuplicateGroup writes that column on a dedup SURVIVOR too, so without this check
      // undoing a "theme" could un-fold a dedup merge and then archive its survivor.
      const row = this.db
        .query("SELECT theme_member_ids, archived FROM observations WHERE id = ? AND session_id = 'theme'")
        .get(themeId) as { theme_member_ids: string | null; archived: number } | undefined;
      if (!row || row.archived === 1 || !row.theme_member_ids) return 0;
      const ids = JSON.parse(row.theme_member_ids) as number[];
      if (ids.length === 0) return 0;
      const placeholders = ids.map(() => '?').join(',');
      const restored = this.db
        .query(
          `UPDATE observations SET archived = 0, archived_into_theme_id = NULL
            WHERE id IN (${placeholders}) AND archived_into_theme_id = ?`,
        )
        .run(...ids, themeId).changes;
      this.db.query('UPDATE observations SET archived = 1 WHERE id = ?').run(themeId);
      return Number(restored);
    });
    return tx();
  }

  /** FORGET: the observations whose EVENT time (created_at_epoch is the hook's ts_epoch, not the insert time) falls in
   *  [since, until], themes excluded (a theme is dated by consolidation; it goes only when built from a forgotten member,
   *  see forget()). idx_obs_created makes it a range scan. MEASURED on a copy of a real corpus (449,785 rows, 2026-12-08):
   *  the last hour 55 rows in 3 ms, the last day 6,268 rows in 1 ms; deleting the day's rows 0.76 s. */
  idsInWindow(sinceEpoch: number, untilEpoch: number): number[] {
    return (this.db.query("SELECT id FROM observations WHERE created_at_epoch BETWEEN ? AND ? AND session_id != 'theme'")
      .all(sinceEpoch, untilEpoch) as Array<{ id: number }>).map((r) => r.id);
  }

  /** Themes whose member list names any of `ids`: they carry the forgotten text, so they go too. 103 themes on that corpus. */
  themesBuiltFrom(ids: number[]): number[] {
    if (ids.length === 0) return [];
    const want = new Set(ids);
    const rows = this.db.query("SELECT id, theme_member_ids FROM observations WHERE session_id = 'theme' AND theme_member_ids IS NOT NULL")
      .all() as Array<{ id: number; theme_member_ids: string }>;
    return rows.filter((r) => { try { return (JSON.parse(r.theme_member_ids) as number[]).some((m) => want.has(m)); } catch { return false; } })
      .map((r) => r.id);
  }

  /** FORGET: delete `ids` and every row here that carries their content (themes built from them, the promotion shadow's
   *  drafted memory, supersession version strings) or points at them. What was folded INTO a forgotten row and recorded at
   *  another time comes back first: a theme's other members, a dedup survivor's members, an observation it superseded.
   *  Returns every id removed (themes included) so the caller drops their index documents and vectors. */
  forget(ids: number[]): number[] {
    if (ids.length === 0) return [];
    const own = this.db.query(`SELECT id FROM observations WHERE session_id = 'theme' AND id IN (${ids.slice(0, 500).map(() => '?').join(',')})`)
      .all(...ids.slice(0, 500)) as Array<{ id: number }>;   // a single theme hit; a window never selects themes
    const themes = [...new Set([...this.themesBuiltFrom(ids), ...own.map((r) => r.id)])];
    for (const t of themes) this.unmakeTheme(t);
    const gone = [...new Set([...ids, ...themes])];
    for (let i = 0; i < gone.length; i += 500) {
      const part = gone.slice(i, i + 500), q = part.map(() => '?').join(',');
      const survivors = this.db.query(`SELECT DISTINCT survivor_id AS id FROM merge_events WHERE undone = 0 AND survivor_id IN (${q})`).all(...part) as Array<{ id: number }>;
      for (const s of survivors) this.unmergeDuplicateGroup(s.id);
      const older = this.db.query(`SELECT DISTINCT older_id AS id FROM supersede_events WHERE undone = 0 AND newer_id IN (${q})`).all(...part) as Array<{ id: number }>;
      for (const o of older) this.unlinkSupersede(o.id);
      this.db.transaction(() => {
        this.db.query(`DELETE FROM observations WHERE id IN (${q})`).run(...part);
        this.db.query(`DELETE FROM merge_events WHERE survivor_id IN (${q}) OR member_id IN (${q})`).run(...part, ...part);
        this.db.query(`DELETE FROM supersede_events WHERE older_id IN (${q}) OR newer_id IN (${q})`).run(...part, ...part);
        this.db.query(`DELETE FROM promotion_shadow WHERE observation_id IN (${q})`).run(...part);
        this.db.query(`DELETE FROM promotion_declines WHERE observation_id IN (${q})`).run(...part);
        this.db.query(`DELETE FROM refold_blocks WHERE survivor_id IN (${q}) OR member_id IN (${q})`).run(...part, ...part);
      })();
    }
    return gone;
  }

  /** Live themes, newest first — what `captain-memo theme list` shows.
   *
   *  Scoped on session_id='theme', NOT on theme_member_ids alone: mergeDuplicateGroup writes that
   *  column on dedup survivors as well, and without the scope this reported 200 themes on a
   *  corpus that had none. */
  listThemes(limit: number): Array<{ id: number; title: string; created_at_epoch: number; member_ids: number[] }> {
    const rows = this.db
      .query(
        `SELECT id, title, created_at_epoch, theme_member_ids
           FROM observations
          WHERE archived = 0 AND session_id = 'theme' AND theme_member_ids IS NOT NULL
          ORDER BY created_at_epoch DESC, id DESC LIMIT ?`,
      )
      .all(limit) as Array<{ id: number; title: string; created_at_epoch: number; theme_member_ids: string }>;
    return rows.map(r => ({
      id: r.id, title: r.title, created_at_epoch: r.created_at_epoch,
      member_ids: JSON.parse(r.theme_member_ids) as number[],
    }));
  }

  /** id → total times surfaced, for the co-retrieval ratio. The denominator in
   *  coRetrievalSimilarity is each side's own surfacing count, so a row that appears everywhere
   *  cannot dominate a pair simply by being popular. */
  surfaceCounts(): Map<number, number> {
    const rows = this.db
      .query(`SELECT id, from_auto + from_search + from_drill AS n FROM observations
               WHERE archived = 0 AND (from_auto + from_search + from_drill) > 0`)
      .all() as Array<{ id: number; n: number }>;
    return new Map(rows.map(r => [r.id, r.n]));
  }

  /** Stable identity for a cluster: its sorted member ids. Two passes that gather the same rows
   *  produce the same key, which is what makes a refusal rememberable. */
  static clusterKey(memberIds: number[]): string {
    return [...memberIds].sort((a, b) => a - b).join(',');
  }

  /** Record that the judge refused this exact cluster, so the next pass can move on to one it has
   *  not seen. Re-declining refreshes the timestamp rather than erroring. */
  recordThemeDecline(memberIds: number[], atEpoch: number): void {
    this.db
      .query(`INSERT INTO theme_declines (cluster_key, declined_at_epoch) VALUES (?, ?)
              ON CONFLICT(cluster_key) DO UPDATE SET declined_at_epoch = excluded.declined_at_epoch`)
      .run(ObservationsStore.clusterKey(memberIds), atEpoch);
  }

  /** Cluster keys refused within the cooldown. The refusal is not permanent: the corpus changes,
   *  a cluster gains members, and a judgement made against three observations may go the other way
   *  against five. */
  recentThemeDeclines(sinceEpoch: number): Set<string> {
    const rows = this.db
      .query('SELECT cluster_key FROM theme_declines WHERE declined_at_epoch >= ?')
      .all(sinceEpoch) as Array<{ cluster_key: string }>;
    return new Set(rows.map(r => r.cluster_key));
  }

  /** Pin a row so the Tide/Quartermaster never ebbs or folds it. */
  markAnchored(id: number): void {
    this.db.query('UPDATE observations SET is_anchored = 1 WHERE id = ?').run(id);
  }

  /**
   * Whether a row is protected from auto-dedup folding: it has been drilled into
   * (from_drill > 0) or is explicitly anchored (is_anchored = 1). A missing row
   * is not protected (false) — the caller treats an unknown id as fold-eligible.
   */
  isProtected(id: number): boolean {
    const row = this.db
      .query('SELECT from_drill, is_anchored FROM observations WHERE id = ?')
      .get(id) as { from_drill: number; is_anchored: number } | undefined;
    if (!row) return false;
    return row.from_drill > 0 || row.is_anchored === 1;
  }

  /** isProtected for every live row at once, from the two partial indexes: 3-11 ms for 531 ids where isProtected
   *  per candidate row cost 1.1-1.3 s over the theme pass's 29,776 rows (dev store, 2026-09-30). Archived rows are
   *  left out, as no pass reads them. */
  protectedLiveIds(): Set<number> {
    const rows = this.db
      .query(`SELECT id FROM observations WHERE is_anchored = 1
              UNION SELECT id FROM observations WHERE archived = 0 AND from_drill > 0`)
      .all() as Array<{ id: number }>;
    return new Set(rows.map(r => r.id));
  }

  /** Append one Quartermaster run to the qm_runs audit table (booleans as 0/1). */
  recordQmRun(run: QmRunInput): void {
    this.db
      .query(
        `INSERT INTO qm_runs
           (job, started_at_epoch, finished_at_epoch, rows_scanned, merges, aborted_for_ingest, skipped_no_vector, errored)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(run.job, run.startedAt, run.finishedAt, run.rowsScanned, run.merges,
        run.abortedForIngest ? 1 : 0, run.skippedNoVector, run.errored ? 1 : 0);
  }

  /** The n most-recent Quartermaster runs (id desc), rehydrated to QmRun objects.
   *
   *  `job` scopes to one pass. Both dedup and supersede write here, and they run on the same
   *  interval, so an unscoped "latest" answers "which timer fired last" — not "did MY pass run".
   *  Reporting dedup's health from an unscoped read showed a supersede row with merges: 0, which
   *  reads exactly like a dedup sweep that found nothing. */
  latestQmRuns(n: number, job?: string): QmRun[] {
    const rows = this.db
      .query(`SELECT ${QM_RUN_COLS} FROM qm_runs ${job ? 'WHERE job = ?' : ''} ORDER BY id DESC LIMIT ?`)
      .all(...(job ? [job, n] : [n])) as QmRunRow[];
    return rows.map(toQmRun);
  }

  /** Survivor ids with un-undone ledger rows — the set `dedup --undo` reverses. */
  mergedSurvivorIds(): number[] {
    const rows = this.db
      .query('SELECT DISTINCT survivor_id FROM merge_events WHERE undone = 0 ORDER BY survivor_id ASC')
      .all() as Array<{ survivor_id: number }>;
    return rows.map(r => r.survivor_id);
  }

  /**
   * Ledger rows (open AND already undone, so a caller can tell "never folded" from "already
   * undone") matching ALL the given selectors, oldest first, each with its member's title.
   *
   * `runId` maps a qm_runs row to its merges by TIME WINDOW + job, not by a run_id column: the
   * ledger has none, and none is needed. runQmDedupSlice stamps every merge of a run with ONE
   * `atEpoch = deps.now()` taken on entry, and the worker captures `startedAt` just before calling
   * it and `finishedAt` after it returns, so merged_at lies in [started, finished] for every run
   * that recorded itself — including aborted and errored ones, whose partial folds stay in the
   * ledger (verified at 0.57.8; src/worker/quartermaster.ts, src/worker/index.ts). Runs of one job
   * are serial, so the only ambiguity is two runs sharing a boundary second; the NOT EXISTS hands
   * that second to the LATER run (the one that had started by then). A fold from a worker that
   * crashed before recording its run belongs to no run — `since` reaches it.
   * Residual blind spot: a manual `dedup --apply` is job 'dedup' with no run row, so one that lands
   * inside a worker dedup run's window is attributed to that run.
   */
  selectMergeEvents(sel: MergeSelector): MergeEventRow[] {
    const where: string[] = [];
    const args: Array<number | string> = [];
    if (sel.memberIds) {
      where.push(`e.member_id IN (${sel.memberIds.map(() => '?').join(',')})`);
      args.push(...sel.memberIds);
    }
    if (sel.since !== undefined) { where.push('e.merged_at >= ?'); args.push(sel.since); }
    if (sel.job) { where.push('e.job = ?'); args.push(sel.job); }
    if (sel.runId !== undefined) {
      where.push(`EXISTS (SELECT 1 FROM qm_runs r
                           WHERE r.id = ? AND r.job = e.job
                             AND e.merged_at BETWEEN r.started_at_epoch AND r.finished_at_epoch
                             AND NOT EXISTS (SELECT 1 FROM qm_runs n
                                              WHERE n.job = r.job AND n.id > r.id AND n.started_at_epoch <= e.merged_at))`);
      args.push(sel.runId);
    }
    return this.db
      .query(
        `SELECT e.id, e.survivor_id, e.member_id, e.merged_at, e.job, e.undone, o.title AS member_title
           FROM merge_events e LEFT JOIN observations o ON o.id = e.member_id
          ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
          ORDER BY e.id ASC`,
      )
      .all(...args) as MergeEventRow[];
  }

  /**
   * Reverse un-undone merges into `survivorId` using the append-only `merge_events`
   * ledger (the reversal source of truth): subtract each member's recorded
   * contributed counts back off the survivor, un-archive the members, and mark those
   * ledger rows undone=1. No-op if there are no open ledger rows. Single transaction.
   * Returns how many members it actually un-archived.
   *
   * Without `eventIds` it reverses EVERY open merge into the survivor and clears the
   * display-only theme_member_ids. With `eventIds` it reverses only those ledger rows.
   * If that leaves other merges into the survivor open (a PARTIAL reversal),
   * theme_member_ids is rewritten to the members still folded, and last_surfaced_at is left
   * alone: the ledger cannot say what recency the remaining members justify, and the
   * survivor may have been surfaced since. A full reversal restores the EARLIEST OPEN row's
   * recorded value (earliest = oldest merged_at, then lowest id). When the rows removed include
   * that earliest one, its recorded value is copied onto the earliest row LEFT in the same
   * transaction: every later row recorded the survivor's recency after the removed folds had
   * advanced it, so without the copy a later full undo came back slightly newer than the original.
   *
   * Every reversed pair is also written to refold_blocks, so the same two rows are not folded again.
   *
   * Reading the ledger (not theme_member_ids) makes nested merges into one hot
   * survivor fully reversible — a second merge's row never overwrites the first.
   */
  unmergeDuplicateGroup(survivorId: number, eventIds?: number[]): number {
    const open = this.db
      .query(
        `SELECT id, member_id, summed_auto, summed_search, summed_drill, merged_at, survivor_prev_surfaced_at
           FROM merge_events WHERE survivor_id = ? AND undone = 0 ORDER BY merged_at, id`,
      )
      .all(survivorId) as Array<{
        id: number; member_id: number; summed_auto: number; summed_search: number; summed_drill: number;
        merged_at: number; survivor_prev_surfaced_at: number | null;
      }>;
    const picked = eventIds ? new Set(eventIds) : null;
    const events = picked ? open.filter(e => picked.has(e.id)) : open;
    if (events.length === 0) return 0;
    const remaining = picked ? open.filter(e => !picked.has(e.id)) : [];

    let a = 0, s = 0, d = 0;
    for (const e of events) { a += e.summed_auto; s += e.summed_search; d += e.summed_drill; }
    const memberIds = events.map(e => e.member_id);
    const placeholders = memberIds.map(() => '?').join(',');

    // The earliest of the open merges holds the survivor's true pre-merge
    // last_surfaced_at (later merges recorded the already-advanced value). NULL is
    // a valid stored value (never surfaced) and must be restored as NULL. Both lists keep the
    // query's (merged_at, id) order, so index 0 is the earliest.
    const earliest = events[0]!;
    const restoreSurfacedAt = earliest.survivor_prev_surfaced_at;
    // Removing the earliest open fold while others stay: the next one must inherit its value (#668).
    const carryTo = remaining.length > 0 && earliest.id === open[0]!.id ? remaining[0]! : null;

    const tx = this.db.transaction((): number => {
      this.db
        .query(
          `UPDATE observations
              SET from_auto = from_auto - ?, from_search = from_search - ?, from_drill = from_drill - ?,
                  theme_member_ids = ?,
                  last_surfaced_at = CASE WHEN ? = 1 THEN last_surfaced_at ELSE ? END
            WHERE id = ?`,
        )
        .run(a, s, d, remaining.length ? JSON.stringify(remaining.map(e => e.member_id)) : null,
          remaining.length ? 1 : 0, restoreSurfacedAt, survivorId);
      // Scope the resurrection to members actually folded into THIS survivor —
      // defends against any future caller that folds a member into two survivors.
      const { changes } = this.db
        .query(
          `UPDATE observations SET archived = 0, archived_into_theme_id = NULL
            WHERE id IN (${placeholders}) AND archived_into_theme_id = ?`,
        )
        .run(...memberIds, survivorId);
      if (carryTo) {
        this.db
          .query('UPDATE merge_events SET survivor_prev_surfaced_at = ? WHERE id = ?')
          .run(restoreSurfacedAt, carryTo.id);
      }
      // Remember each reversed pair, in this tx so "undone" and "marked" cannot part ways.
      const mark = this.db.query('INSERT OR IGNORE INTO refold_blocks (survivor_id, member_id, marked_at) VALUES (?, ?, ?)');
      const markedAt = Math.floor(Date.now() / 1000);
      for (const e of events) mark.run(survivorId, e.member_id, markedAt);
      // By id, not "every open row of the survivor": only what was reversed above is closed, so a
      // merge the worker commits between our read and this write is never marked undone unreversed.
      this.db
        .query(`UPDATE merge_events SET undone = 1 WHERE id IN (${events.map(() => '?').join(',')})`)
        .run(...events.map(e => e.id));
      return changes;
    });
    return tx();
  }

  /**
   * The ids among `others` that `id` may not be folded with because the user undid that fold. Either order:
   * after an undo the counts change, so the two rows can swap who would lead the group, and a marker that
   * held only one way would let the same pair back in the other way.
   */
  private refoldBlockedPartners(id: number, others: number[]): Set<number> {
    if (others.length === 0) return new Set();
    const ph = others.map(() => '?').join(',');
    const rows = this.db
      .query(
        `SELECT member_id AS other FROM refold_blocks WHERE survivor_id = ? AND member_id IN (${ph})
         UNION
         SELECT survivor_id FROM refold_blocks WHERE member_id = ? AND survivor_id IN (${ph})`,
      )
      .all(id, ...others, id, ...others) as Array<{ other: number }>;
    return new Set(rows.map(r => r.other));
  }

  /**
   * "Was folding these two rows undone?" (either order) as a predicate for a finder's pass: ONE read of the
   * table now, then a Set lookup per pair. Measured on a copy of the dev corpus with every one of its 9,085 folds
   * undone (9,075 distinct pairs), load average ~34 so read these as upper bounds: a query per pair cost 32-43 us
   * a call even with no marker at all, ~3% of a cluster walk's 23k title-passed pairs, on the engine thread. The
   * snapshot is one read per pass (28-105 ms for 9,075 markers; free for none, it returns a constant) and ~4 us a
   * pair. A marker written after the snapshot (the CLI's `--undo` runs in another process) is still caught where
   * it matters: mergeDuplicateGroup reads the table itself.
   */
  refoldBlockedPredicate(): (a: number, b: number) => boolean {
    const rows = this.db.query('SELECT survivor_id, member_id FROM refold_blocks').all() as Array<{ survivor_id: number; member_id: number }>;
    if (rows.length === 0) return () => false;
    const key = (a: number, b: number): string => (a < b ? `${a}:${b}` : `${b}:${a}`);
    const pairs = new Set(rows.map(r => key(r.survivor_id, r.member_id)));
    return (a, b) => pairs.has(key(a, b));
  }

  /** The never-re-fold markers, newest first, each with both rows' titles (null when that row no longer exists).
   *  With `ids`, only those involving one of them on either side: exactly what `clearRefoldBlocks(ids)` would delete. */
  listRefoldBlocks(ids?: number[]): RefoldBlockRow[] {
    const ph = ids?.map(() => '?').join(',');
    return this.db
      .query(
        `SELECT b.survivor_id, b.member_id, b.marked_at, s.title AS survivor_title, m.title AS member_title
           FROM refold_blocks b
           LEFT JOIN observations s ON s.id = b.survivor_id
           LEFT JOIN observations m ON m.id = b.member_id
          ${ids ? `WHERE b.survivor_id IN (${ph}) OR b.member_id IN (${ph})` : ''}
          ORDER BY b.marked_at DESC, b.survivor_id, b.member_id`,
      )
      .all(...(ids ? [...ids, ...ids] : [])) as RefoldBlockRow[];
  }

  /** Allow undone folds to be folded again: delete the markers involving `ids` (either side), or all of
   *  them without `ids`. Returns how many it deleted. */
  clearRefoldBlocks(ids?: number[]): number {
    if (!ids) return this.db.query('DELETE FROM refold_blocks').run().changes;
    const ph = ids.map(() => '?').join(',');
    return this.db
      .query(`DELETE FROM refold_blocks WHERE survivor_id IN (${ph}) OR member_id IN (${ph})`)
      .run(...ids, ...ids).changes;
  }

  /** One persisted qm_runs row by id, or null. */
  qmRunById(id: number): QmRun | null {
    const row = this.db
      .query(`SELECT ${QM_RUN_COLS} FROM qm_runs WHERE id = ?`)
      .get(id) as QmRunRow | undefined;
    return row ? toQmRun(row) : null;
  }

  /** The n most-recent dedup/semantic runs that folded something — the runs `dedup --undo --run` can
   *  target. Supersede and theme runs never write the ledger. A run that threw records merges: 0 even
   *  though the folds it made first are in the ledger, so an errored run counts when the ledger holds
   *  a fold in its window (an errored run that folded nothing stays out, or a pass that fails on every
   *  tick would fill the list with empty rows). */
  foldRuns(n: number): QmRun[] {
    const rows = this.db
      .query(`SELECT ${QM_RUN_COLS} FROM qm_runs WHERE job IN ('dedup', 'semantic') AND (merges > 0 OR errored = 1) ORDER BY id DESC`)
      .all() as QmRunRow[];
    const out: QmRun[] = [];
    for (const row of rows) {
      const run = toQmRun(row);
      if (run.merges > 0 || this.selectMergeEvents({ runId: run.id }).length > 0) out.push(run);
      if (out.length === n) break;
    }
    return out;
  }

  /**
   * Bump a per-source counter and stamp last_surfaced_at + last_surfaced_source
   * on every supplied id. Empty array is a no-op. Callers should wrap in
   * try/catch — a failure here MUST never fail the originating search request.
   *
   * Source maps to a column:
   *   'auto'   → from_auto    (/inject/context hook)
   *   'search' → from_search  (/search/all|memory|skill|observations)
   *   'drill'  → from_drill   (/get_full)
   *
   * The column name is selected from a closed set (not from the request),
   * so concatenation is safe; the ids themselves use bound parameters.
   *
   * `atEpoch` is a testability seam — production callers omit it and get
   * Date.now(); tests pass explicit timestamps to make recency provable.
   */
  bumpRetrieval(
    ids: number[],
    source: RetrievalSource,
    atEpoch: number = Math.floor(Date.now() / 1000),
  ): void {
    if (ids.length === 0) return;
    const column: Record<RetrievalSource, 'from_auto' | 'from_search' | 'from_drill'> = {
      auto:   'from_auto',
      search: 'from_search',
      drill:  'from_drill',
    };
    const col = column[source];
    const placeholders = ids.map(() => '?').join(',');
    const tide = this.tideConfig;
    if (tide?.enabled) {
      // Fold the Tide stability strengthening into the SAME single UPDATE. The
      // expression mirrors tide.ts nextStability() exactly: S_new = S·(1 + gain·
      // g(source)·fS), with S = COALESCE(stability_days, S0) and rational
      // saturation fS = cap/(cap+S). Bump ids are always observations, so S0 =
      // s0.observation. Arithmetic-only — no SQL math extension required.
      const S0 = tide.s0.observation;
      const g = tide.src[source];
      // Surface-on-recall: a recall resets recency (last_surfaced_at = now ⇒ buoyancy
      // jumps to ~1), so any sunk row is re-floated to active in this same write. The
      // CASE stamps tide_state_changed_at only on a real transition, preserving the
      // dwell time of rows that were already active. This is the upper hysteresis rail
      // — the only way a row moves UP; the ebb sweep only ever moves rows down.
      this.db
        .query(
          `UPDATE observations
              SET ${col} = ${col} + 1,
                  last_surfaced_at = ?,
                  last_surfaced_source = ?,
                  stability_days = MIN(?, COALESCE(stability_days, ?)
                    * (1 + ? * ? * (? * 1.0 / (? + COALESCE(stability_days, ?))))),
                  tide_state = 'active',
                  tide_state_changed_at = CASE WHEN tide_state != 'active' THEN ? ELSE tide_state_changed_at END
            WHERE id IN (${placeholders})`,
        )
        .run(atEpoch, source, tide.stabilityCapDays, S0, tide.stabilityGain, g,
          tide.stabilityCapDays, tide.stabilityCapDays, S0, atEpoch, ...ids);
      return;
    }
    this.db
      .query(
        `UPDATE observations
            SET ${col} = ${col} + 1,
                last_surfaced_at = ?,
                last_surfaced_source = ?
          WHERE id IN (${placeholders})`,
      )
      .run(atEpoch, source, ...ids);
  }

  /** Count observations whose stored_tokens has not been captured yet. */
  countMissingStoredTokens(): number {
    return (this.db
      .query('SELECT COUNT(*) AS n FROM observations WHERE stored_tokens IS NULL')
      .get() as { n: number }).n;
  }

  /** Oldest-first batch of observations still missing stored_tokens. */
  listMissingStoredTokens(limit: number): Observation[] {
    const rows = this.db
      .query('SELECT * FROM observations WHERE stored_tokens IS NULL ORDER BY id ASC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map(r => this.hydrate(r));
  }

  /**
   * Sum work_tokens and stored_tokens over the SAME observations — only rows
   * carrying BOTH values. Summing them independently would divide totals
   * describing different populations and yield a meaningless ratio.
   */
  sumPairedTokens(): { work: number; stored: number; paired: number } {
    return this.db
      .query(
        `SELECT COALESCE(SUM(work_tokens), 0)   AS work,
                COALESCE(SUM(stored_tokens), 0) AS stored,
                COUNT(*)                        AS paired
         FROM observations
         WHERE work_tokens IS NOT NULL AND stored_tokens IS NOT NULL`,
      )
      .get() as { work: number; stored: number; paired: number };
  }

  close(): void {
    this.db.close();
  }
}
