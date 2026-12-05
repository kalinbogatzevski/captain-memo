import type { OriginAgent } from './origin-agent.ts';

export type ChannelType = 'memory' | 'skill' | 'capability' | 'observation' | 'remote';

export type MemoryType = 'user' | 'feedback' | 'project' | 'reference';

export type ObservationType =
  | 'bugfix' | 'feature' | 'refactor'
  | 'discovery' | 'decision' | 'change'
  | 'theme';   // produced by Local Dreaming — see docs/specs/2026-05-27-local-dreaming-design.md

export type DocType =
  | 'memory_file' | 'skill_section' | 'skill_summary' | 'capability_summary'
  | 'observation' | 'session_summary' | 'mem_md_stub';

export interface Document {
  id: number;
  source_path: string;
  channel: ChannelType;
  project_id: string;
  sha: string;
  mtime_epoch: number;
  last_indexed_epoch: number;
  metadata: Record<string, unknown>;
}

export interface Chunk {
  id: number;
  document_id: number;
  chunk_id: string;          // Stable, exposed externally
  text: string;
  sha: string;
  position: number;
  metadata: Record<string, unknown>;
}

export interface ChunkInput {
  text: string;
  position: number;
  metadata: Record<string, unknown>;
}

export interface Hit {
  doc_id: string;
  source_path: string;
  title: string;
  snippet: string;
  score: number;             // 0-1, RRF-fused
  channel: ChannelType;
  metadata: Record<string, unknown>;
}

export interface SearchOptions {
  query: string;
  top_k?: number;
  channels?: ChannelType[];
  type?: string;
  files?: string[];
  since?: string;
  project?: string;
}

// ─────────────────────────────────────────────────────────────────────
// Plan-2 additions: observation pipeline + injection envelope.
// ─────────────────────────────────────────────────────────────────────

/**
 * Raw event captured by a vendor PostToolUse hook or reconstructed from a
 * local transcript. The worker is responsible for any redaction.
 */
export interface RawObservationEvent {
  session_id: string;
  project_id: string;
  prompt_number: number;       // groups one prompt's events: a 1-based index (transcript readers), a hash of turn_id / prompt_id (hooks), 0 when unknown
  tool_name: string;
  tool_input_summary: string;  // ≤ 2000 chars; truncate at hook before send
  tool_result_summary: string; // ≤ 2000 chars
  files_read: string[];
  files_modified: string[];
  ts_epoch: number;            // hook capture time, seconds
  /** Git branch at capture cwd, or null when not in a git repo. */
  branch?: string | null;
  /** Origin of the observation: "post-tool-use" (default), "pre-compact", etc. */
  source?: string;
  /** Originating AI agent (claude-code | codex | cursor | gemini | opencode |
   *  vibe | vscode | jetbrains | unknown), detected at capture time from env
   *  signals. Optional + best-effort: absent on pre-C1 hooks. */
  origin_agent?: OriginAgent;
}

/**
 * Final-form Observation produced by the Haiku summarizer from a window
 * of RawObservationEvent rows. Stored in `observations` table and chunked
 * via chunkObservation() for vector indexing.
 */
export interface Observation {
  id: number;                  // SQLite rowid; populated post-insert
  session_id: string;
  project_id: string;
  prompt_number: number;
  type: ObservationType;
  title: string;
  narrative: string;
  facts: string[];
  concepts: string[];
  files_read: string[];
  files_modified: string[];
  created_at_epoch: number;
  /** Git branch active when the observation was captured, or null. */
  branch: string | null;
  /** Originating AI agent that authored this observation, or null for rows
   *  captured before C1 (vendor provenance) or by a hook that sent no signal.
   *  Surfaced as 'unknown' in result metadata when null. Mirrors the fleet's
   *  origin_peer, but at the agent layer. */
  origin_agent: OriginAgent | null;
  /** Total tokens the summarizer spent producing this observation (input + output).
   *  Null for pre-v0.1.6 captures and migrated observations without a token record. */
  work_tokens: number | null;
  /** Token count of the observation's rendered chunk text — the cost paid in
   *  the corpus to store it. Populated at index time; null until then and for
   *  observations indexed before v0.1.9. */
  stored_tokens: number | null;
  /** DEPRECATED (pre-v5). Total retrievals before the provenance split. Kept
   *  in the type so consumers compiled against older schemas don't break, but
   *  the worker no longer increments it. New code should consult from_auto +
   *  from_search + from_drill instead. */
  retrieval_count: number;
  /** DEPRECATED (pre-v5). Mirror of last_surfaced_at preserved for compat. */
  last_retrieved_at: number | null;
  /** Times surfaced by the UserPromptSubmit hook (auto-injection into context). */
  from_auto: number;
  /** Times surfaced by an explicit /search/* call (slash skill, MCP tool). */
  from_search: number;
  /** Times the full content was fetched via /get_full — strongest "actually
   *  used" signal: the caller asked for the body, not just the snippet. */
  from_drill: number;
  /** Epoch seconds of the most recent bump from any source, or null. */
  last_surfaced_at: number | null;
  /** Source of the most recent bump (auto/search/drill), or null for rows whose
   *  last surfacing predates v7 (the source wasn't recorded then). */
  last_surfaced_source: RetrievalSource | null;
  /** v6 Dreaming scaffold — TRUE when this observation has been folded into
   *  a theme and should be skipped by the default search path. Reversible
   *  via UPDATE archived = 0. */
  archived: boolean;
  /** id of the theme observation this row was archived into, or null. */
  archived_into_theme_id: number | null;
  /** JSON-encoded array of member observation ids — populated only when
   *  type='theme'. NULL on every non-theme row. */
  theme_member_ids: number[] | null;
  /** v8 Tide lifecycle (A7). DSR stability in days — resistance to forgetting;
   *  only ever increases, only on recall. NULL ⇒ use the channel S0 default at
   *  read time. Written only on the writer inside bumpRetrieval when Tide is on. */
  stability_days: number | null;
  /** v8 Tide lifecycle tier. Separate from the v6 `archived` dedup flag; stays
   *  'active' until Phase 2 enables auto transitions (dormant/archived). */
  tide_state: 'active' | 'dormant' | 'archived';
  /** Epoch seconds of the last tide_state change, or null. Audit + hysteresis. */
  tide_state_changed_at: number | null;
  /** TRUE for a pinned/directive observation that must never ebb (anchored). */
  is_anchored: boolean;
  /** id of the newer observation that supersedes this one (P3); NULL = live. */
  superseded_by: number | null;
}

/** Default retrieval-provenance + Dreaming-scaffold fields for an observation
 *  that has never been surfaced and isn't archived/themed — the correct initial
 *  state for a freshly-migrated row or a test fixture. Mirrors the DB column
 *  defaults in observations-store.ts (from_* DEFAULT 0, archived = 0). Spread
 *  into a full Observation; `satisfies` keeps it in sync if the type grows. */
export const UNSURFACED_OBSERVATION_FIELDS = {
  retrieval_count: 0,
  last_retrieved_at: null,
  from_auto: 0,
  from_search: 0,
  from_drill: 0,
  last_surfaced_at: null,
  last_surfaced_source: null,
  archived: false,
  archived_into_theme_id: null,
  theme_member_ids: null,
  stability_days: null,
  tide_state: 'active',
  tide_state_changed_at: null,
  is_anchored: false,
  superseded_by: null,
} satisfies Partial<Observation>;

/** Provenance tag for a retrieval bump.
 *  - 'auto'   → bumped by /inject/context (UserPromptSubmit hook)
 *  - 'search' → bumped by /search/all|memory|skill|observations
 *  - 'drill'  → bumped by /get_full
 */
export type RetrievalSource = 'auto' | 'search' | 'drill';

/** Status enum for the observation_queue rows. */
export type ObservationQueueStatus = 'pending' | 'processing' | 'done' | 'failed';

/** A single hit as it appears inside the <memory-context> envelope. */
export interface EnvelopeHit {
  doc_id: string;
  channel: ChannelType;
  source_path: string;
  title: string;
  snippet: string;
  score: number;
  metadata: Record<string, unknown>;
}

/** Payload returned by /inject/context. */
export interface EnvelopePayload {
  envelope: string;            // The literal <memory-context>…</memory-context> block
  hit_count: number;
  budget_tokens: number;
  used_tokens: number;
  channels_searched: ChannelType[];
  degradation_flags: string[]; // e.g. "embedder=voyage-4-nano:keyword-fallback=true"
  elapsed_ms: number;
}
