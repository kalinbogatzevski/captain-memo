import { join, dirname, basename } from 'path';
import { homedir } from 'os';
import { statSync, readdirSync, chmodSync, existsSync, unlinkSync, readFileSync } from 'node:fs';
import { detectBranchSyncCached } from './branch.ts';
import { z } from 'zod';
import { MetaStore } from './meta.ts';
import { Embedder } from './embedder.ts';
import { embedderMaxTokens } from '../shared/embedder-limits.ts';
import { loadWorkerEnv } from '../shared/worker-env.ts';
import { markTransition, clearTransition } from '../shared/worker-transition.ts';
import { ensureExtensionCapableSqlite } from '../shared/sqlite-extensions.ts';
import { resolveSummarizerProviders } from '../shared/summarizer-provider.ts';
import { loadGatewayConfig, verifyBearer, guardGatewaySession } from '../shared/gateway-tokens.ts';
import { dispatchTool, TOOLS } from '../mcp-server.ts';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { VectorStore, cosineFromL2, INCREMENTAL_VACUUM_MAX_PAGES, INCREMENTAL_VACUUM_RESERVE_PAGES } from './vector-store.ts';
import { HybridSearcher } from './search.ts';
import { IngestPipeline, isUnembeddableChunk } from './ingest.ts';
import { writeMemory, isMemoryTargetDir, isFileStem, type WriteMemoryDeps, type RememberInput } from './memory-writer.ts';
import { discoverMemoryGlobs } from '../shared/ai-memory-sources.ts';
import { FileWatcher } from './watcher.ts';
import { discoverSkillGlobs, resolveSkillWatchSetting } from '../shared/ai-skill-sources.ts';
import { discoverCapabilityGlobs, resolveCapabilityWatchSetting } from '../shared/ai-capability-sources.ts';
import { ObservationQueue } from './observation-queue.ts';
import { ObservationsStore } from './observations-store.ts';
import { forgetWindowError, FORGET_KV, readForgetPending, queueForgetIds, clearForgetPendingIfEmpty, type ForgetCounts } from './forget-window.ts';
import type { RecallQuery, RecallView, RecallSort } from './observations-store.ts';
import { loadTideConfig, computeBuoyancy, tideMultiplier } from './tide.ts';
import { runTideSweepSlice } from './tide-sweep.ts';
import { runIvfSweepSlice } from './ivf-sweep.ts';
import { loadIvfConfig, defaultSample, observationGroups, nextSweepDelayMs } from './ivf.ts';
import { loadQmConfig } from './qm.ts';
import { loadPromotionConfig } from './promotion-config.ts';
import { runPromotionSlice, type PromotionDeps } from './promotion.ts';
import { buildPromotionJudge } from './promotion-judge.ts';
import { runQmDedupSlice } from './quartermaster.ts';
import { findSemanticGroups } from './semantic-candidates.ts';
import { findThemeClusters } from './theme-cluster.ts';
import { buildThemeJudge } from './theme-judge.ts';
import { runThemePass } from './theme-pass.ts';
import { loadDreamInputs, pairKey } from '../dreaming/load.ts';
import { coRetrievalSimilarity } from '../dreaming/distance.ts';
import { isIdle, blockingSignals, resumeWatch, quietSeconds } from './idle.ts';
import { runQmSupersedeSlice, applySupersedeDemotion } from './supersede.ts';
import { setWorkNote, inheritDeclaredIntent, leaseSeconds, listLocalActive, clearWorkNote, decorateStaleness, overlapsAgainst, topicOverlapsAgainst, groupTopicContention, repoOverlapsAgainst, groupRepoContention, repoActiveHolders, guardContested, wholeRepo, pidAlive, setWorkOverride, getWorkOverride, getWorkNote, isStale, type SetWorkNoteInput, type GuardHolder } from './work-notes.ts';
import { resolveRepoClaim } from './repo-claim.ts';
import { warmWorknoteVecs, semanticOverlapPass, hasIntent, SEMANTIC_ENABLED, semanticStatus } from './worknote-semantic.ts';
import { addHomework, listHomework, claimHomework, unclaimHomework, doneHomework, parseDue } from './homework.ts';
import { whatsNew } from '../shared/whats-new.ts';
import { centroid } from '../shared/vector-math.ts';
import { PendingEmbedQueue, embedIsolating, isPerInputEmbedError, shouldParkAfterTimeouts, PENDING_EMBED_MAX_ATTEMPTS } from './pending-embed-queue.ts';
import { startEmbedderProbe } from './embedder-probe.ts';
import { chunkObservation } from './chunkers/observation.ts';
import { splitForEmbed } from './chunkers/safe-split.ts';
import { EmbedderInputTooLarge, EmbedderPaused, assertUsableEmbeddings } from './embedder.ts';
import { sweepOrphanVectors, removeNonMarkdownMemoryDocuments, ORPHAN_SWEEP_PAUSE_MS } from './maintenance.ts';
import { newChunkId } from '../shared/id.ts';
import { sha256Hex } from '../shared/sha.ts';
import { ORIGIN_AGENTS, UNKNOWN_ORIGIN_AGENT } from '../shared/origin-agent.ts';
import type { RawObservationEvent, ObservationType, Observation } from '../shared/types.ts';
import type { Hit } from '../shared/types.ts';
import {
  DATA_DIR,
  META_DB_PATH,
  VECTOR_DB_DIR,
  DEFAULT_WORKER_PORT,
  DEFAULT_VOYAGE_ENDPOINT,
  QUEUE_DB_PATH,
  OBSERVATIONS_DB_PATH,
  PENDING_EMBED_DB_PATH,
  ENV_ANTHROPIC_API_KEY,
  ENV_SUMMARIZER_PROVIDER,
  DEFAULT_SUMMARIZER_PROVIDER,
  type SummarizerProvider,
  ENV_OPENAI_ENDPOINT,
  ENV_OPENAI_API_KEY,
  ENV_SUMMARIZER_MODEL,
  ENV_SUMMARIZER_FALLBACKS,
  DEFAULT_SUMMARIZER_MODEL,
  DEFAULT_CODEX_MODEL,
  DEFAULT_CODEX_FALLBACKS,
  DEFAULT_CLAUDE_CODE_MODEL,
  DEFAULT_CLAUDE_CODE_FALLBACKS,
  DEFAULT_AGY_MODEL,
  DEFAULT_AGY_FALLBACKS,
  DEFAULT_SUMMARIZER_FALLBACKS,
  ENV_HOOK_BUDGET_TOKENS,
  DEFAULT_HOOK_BUDGET_TOKENS,
  ENV_OBSERVATION_BATCH_SIZE,
  ENV_OBSERVATION_TICK_MS,
  DEFAULT_OBSERVATION_BATCH_SIZE,
  DEFAULT_OBSERVATION_TICK_MS,
  ENV_REMEMBER_DIR,
  DEFAULT_REMEMBER_DIR,
  ENV_REMEMBER_DEDUP_THRESHOLD,
  DEFAULT_REMEMBER_DEDUP_THRESHOLD,
} from '../shared/paths.ts';
import { writeRecallAuditLine } from './recall-audit.ts';
import { createProjectAliasesCache, filterHitsToProject, resolveRecallScope } from './recall-scope.ts';
import { resolveRankConfig, type RankConfig } from './search-config.ts';
import { applyTemporalRerank } from './temporal-intent.ts';
import { getDreamStats } from './dream-stats.ts';
import { Summarizer, type SummarizerTransport } from './summarizer.ts';
import { classifySummarizeFailure, computeBackoffMs, isAuthShapedFailure, stallBackoffMs } from './summarizer-backoff.ts';
import { findDedupGroupsByCluster } from './dedup-candidates.ts';
import { CaptureState } from './capture/state.ts';
import { createCodexSource } from './capture/codex-source.ts';
import { createAgySource } from './capture/agy-source.ts';
import { createGeminiSource } from './capture/gemini-source.ts';
import { createKimiSource } from './capture/kimi-source.ts';
import { createOpencodeSource } from './capture/opencode-source.ts';
import { createVibeSource } from './capture/vibe-source.ts';
import { runCaptureTick, redactEvent, createTickGate } from './capture/driver.ts';
import { createWorkerMetrics, recordEmbed, recordIndexResult } from './metrics.ts';
import { computeEfficiency } from './efficiency.ts';
import { countTokens } from '../shared/tokens.ts';
import { looksLikeCredential, redactSecrets } from '../shared/redact-secrets.ts';
import { VERSION } from '../shared/version.ts';
import { EDITION } from '../shared/edition.ts';
import { withAuthReport, bootWorkerAuthGate } from '../shared/worker-auth.ts';
import { InjectLatencyRing, recordInjectOutcome } from './inject-latency.ts';

// Recursive directory size in bytes. Returns 0 for missing dirs (fail-open
// for /stats — better an under-counted disk number than a 500 response).
// Symlinks are not followed (would risk loops + unrelated tree size).
function dirSizeBytes(dir: string): number {
  let total = 0;
  try {
    for (const name of readdirSync(dir)) {
      try {
        const path = join(dir, name);
        const st = statSync(path);
        if (st.isDirectory()) total += dirSizeBytes(path);
        else if (st.isFile()) total += st.size;
      } catch { /* skip files that vanished mid-walk */ }
    }
  } catch { /* dir missing or unreadable */ }
  return total;
}

// Route a retrieval-tracking bump to either an injected sink (reader mode forwards
// bumps to the writer) or the local store (normal mode). No-ops on empty ids.
// Exported so it can be unit-tested without booting a worker.
export function applyBump(
  ids: number[],
  source: import('../shared/types.ts').RetrievalSource,
  sink: ((ids: number[], source: import('../shared/types.ts').RetrievalSource) => void) | undefined,
  store: { bumpRetrieval: (ids: number[], source: import('../shared/types.ts').RetrievalSource) => void } | undefined,
): void {
  if (ids.length === 0) return;
  if (sink) { try { sink(ids, source); } catch (e) { console.error('[retrieval-tracking] sink failed:', (e as Error).message); } return; }
  if (!store) return;
  try { store.bumpRetrieval(ids, source); } catch (e) { console.error('[retrieval-tracking] bump failed:', (e as Error).message); }
}

export interface SummarizerResult {
  type: ObservationType;
  title: string;
  narrative: string;
  facts: string[];
  concepts: string[];
  /** Token usage from the summarizer call — available when the transport exposes it. */
  usage?: { input_tokens: number; output_tokens: number };
}

export interface WorkerOptions {
  port: number;
  projectId: string;
  metaDbPath: string;
  embedderEndpoint: string;
  embedderModel: string;
  embedderApiKey?: string;
  embedderApiFormat?: 'openai' | 'aelita';
  embedderMaxInputTokens?: number;
  vectorDbPath: string;
  embeddingDimension: number;
  skipEmbed?: boolean;
  watchPaths?: string[];
  watchChannel?: 'memory' | 'skill' | 'capability';
  /** Multiple file channels can be synchronized by one worker. The legacy
   * watchPaths/watchChannel pair remains supported for embedded callers. */
  watchSources?: Array<{ paths: string[]; channel: 'memory' | 'skill' | 'capability' }>;
  observationQueueDbPath?: string;
  observationsDbPath?: string;
  pendingEmbedDbPath?: string;
  /** Override for the gateway.json path — defaults to env/home-derived. Test isolation point. */
  gatewayConfigPath?: string;
  summarize?: (events: RawObservationEvent[]) => Promise<SummarizerResult>;
  /** Raw model-fallback transport (from Summarizer.getTransport()). Surfaced so the
   *  /remember writer can drive frontmatter/merge fills directly — distinct from the
   *  observation-shaped `summarize` above. Absent ⇒ writeMemory uses deterministic fallback. */
  summarizerTransport?: SummarizerTransport;
  /** The provider actually SELECTED by the boot probe walk. With an ordered chain the head of
   *  CAPTAIN_MEMO_SUMMARIZER_PROVIDER is only a preference, so re-resolving the env var is no longer
   *  ground truth for "which one is running?" — that is why this is threaded through instead. */
  summarizerProvider?: SummarizerProvider;
  /** Providers ahead of the winner that could not start, with the reason. Surfaced by doctor so a
   *  silent demotion ("I thought codex was summarizing") is visible without reading worker.log. */
  summarizerSkips?: Array<{ provider: string; reason: string }>;
  /**
   * RUNTIME failover seam: re-walk the configured provider chain, skipping `exclude`, and return a
   * freshly built summarizer — or `null` when the chain is exhausted.
   *
   * The WALK is passed, not another transport: boot already resolved the chain, the models each
   * provider needs and the credentials, and none of that belongs in the worker. `summarize` /
   * `summarizerTransport` above stay the BOOT result, so a caller that never sets this (every test,
   * every embedded use) behaves exactly as before — no failover, boot pick for the whole lifetime.
   */
  rebuildSummarizer?: (exclude: SummarizerProvider[]) => Promise<{
    summarize: (events: RawObservationEvent[]) => Promise<SummarizerResult>;
    transport: SummarizerTransport;
    provider: SummarizerProvider;
    /** Providers passed over during THIS walk (not on PATH, no token…) — appended to the
     *  skipped list doctor prints, so a failover's collateral is visible too. */
    skips: Array<{ provider: string; reason: string }>;
  } | null>;
  /** Live co-session count, for the idle gate that guards the semantic pass. Supplied by the
   *  caller that owns the session manager (the federation layer); absent ⇒ 0, which is correct
   *  for a worker that cannot spawn co-sessions in the first place. */
  activeSessionCount?: () => number;
  observationTickMs?: number;
  /** How often a worker with no summarizer re-walks the provider chain (default 10 min). A test seam. */
  summarizerReprobeMs?: number;
  /** pending_embed retry tick (default 60 s). Tests shorten it. */
  pendingEmbedTickMs?: number;
  observationBatchSize?: number;
  hookBudgetTokens?: number;
  /** Engine-thread mode: build stores + handler but do NOT bind an HTTP port.
   *  The caller (engine.ts) wires `handler` to the thread channel instead. */
  noServe?: boolean;
  /** Read-only reader mode: suppress ALL write machinery (watcher, ingest, ticks,
   *  backfill, queue/pending stores) and open corpus stores read-only. */
  readOnly?: boolean;
  /** When set, retrieval-tracking bumps are handed to this sink instead of being
   *  written locally — readers forward them to the writer. */
  onRetrievalBump?: (ids: number[], source: import('../shared/types.ts').RetrievalSource) => void;
}

export interface WorkerHandle {
  port: number;
  stop: () => Promise<void>;
  /** The live observations store, or undefined when the worker runs without
   *  observations. Exposed for tests and in-process introspection (e.g. to
   *  archive a row and assert the search post-filter drops it). */
  store?: ObservationsStore;
  /** The request handler — exposed so the engine thread can serve it over the channel. */
  handler?: (req: Request) => Promise<Response>;
  /** Apply a retrieval bump that arrived outside the request path (engine.ts: a reader's search relayed
   *  to the writer) AND invalidate /stats — a bare store.bumpRetrieval left the cached recall totals
   *  serving the pre-bump counts. Present exactly when `store` is. */
  bumpRetrieval?: (ids: number[], source: import('../shared/types.ts').RetrievalSource) => void;
  /** This engine's embedder counters. Present in engine-thread (noServe) mode only: a reader engine reports them
   *  to the thread that serves /stats, since its query embeds are not in the writer's. */
  embedUsage?: () => import('./embedder.ts').EmbedUsage;
}

const SearchRequestSchema = z.object({
  query: z.string(),
  top_k: z.number().int().positive().max(50).default(5),
  channels: z.array(z.enum(['memory', 'skill', 'capability', 'observation'])).optional(),
  rank_profile: z.enum(['legacy', 'v2']).optional(),
});

const MemorySearchSchema = z.object({
  query: z.string(),
  type: z.enum(['user', 'feedback', 'project', 'reference']).optional(),
  project: z.string().optional(),
  top_k: z.number().int().positive().max(50).default(5),
  rank_profile: z.enum(['legacy', 'v2']).optional(),
});

const SkillSearchSchema = z.object({
  query: z.string(),
  skill_id: z.string().optional(),
  top_k: z.number().int().positive().max(50).default(3),
  rank_profile: z.enum(['legacy', 'v2']).optional(),
});

const RecommendSkillsSchema = z.object({
  task: z.string().min(1),
  top_k: z.number().int().positive().max(20).default(5),
  source_agent: z.string().optional(),
});

const ListSkillsSchema = z.object({
  limit: z.number().int().positive().max(500).default(100),
  source_agent: z.string().min(1).optional(),
});

const RecommendCapabilitiesSchema = z.object({
  task: z.string().min(1),
  top_k: z.number().int().positive().max(20).default(5),
  source_agent: z.string().optional(),
  provider: z.string().optional(),
});

const ListCapabilitiesSchema = z.object({
  limit: z.number().int().positive().max(500).default(100),
  source_agent: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
});

const GetCapabilitySchema = z.object({
  capability_ref: z.string().min(1).optional(),
  doc_id: z.string().min(1).optional(),
}).refine(value => value.capability_ref || value.doc_id, 'capability_ref or doc_id is required');

const ObservationSearchSchema = z.object({
  query: z.string(),
  type: z.enum(['bugfix', 'feature', 'refactor', 'discovery', 'decision', 'change']).optional(),
  files: z.array(z.string()).optional(),
  since: z.string().optional(),
  project: z.string().optional(),
  top_k: z.number().int().positive().max(50).default(5),
  rank_profile: z.enum(['legacy', 'v2']).optional(),
});

const GetFullSchema = z.object({ doc_id: z.string() });
const ReindexSchema = z.object({
  channel: z.enum(['memory', 'skill', 'capability', 'observation', 'all']).default('all'),
  force: z.boolean().default(false),
});

const ObservationEnqueueSchema = z.object({
  session_id: z.string().min(1),
  project_id: z.string().min(1),
  prompt_number: z.number().int().nonnegative(),
  tool_name: z.string().min(1),
  tool_input_summary: z.string().max(2000),
  tool_result_summary: z.string().max(2000),
  files_read: z.array(z.string()).default([]),
  files_modified: z.array(z.string()).default([]),
  ts_epoch: z.number().int(),
  branch: z.string().nullable().optional(),
  // Vendor provenance: which AI agent captured this event. Optional + closed
  // enum; `.catch(undefined)` means an absent OR non-conforming value (wrong
  // type, unrecognized string, null, etc.) both resolve to undefined here, so
  // the field is simply omitted from the enqueued payload rather than 400ing
  // the whole request. Downstream (the chunker) renders that as 'unknown'.
  origin_agent: z.enum([...ORIGIN_AGENTS]).optional().catch(undefined),
  source: z.string().optional(),
});

const ObservationFlushSchema = z.object({
  session_id: z.string().optional(),
  max: z.number().int().positive().max(500).default(100),
});

const PendingEmbedRetrySchema = z.object({
  max: z.number().int().positive().max(500).default(50),
});

const RestoreSchema = z.object({
  id: z.number().int().positive(),
});

const RememberSchema = z.object({
  body: z.string().min(1),
  type: z.string().min(1).refine(isFileStem, 'no path separator'),
  name: z.string().optional(),
  description: z.string().optional(),
  slug: z.string().refine(isFileStem, 'no path separator').optional(),
  cwd: z.string().optional(),
  sourceObservationId: z.number().int().positive().optional(),
  targetDirOverride: z.string().optional(),
});

/** One promotion slice. `mode` is per-request so a shadow pass never depends on the worker's env
 *  being flipped — and so a shadow run can never be mistaken for arming the live job. */
const PromoteSliceSchema = z.object({
  mode: z.enum(['shadow', 'on']).default('shadow'),
  /** Re-judge rows the shadow ledger ALREADY holds, instead of taking the next unjudged batch.
   *  The only way to compare two prompts on identical input. Overwrites those ledger rows — snapshot
   *  first. Shadow-only by construction: it never touches promoted_at or promotion_declines. */
  re_judge: z.boolean().default(false),
  limit: z.number().int().positive().max(100).default(20),
  min_recall: z.number().int().nonnegative().default(1),
});

/** Exactly one of doc_id / path — never both, never neither. `doc_id` is what search prints and what
 *  a user actually holds; `path` is the unambiguous escape hatch when two files share a basename. */
const ForgetSchema = z.object({
  doc_id: z.string().min(1).optional(),
  path: z.string().min(1).optional(),
  dry_run: z.boolean().optional().default(false),
}).refine((d) => (d.doc_id === undefined) !== (d.path === undefined), {
  message: 'provide exactly one of doc_id or path',
});

/** A time window (epoch seconds, EVENT time) instead of a memory file: everything this machine recorded in it. The limits
 *  (since < until, not in the future, at most 7 days back) are forgetWindowError's. */
const ForgetWindowSchema = z.object({
  since: z.number().int(),
  until: z.number().int(),
  dry_run: z.boolean().optional().default(false),
}).strict();

const InjectContextSchema = z.object({
  prompt: z.string(),
  top_k: z.number().int().positive().max(50).default(5),
  channels: z.array(z.enum(['memory', 'skill', 'observation'])).optional(),
  budget_tokens: z.number().int().positive().max(20_000).optional(),
  session_id: z.string().optional(),
  project_id: z.string().optional(),
  /** The session's working directory; with CAPTAIN_MEMO_RECALL_SCOPE=project it scopes the hits (recall-scope.ts). */
  cwd: z.string().optional(),
  rank_profile: z.enum(['legacy', 'v2']).optional(),
});

// A paired device's MCP body cap. The SDK default is 4 MiB, and one ~4 MiB tools/call with ~400k keys stalled the event
// loop 4-6 s (sdk 1.31.0/1.32.1, measured 2026-10-21); 1 MiB cuts that ~4x. Largest stored memory body here: 63.5 KB of
// 3 102 files (2026-11-23), so a remember is ~16x under it even JSON-escaped.
const MCP_MAX_REQUEST_BODY_BYTES = 1024 * 1024;
const SHORT_PROMPT_THRESHOLD = 10;
const NO_OP_TOKENS = new Set(['ok', 'continue', 'yes', 'go', 'next', 'sure']);

/** Tighten the on-disk permissions of a secret-bearing path (the meta DB now persists the E2E private
 *  scalars; DATA_DIR contains it). Best-effort: a chmod failure (e.g. an unsupported platform, or a
 *  non-owner running) must NEVER crash boot — we just warn. Skipped silently when the path is absent. */
function chmodSecret(path: string, mode: number): void {
  try {
    if (!existsSync(path)) return;
    chmodSync(path, mode);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[worker] WARN: could not chmod ' + path + ' to ' + mode.toString(8) + ' (' + msg + ') — secret may be world-readable');
  }
}

export async function startWorker(opts: WorkerOptions): Promise<WorkerHandle> {
  const scopedProjectAliases = createProjectAliasesCache();
  // Worker boot time — surfaced via /stats so the dashboard can show liveness + uptime.
  const workerStartedAtEpoch = Math.floor(Date.now() / 1000);
  const meta = new MetaStore(opts.metaDbPath, { readonly: !!opts.readOnly });
  // Tighten the meta DB to owner-only (0600). It lands 0644 under the default umask; the corpus is
  // private memory, so harden it. Best-effort (never crashes boot). A read-only handle still
  // tightens what it opened.
  chmodSecret(opts.metaDbPath, 0o600);

  // Boot-time hint when the corpus still carries pre-v0.1.8 observation
  // chunks. The worker keeps serving search just fine — the old per-fact
  // shape is still queryable — but disk + recall improve materially after
  // an upgrade, so surface the one command that fixes it.
  // The count is a json_extract full scan of chunks: 2.4-4.5 s on the 228k-chunk dev store (measured 2026-09-30),
  // blocking every boot although no current chunker emits the legacy shape, so once zero it stays zero. Remember
  // the zero; readers skip it (the writer prints the notice).
  const LEGACY_CLEAR_KEY = 'boot:legacy_obs_chunks_clear';
  const legacyChunks = opts.readOnly || meta.getKv(LEGACY_CLEAR_KEY) === '1' ? 0 : meta.countLegacyObservationChunks();
  if (legacyChunks === 0 && !opts.readOnly) meta.setKv(LEGACY_CLEAR_KEY, '1');
  if (legacyChunks > 0) {
    console.error(
      `[worker] notice: ${legacyChunks.toLocaleString('en-US')} observation chunks ` +
      `are on the pre-v0.1.8 per-fact shape. Run \`captain-memo upgrade\` to ` +
      `re-chunk (1 chunk per obs, structural [type] prefix) and reclaim disk.`,
    );
  }
  // The knobs are optional: unset keeps the defaults in embedder.ts, which carry the numbers they were chosen from.
  const embedTimeoutEnv = Number(process.env.CAPTAIN_MEMO_EMBEDDER_TIMEOUT_MS);
  const wasteLimitEnv = process.env.CAPTAIN_MEMO_EMBEDDER_WASTE_LIMIT_TOKENS;
  const interactiveBudgetEnv = process.env.CAPTAIN_MEMO_EMBEDDER_INTERACTIVE_BUDGET_TOKENS;
  const embedder = new Embedder({
    endpoint: opts.embedderEndpoint,
    model: opts.embedderModel,
    ...(opts.embedderApiKey !== undefined && { apiKey: opts.embedderApiKey }),
    ...(opts.embedderApiFormat !== undefined && { apiFormat: opts.embedderApiFormat }),
    maxInputTokens: opts.embedderMaxInputTokens ?? embedderMaxTokens(opts.embedderModel),
    ...(embedTimeoutEnv > 0 && { patientTimeoutMs: embedTimeoutEnv }),
    ...(wasteLimitEnv?.trim() && Number.isFinite(Number(wasteLimitEnv)) && Number(wasteLimitEnv) >= 0 && { wasteLimitTokens: Number(wasteLimitEnv) }),
    ...(interactiveBudgetEnv?.trim() && Number.isFinite(Number(interactiveBudgetEnv)) && Number(interactiveBudgetEnv) >= 0 && { interactiveBudgetTokens: Number(interactiveBudgetEnv) }),
  });
  // A search swallows an embed error and answers from keywords, so while this engine's embedder is held back (the waste
  // pause or the interactive budget) the response says so in degradation_flags, which the MCP tools hand to the AI
  // unchanged (JSON.stringify of the body). A healthy engine adds nothing, so the usual response keeps its shape.
  const withEmbedderFlags = <T extends Record<string, unknown>>(body: T): T => {
    const extra = embedder.degradationFlags();
    if (extra.length === 0) return body;
    const had = Array.isArray(body.degradation_flags) ? body.degradation_flags as string[] : [];
    return { ...body, degradation_flags: [...had, ...extra] };
  };
  // Said once, by the writer (the readers build the same Embedder): CAPTAIN_MEMO_EMBED_REDACT does nothing for a local
  // endpoint, and the operator should not have to guess which of the two it is.
  if (!opts.readOnly && process.env.CAPTAIN_MEMO_EMBED_REDACT === '1') {
    console.log(embedder.redactsInput
      ? '[worker] CAPTAIN_MEMO_EMBED_REDACT=1: credential-shaped values are redacted from the text sent to the embedder (stored chunks and local search keep the original)'
      : '[worker] CAPTAIN_MEMO_EMBED_REDACT=1 has no effect: the embedder endpoint is on this machine, nothing leaves it');
  }
  const ivfConfig = loadIvfConfig(process.env);
  const vector = new VectorStore({
    dbPath: opts.vectorDbPath,
    dimension: opts.embeddingDimension,
    readonly: !!opts.readOnly,
    ivfConfig,
  });

  const collectionName = `am_${opts.projectId}`;
  await vector.ensureCollection(collectionName);

  // The embedder's actual output dim, measured by the boot probe (retried in the background when the embedder is not up
  // yet). Surfaced in /stats so `doctor` can compare it against the index dim (opts.embeddingDimension) and flag a
  // mismatch — the trap that silently blocks every write. Skipped in keyword-only mode.
  let probedEmbedderDim: number | null = null;
  const embedderProbe = opts.skipEmbed ? null : await startEmbedderProbe({
    embed: (t) => embedder.embed(t), indexDim: opts.embeddingDimension,
    onDim: (d) => { probedEmbedderDim = d; }, log: console.log, error: console.error,
  });

  const getChunk = async (id: string) => {
    const found = meta.getChunkById(id);
    if (!found) return null;
    return {
      id,
      content: found.chunk.text,
      branch: (found.document.metadata as { branch?: string | null }).branch ?? null,
    };
  };

  // Tide (A7) memory-lifecycle re-rank. Inert unless CAPTAIN_MEMO_TIDE_ENABLED=1.
  // Resolves each candidate to its observation row (observation channel only —
  // memory/skill are anchored at ×1.0), batches the buoyancy inputs via the single
  // tideRowsAmong query, multiplies the fused score by the bounded buoyancy factor,
  // and re-sorts. obsStore is referenced lazily — the closure only runs at search
  // time, long after obsStore is constructed below.
  const tideConfig = loadTideConfig(process.env);
  const qmConfig = loadQmConfig(process.env);
  const promotionConfig = loadPromotionConfig(process.env);
  const tideRerankFn = <T extends { id: string; score: number }>(items: T[]): T[] => {
    if (!obsStore || items.length === 0) return items;
    const oidByItem = new Map<T, number>();
    const oids: number[] = [];
    for (const item of items) {
      const lookup = meta.getChunkById(item.id);
      if (!lookup || lookup.document.channel !== 'observation') continue; // anchored ⇒ ×1
      const oid = (lookup.chunk.metadata as { observation_id?: unknown }).observation_id;
      if (typeof oid !== 'number') continue;
      oidByItem.set(item, oid);
      oids.push(oid);
    }
    if (oids.length === 0) return items;
    const rows = obsStore.tideRowsAmong(oids);
    const now = Math.floor(Date.now() / 1000);
    const rescored = items.map(item => {
      const oid = oidByItem.get(item);
      if (oid === undefined) return item;            // non-observation ⇒ unchanged (×1)
      const row = rows.get(oid);
      if (!row) return item;
      const mult = tideMultiplier(computeBuoyancy(row, now, tideConfig), tideConfig);
      return { ...item, score: item.score * mult };
    });
    rescored.sort((a, b) => b.score - a.score);
    return rescored;
  };

  const searcher = new HybridSearcher({
    vectorSearch: async (embedding, topK) => {
      if (opts.skipEmbed || embedding.length === 0) return [];
      const results = await vector.query(collectionName, embedding, topK);
      return results.map(r => ({ id: r.id, distance: r.distance }));
    },
    keywordSearch: async (query, topK) => meta.searchKeyword(query, topK),
    getChunk,
    ...(tideConfig.enabled ? { tideRerank: tideRerankFn } : {}),
  });

  const effectiveMaxInputTokens = opts.embedderMaxInputTokens ?? embedderMaxTokens(opts.embedderModel);
  const metrics = createWorkerMetrics();

  // Single timed wrapper around embedder.embed() for the indexing paths.
  // Token counting here is cheap relative to the embed call it wraps and
  // runs off the /stats hot path.
  async function timedEmbed(texts: string[]): Promise<number[][]> {
    const t0 = performance.now();
    try {
      return assertUsableEmbeddings(await embedder.embed(texts, 'document', { source: 'ingest', patient: true }));
    } finally {
      const ms = performance.now() - t0;
      const tokens = texts.reduce((n, t) => n + countTokens(t), 0);
      recordEmbed(metrics, tokens, ms);
    }
  }

  // Built before the IngestPipeline, which queues failed embeds into it.
  const pendingEmbed = !opts.readOnly && opts.pendingEmbedDbPath
    ? new PendingEmbedQueue(opts.pendingEmbedDbPath)
    : null;

  const ingest = new IngestPipeline({
    meta,
    maxInputTokens: effectiveMaxInputTokens,
    onIndexResult: (result) => recordIndexResult(metrics, result),
    // An embed failure queues the chunks for retry (processPendingEmbed). It used to return zero
    // vectors, silently: 538 were stored that way and the unchanged sha kept them until the file changed.
    ...(pendingEmbed && { pendingEmbed }),
    embedder: {
      embed: async (texts) => {
        if (opts.skipEmbed) {
          return texts.map(() => new Array(opts.embeddingDimension).fill(0));
        }
        return await timedEmbed(texts);
      },
    },
    vector,
    collectionName,
    projectId: opts.projectId,
  });

  const expandWatchPaths = async (patterns: string[]): Promise<string[]> => {
    const out: string[] = [];
    for (const pattern of patterns) {
      // Bun.Glob.scan() does not yield a literal absolute file path. Capability
      // discovery intentionally returns exact paths for Claude's ACTIVE plugin
      // inventory, so admit those directly instead of broad-scanning its cache.
      if (![...pattern].some(char => '*?[]{}'.includes(char)) && existsSync(pattern)) {
        out.push(pattern);
        continue;
      }
      const glob = new Bun.Glob(pattern);
      // dot:true — repo-level rules live in HIDDEN dirs (.claude/, .github/, .cursor/).
      // Without it `~/projects/*/.claude/CLAUDE.md` silently matches ZERO files.
      for await (const file of glob.scan({ absolute: true, onlyFiles: true, dot: true })) {
        out.push(file);
      }
    }
    return out;
  };

  // Indexing status — exposed via /stats so users (and `captain-memo doctor`)
  // can see initial-pass progress instead of "worker not responding".
  type IndexingStatus = 'idle' | 'indexing' | 'ready' | 'error';
  const indexingState: {
    status: IndexingStatus;
    total: number;
    done: number;
    errors: number;
    started_at_epoch: number;
    finished_at_epoch: number;
    last_error: string | null;
  } = {
    status: 'idle', total: 0, done: 0, errors: 0,
    started_at_epoch: 0, finished_at_epoch: 0, last_error: null,
  };

  // Paths the writer engine just wrote itself (e.g. POST /remember). chokidar still
  // fires add/change for our own write; we drop the first event per path so we don't
  // re-run indexFile on a file we already indexed in-process. SHA-idempotent anyway,
  // but this avoids a redundant embed+upsert. Single-shot: consumed on first hit.
  const selfWrites = new Set<string>();
  const registerSelfWrite = (absPath: string): void => { selfWrites.add(absPath); };

  // Semantic-dedup query for the writer engine, shared by POST /remember and the
  // promotion timer. Cosine over the memory channel, scoped to `dir` by source_path
  // prefix; distance → similarity so the score compares against dedupThreshold.
  const searchMemory: WriteMemoryDeps['searchMemory'] = async (queryEmbedding, dir, k) => {
    if (opts.skipEmbed || queryEmbedding.length === 0) return [];
    const raw = await vector.query(collectionName, queryEmbedding, Math.max(k * 5, 20));
    const hits: Array<{ source_path: string; score: number; chunk_id: string }> = [];
    for (const r of raw) {
      const lookup = meta.getChunkById(r.id);
      if (!lookup || lookup.document.channel !== 'memory') continue;
      if (!lookup.document.source_path.startsWith(dir)) continue;
      // TRUE COSINE, not `1 - distance` — see cosineFromL2. Converting here rather than re-declaring
      // the table with distance_metric=cosine, which would mean re-inserting all 153,884 vectors and
      // rebuilding the IVF centroids to recover a number already exactly derivable. Safe because this
      // score has exactly ONE consumer: the dedup gate in memory-writer.findUpdateTarget. It is not a
      // search ranking and is not returned by any route.
      hits.push({
        source_path: lookup.document.source_path,
        score: cosineFromL2(r.distance),
        chunk_id: r.id,
      });
      if (hits.length >= k) break;
    }
    return hits;
  };

  const watchSources = opts.watchSources ?? (
    opts.watchPaths && opts.watchPaths.length > 0 && opts.watchChannel
      ? [{ paths: opts.watchPaths, channel: opts.watchChannel }]
      : []
  );
  const watchers: FileWatcher[] = [];
  if (!opts.readOnly && watchSources.length > 0) {

    // Run the initial indexing pass in the background — the HTTP server
    // starts immediately and reports progress via /stats. Watcher attaches
    // after the initial pass so we don't double-index files we just hit.
    indexingState.status = 'indexing';
    indexingState.started_at_epoch = Math.floor(Date.now() / 1000);
    void (async () => {
      try {
        // v0.37.0's live watcher treated exact SKILL.md leaves as a generic
        // .md filter. Remove any companion Markdown rows it imported before
        // attaching the corrected watcher.
        for (const skill of meta.listSkills(100_000)) {
          if (basename(skill.source_path) !== 'SKILL.md') await ingest.deleteFile(skill.source_path);
        }
        const expanded = await Promise.all(watchSources.map(async (source) => ({
          ...source, files: await expandWatchPaths(source.paths),
        })));
        indexingState.total = expanded.reduce((n, source) => n + source.files.length, 0);
        let visited = 0;
        for (const source of expanded) {
          for (const file of source.files) {
            // An unchanged file returns from indexFile before any real await (read, stat, sha, skip), so the pass
            // over ~1,600 memory files ran as one block at boot (~0.5-0.9 s). A turn every 8 files: at 32 the boot pass
            // was a train of ~90 ms blocks (measured 2026-09-30, 1,639 files, dev VM); at 8 that train is gone.
            if (++visited % 8 === 0) await new Promise<void>(r => setImmediate(r));
            try {
              await ingest.indexFile(file, source.channel);
              indexingState.done++;
            } catch (err) {
              indexingState.errors++;
              indexingState.last_error = (err as Error).message;
              console.error(`[ingest] ${file}: ${(err as Error).message}`);
            }
          }
        }
        // Live watcher attaches AFTER initial indexing finishes (so chokidar's
        // own add events don't re-fire indexFile on every file we just wrote).
        for (const source of watchSources) {
          const watcher = new FileWatcher({
            paths: source.paths,
            debounceMs: 500,
            onEvent: async (type, path) => {
              try {
                // Suppress the echo of our own in-process write (POST /remember).
                if (type !== 'unlink' && selfWrites.delete(path)) return;
                if (type === 'unlink') await ingest.deleteFile(path);
                else await ingest.indexFile(path, source.channel);
              } catch (err) {
                console.error(`[watcher] ${type} ${path}: ${(err as Error).message}`);
              }
            },
          });
          await watcher.start();
          watchers.push(watcher);
        }
        indexingState.status = 'ready';
        indexingState.finished_at_epoch = Math.floor(Date.now() / 1000);
        const elapsed = indexingState.finished_at_epoch - indexingState.started_at_epoch;
        console.error(`[worker] initial indexing complete: ${indexingState.done} files (${indexingState.errors} errors) in ${elapsed}s`);
      } catch (err) {
        indexingState.status = 'error';
        indexingState.last_error = (err as Error).message;
        console.error(`[worker] initial indexing failed: ${(err as Error).message}`);
      }
    })();
  } else {
    indexingState.status = 'ready'; // no watch paths configured
  }

  // ─────────────────────────────────────────────────────────────────────
  // Plan-2: observation pipeline (queue → store → vector/meta).
  // ─────────────────────────────────────────────────────────────────────
  const obsQueue = !opts.readOnly && opts.observationQueueDbPath
    ? new ObservationQueue(opts.observationQueueDbPath, { recoverProcessing: true })
    : null;
  const obsStore = opts.observationsDbPath
    ? new ObservationsStore(opts.observationsDbPath, { readonly: !!opts.readOnly, tideConfig })
    : null;

  // One-time stored_tokens backfill. The column is captured at index time, so
  // observations indexed before v0.1.9 have it NULL. Pure CPU — chunk + count
  // tokens, NO embedder calls. Backgrounded so the HTTP server is up
  // immediately; resumable + idempotent (a later boot with nothing missing is
  // a no-op). Batched so a setStoredTokens write never races a live cursor.
  if (!opts.readOnly && obsStore) {
    const missingStored = obsStore.countMissingStoredTokens();
    if (missingStored > 0) {
      const store = obsStore;
      void (async () => {
        console.error(`[worker] stored_tokens backfill: ${missingStored} observations`);
        const BACKFILL_BATCH = 200;
        let done = 0;
        for (;;) {
          const batch = store.listMissingStoredTokens(BACKFILL_BATCH);
          if (batch.length === 0) break;
          await new Promise<void>(r => setImmediate(r));   // one batch per turn: the loop had no await at all
          for (const obs of batch) {
            try {
              const rawChunks = chunkObservation(obs);
              const chunks = rawChunks.length > 0
                ? splitForEmbed(rawChunks, effectiveMaxInputTokens)
                : [];
              const tokens = chunks.reduce((n, c) => n + countTokens(c.text), 0);
              store.setStoredTokens(obs.id, tokens);
              done++;
            } catch (err) {
              console.error(`[worker] stored_tokens backfill failed for obs ${obs.id}:`, (err as Error).message);
              store.setStoredTokens(obs.id, 0);  // mark processed so the loop still terminates
            }
          }
        }
        console.error(`[worker] stored_tokens backfill complete: ${done} observations`);
      })();
    }
  }

  // The summarizer is MUTABLE from here on: a provider that dies mid-lifetime (an OAuth token
  // expiring at hour 30) is demoted and the next entry in the chain takes over — see the demotion
  // block in processBatch. Both start at the boot pick and are null once the chain is exhausted.
  let summarize = opts.summarize ?? null;
  let activeTransport = opts.summarizerTransport ?? null;
  let activeProvider: SummarizerProvider | undefined = opts.summarizerProvider;
  /** Demoted providers, newest last. NEVER re-selected: no cooldown, no health re-check, no
   *  re-promotion. A wedge/flap loop between two half-broken providers is worse than one honest
   *  dead summarizer plus a doctor FAIL, and a restart re-walks the whole chain anyway. */
  const demoted: Array<{ provider: SummarizerProvider; reason: string; at_epoch: number }> = [];
  /** Boot skips + any collected during a failover walk, de-duped by provider (doctor prints these). */
  const summarizerSkips: Array<{ provider: string; reason: string }> = [...(opts.summarizerSkips ?? [])];

  /**
   * STABLE transport handle. Everything downstream (theme judge, promotion judge, /remember's
   * frontmatter generate) captures a transport ONCE — at boot, or per request — so handing them
   * `opts.summarizerTransport` directly would leave them calling the DEAD provider after a
   * failover: green dashboard, dead feature. This one indirection makes every existing consumer
   * follow the swap for free. Undefined when boot built no summarizer, so all the
   * `if (opts.summarizerTransport)` gates keep their original meaning.
   */
  const summarizerTransport: SummarizerTransport | undefined = opts.summarizerTransport
    ? (args) => {
        if (!activeTransport) {
          return Promise.reject(new Error(
            'summarizer unavailable — the provider chain was exhausted at runtime; restart re-walks it',
          ));
        }
        return activeTransport(args);
      }
    : undefined;

  const tickMs = opts.observationTickMs ?? 5000;
  const batchSize = opts.observationBatchSize ?? 20;

  // Summarizer backoff: when the Anthropic API is overloaded/down (HTTP 529/5xx/
  // 429/network), stop hammering it. `summarizerCooldownUntil` gates processBatch so
  // no batch is attempted during the cooldown; `overloadStreak` drives exponential
  // backoff and resets on the next clean summarize. Observations are durable — they
  // wait in the queue and are NOT dead-lettered while the API is down.
  let summarizerCooldownUntil = 0;
  let overloadStreak = 0;
  /** Consecutive batches in which a 'retryable' failure occurred and NOTHING summarized. Reset by
   *  any batch that summarizes something. Drives stallBackoffMs — see summarizer-backoff.ts. */
  let failedBatchStreak = 0;
  /** Consecutive batches that ended in a NON-auth permanent failure (400/404/422…). Reset by any
   *  clean batch. Auth-shaped failures bypass this entirely — see the demotion block. */
  let permanentStreak = 0;
  /**
   * How many consecutive non-auth-permanent batches retire a provider.
   *
   * A judgment constant, not a measured one: 400/404/422 usually means THIS request was bad, so
   * demoting on the first one would burn a working provider over one malformed batch. But a chain
   * of them (a model the account lost access to, a renamed endpoint) is the provider. Three batches
   * is ~15 s at the default tick — long enough to be a pattern, short enough that nobody notices.
   */
  const DEMOTE_AFTER_PERMANENT_BATCHES = 3;
  // Last summarize failure, verbatim. Hoisted out of processBatch (where the reason
  // used to be a local that died with the call) so /stats can answer WHY the pipeline
  // stalled — otherwise a 21h outage is only discoverable in journalctl.
  let lastSummarizerError: string | null = null;

  function dedupeFlat(lists: string[][]): string[] {
    return [...new Set(lists.flat())];
  }

  // FORGET (POST /forget with a time window or an observation doc_id): drop the index documents and vectors of observations the
  // store already deleted. Search hides a hit whose row is gone at once (dropArchived -> hiddenAmong), so this runs BEHIND the
  // reply, paced: on a copy of a real corpus (2026-12-08) a day's 6,263 documents took 15.5 s of writer time (meta 10.9 s,
  // FTS-trigger bound at ~1.7 ms a document; vectors 3.4 s; worst 200-document slice 647 ms). Slices of FORGET_SLICE, each
  // followed by a sleep of FORGET_REST_X times its own length, keep the writer under 25% busy: a day's cleanup ends in about a
  // minute, an hour's in well under a second. The pending ids sit in meta kv until the last slice, so a restart picks the
  // cleanup up again.
  const FORGET_SLICE = 50;
  const FORGET_REST_X = 3;
  const FORGET_RETRY_MS = 2_000;   // a failed slice (e.g. SQLITE_BUSY) costs one failed statement; retrying every 2 s is far under the writer budget
  let forgetRetry: ReturnType<typeof setTimeout> | null = null;
  let forgetFailing = false;   // logs once per failure streak, not every retry
  let forgetRunning: Promise<void> | null = null;
  let forgetStopping = false;   // stop() sets it and drains forgetRunning; what is left stays in FORGET_KV for the next start
  let forgetCarry: number[] = [];   // ids the store already deleted whose kv write failed: kept here, merged on the retry
  function dropObservationDocsLater(ids: number[]): void {
    forgetCarry.push(...ids);
    try { queueForgetIds(meta, forgetCarry); forgetCarry = []; }
    catch (e) {   // an unreadable kv (busy/locked): the pending ids in it stay as they are, ours wait in forgetCarry
      if (!forgetFailing) console.error('[forget] could not queue the ids, retrying every', FORGET_RETRY_MS, 'ms:', (e as Error).message);
      forgetFailing = true;
      if (!forgetStopping && !forgetRetry) forgetRetry = setTimeout(() => { forgetRetry = null; dropObservationDocsLater([]); }, FORGET_RETRY_MS);
      return;
    }
    startForgetCleanup();
  }
  function startForgetCleanup(): void {
    if (!forgetRunning) forgetRunning = runForgetCleanup().finally(() => { forgetRunning = null; });
  }
  async function runForgetCleanup(): Promise<void> {
    for (;;) {
      if (forgetStopping) return;
      try {
        const ids = readForgetPending(meta);   // a failing read throws to the catch below: never "nothing pending"
        if (ids.length === 0) { clearForgetPendingIfEmpty(meta); return; }
        const t0 = Date.now();
        const docs = ids.slice(0, FORGET_SLICE).map((id) => meta.getDocument(`observation:${opts.projectId}:${id}`)).filter((d): d is NonNullable<typeof d> => !!d);
        const chunkIds = docs.flatMap((d) => meta.getChunksForDocument(d.id).map((c) => c.chunk_id));
        if (chunkIds.length) await vector.delete(collectionName, chunkIds);   // vectors first, as IngestPipeline.deleteFileNow
        for (const d of docs) meta.deleteDocument(d.source_path);
        const rest = readForgetPending(meta).filter((id) => !ids.slice(0, FORGET_SLICE).includes(id));
        meta.setKv(FORGET_KV, JSON.stringify(rest));
        forgetFailing = false;
        await new Promise((r) => setTimeout(r, Math.max(20, (Date.now() - t0) * FORGET_REST_X)));
      } catch (e) {
        // The pending ids are still in FORGET_KV (they are only trimmed after a slice lands): end this run and pick it up again
        // on a timer, instead of an unhandled rejection that leaves the forgotten text indexed until the next restart.
        if (!forgetFailing) console.error('[forget] cleanup slice failed, retrying every', FORGET_RETRY_MS, 'ms:', (e as Error).message);
        forgetFailing = true;
        if (!forgetStopping && !forgetRetry) forgetRetry = setTimeout(() => { forgetRetry = null; dropObservationDocsLater([]); }, FORGET_RETRY_MS);   // no KV write here (dropObservationDocsLater([]) only merges the carried ids): a failing meta must not end the chain or clobber the pending ids
        return;
      }
    }
  }
  if (!opts.readOnly && meta.getKv(FORGET_KV)) dropObservationDocsLater([]);   // a cleanup a restart interrupted

  /** Forget (apply) or count (preview) what one observation doc_id or one time window names. null: nothing by that name. */
  async function forgetObservations(scope: { docId: string } | { since: number; until: number }, apply: boolean): Promise<ForgetCounts | null> {
    if (!obsStore) return null;
    if ('docId' in scope) {
      const hit = meta.getChunkById(scope.docId);
      const prefix = `observation:${opts.projectId}:`;
      if (!hit || !hit.document.source_path.startsWith(prefix)) return null;
      const id = Number(hit.document.source_path.slice(prefix.length));
      const row = Number.isInteger(id) ? obsStore.findById(id) : null;
      if (!row) return null;
      const isTheme = row.session_id === 'theme';
      const counts = { observations: isTheme ? 0 : 1, themes: isTheme ? 1 : obsStore.themesBuiltFrom([id]).length, queued: 0 };
      if (apply) { dropObservationDocsLater(obsStore.forget([id])); invalidateStats(); }
      return counts;
    }
    const ids = obsStore.idsInWindow(scope.since, scope.until);
    const themes = obsStore.themesBuiltFrom(ids).length;
    if (!apply) return { observations: ids.length, themes, queued: obsQueue?.forgetWindow(scope.since, scope.until, false) ?? 0 };
    // The queued turns go FIRST: a batch being summarised right now then finds its rows gone and drops its result (processBatch).
    const queued = obsQueue?.forgetWindow(scope.since, scope.until, true) ?? 0;
    // The rows in slices with a yield between: a day's 6,263 took 2.6 s in 500-row transactions on that copy.
    const gone: number[] = [];
    for (let i = 0; i < ids.length; i += 500) { gone.push(...obsStore.forget(ids.slice(i, i + 500))); await new Promise((r) => setTimeout(r, 50)); }
    dropObservationDocsLater(gone);
    invalidateStats();
    return { observations: ids.length, themes, queued };
  }

  async function ingestObservation(obs: Observation): Promise<void> {
    const rawChunks = chunkObservation(obs);
    if (rawChunks.length === 0) return;
    // Pre-split oversized chunks so a long Haiku-summarized narrative never
    // silently truncates at Voyage. Same chokepoint as IngestPipeline uses
    // for memory + skill files; observations have their own embed loop so
    // we re-apply here.
    const chunks = splitForEmbed(rawChunks, effectiveMaxInputTokens);
    const synthesizedPath = `observation:${opts.projectId}:${obs.id}`;
    const chunksWithIds = chunks.map(c => ({
      chunk_id: newChunkId('observation', String(obs.id)),
      text: c.text,
      sha: sha256Hex(c.text),
      position: c.position,
      metadata: c.metadata,
    }));

    const storedTokens = chunksWithIds.reduce((n, c) => n + countTokens(c.text), 0);
    obsStore?.setStoredTokens(obs.id, storedTokens);

    // Embed → write meta + vectors. If embed fails, write meta (so keyword
    // search still works on this doc) but DO NOT write zero-vectors to the
    // vector store. Zero-vectors poison vector retrieval for the lifetime
    // of the row (cosine sim with zeros is undefined / 0). Instead we queue
    // the chunks for retry; processPendingEmbed will insert real vectors.
    let embeddings: number[][] | null = null;
    if (opts.skipEmbed) {
      // Keyword-only mode — write zero-vectors deliberately (the user opted
      // out of vector search entirely; nothing in the vector half will rank).
      embeddings = chunksWithIds.map(() => new Array(opts.embeddingDimension).fill(0));
    } else {
      try {
        embeddings = await timedEmbed(chunksWithIds.map(c => c.text));
      } catch (err) {
        console.error('[ingest-obs] embed failed; queueing for retry:', (err as Error).message);
        if (pendingEmbed) {
          for (const c of chunksWithIds) {
            pendingEmbed.enqueue({
              chunk_id: c.chunk_id, source_path: synthesizedPath,
              sha: c.sha, channel: 'observation',
            });
          }
        }
        // embeddings stays null → skip vector.add below
      }
    }

    const documentId = meta.upsertDocument({
      source_path: synthesizedPath,
      channel: 'observation',
      project_id: obs.project_id,
      sha: sha256Hex(JSON.stringify(obs)),
      mtime_epoch: obs.created_at_epoch,
      metadata: {
        observation_id: obs.id,
        session_id: obs.session_id,
        type: obs.type,
        title: obs.title,
        created_at_epoch: obs.created_at_epoch,
        branch: obs.branch ?? null,
        origin_agent: obs.origin_agent ?? UNKNOWN_ORIGIN_AGENT,
      },
    });
    meta.replaceChunksForDocument(documentId, chunksWithIds);
    if (embeddings) {
      await vector.add(
        collectionName,
        chunksWithIds.map((c, i) => ({ id: c.chunk_id, embedding: embeddings![i]! })),
      );
    }
  }

  // Stale-while-revalidate /stats cache + in-flight dedup: `top` polls /stats every ~2s
  // and it's expensive (recall scans, dream digest, tide counts). A cached snapshot is
  // served instantly; once it's older than STATS_CACHE_MS the next poll still gets the
  // cached body and triggers a background refresh, so an idle poll never blocks on the
  // recompute. Concurrent requests share one computation. The cache is INVALIDATED on
  // the mutations /stats reports (obs created below, retrieval bumps elsewhere) → a
  // write nulls the cache, so the next read blocks on a fresh compute: read-your-writes
  // stays exact, and a "stale" (un-nulled) cache means no mutation happened, so its
  // counts are still correct — only soft fields (uptime, disk, dream) drift a poll.
  const STATS_CACHE_MS = Number(process.env.CAPTAIN_MEMO_STATS_CACHE_MS ?? 5000);
  let statsCache: { at: number; body: unknown } | null = null;
  let statsInflight: Promise<unknown> | null = null;
  let statsInflightGen = -1; // the generation the in-flight compute captured at kickoff
  // Generation counter, bumped on every invalidation. A compute reads its counts, then
  // yields at `await getDreamStats`; if a write lands during that yield it nulls the cache
  // and bumps the gen. The resolving compute (a) only writes the cache when its captured
  // gen still matches (never resurrects pre-write counts over the null), and (b) is never
  // reused by a post-write reader — a nulled cache with only a stale-gen compute in flight
  // starts a FRESH current-gen compute, so read-your-writes stays exact.
  let statsGen = 0;
  const invalidateStats = () => { statsCache = null; statsGen++; };

  /**
   * Retire the current provider and take the next one in the chain.
   *
   * Returns true when a replacement is running — the caller then requeues the batch instead of
   * dead-lettering it. Returns false when the chain is exhausted (summarizer now DISABLED, doctor
   * FAILs) or when this worker has no failover seam at all, in which case the caller keeps today's
   * behaviour exactly.
   *
   * Requires a known current provider: without one there is nothing to put on the exclusion list,
   * so the rebuild would hand back the SAME provider and we would "fail over" in a loop.
   */
  /** Merge a rebuild's skips, and drop the entry of the provider that now RUNS: a provider skipped at boot
   *  and selected later would otherwise stay "skipped" in /stats and doctor's WARN until restart. */
  function adoptSkips(next: { provider: string; skips: Array<{ provider: string; reason: string }> }): void {
    for (let i = summarizerSkips.length - 1; i >= 0; i--) {
      if (summarizerSkips[i]!.provider === next.provider) summarizerSkips.splice(i, 1);
    }
    for (const s of next.skips) {
      if (!summarizerSkips.some(x => x.provider === s.provider)) summarizerSkips.push(s);
    }
  }

  async function demoteProvider(reason: string): Promise<boolean> {
    if (!opts.rebuildSummarizer || !activeProvider) return false;
    const dying = activeProvider;
    demoted.push({ provider: dying, reason: reason.slice(0, 200), at_epoch: Math.floor(Date.now() / 1000) });
    const next = await opts.rebuildSummarizer(demoted.map(d => d.provider)).catch((err: unknown) => {
      console.error(`[obs-batch] provider rebuild FAILED: ${(err as Error).message}`);
      return null;
    });
    if (!next) {
      summarize = null;
      activeTransport = null;
      console.error(
        `[obs-batch] summarizer provider chain EXHAUSTED after demoting ${dying} — summarizer DISABLED, `
        + `re-checking every ${Math.round((opts.summarizerReprobeMs ?? 600_000) / 60_000)} min (a restart re-walks it at once): ${reason}`,
      );
      invalidateStats();
      return false;
    }
    summarize = next.summarize;
    activeTransport = next.transport;
    activeProvider = next.provider;
    adoptSkips(next);
    console.error(`[obs-batch] summarizer provider DEMOTED ${dying} -> ${next.provider}: ${reason}`);
    invalidateStats();
    return true;
  }

  async function processBatch(limit: number, sessionId?: string): Promise<{ processed: number; observations_created: number }> {
    if (!obsQueue || !obsStore || !summarize) return { processed: 0, observations_created: 0 };
    // Pin the provider for the whole batch: a demotion below swaps `summarize` mid-flight, and a
    // batch that used two different providers would be impossible to reason about in the log.
    const summarizeNow = summarize;
    // Summarizer cooldown: the API was overloaded/unreachable recently — skip this
    // pass entirely (no takeBatch, no API call) until the backoff elapses. The tick
    // keeps firing but this early-return makes each one a cheap no-op.
    if (Date.now() < summarizerCooldownUntil) return { processed: 0, observations_created: 0 };
    const batch = obsQueue.takeBatch(limit, sessionId);
    if (batch.length === 0) return { processed: 0, observations_created: 0 };

    // Group by (session_id, prompt_number) — one observation per prompt window.
    const groups = new Map<string, typeof batch>();
    for (const row of batch) {
      const key = `${row.payload.session_id}::${row.payload.prompt_number}`;
      const existing = groups.get(key) ?? [];
      existing.push(row);
      groups.set(key, existing);
    }

    let observations_created = 0;
    const doneIds: number[] = [];
    const failedIds: number[] = [];
    const permanentIds: number[] = [];
    const overloadedIds: number[] = [];
    let retryReason = '';
    let permanentReason = '';
    // Did any permanent failure this batch look like the PROVIDER rather than the request?
    let sawAuthShaped = false;
    let overloadReason = '';
    let maxRetryAfterMs = 0;

    for (const groupRows of groups.values()) {
      const events = groupRows.map(r => r.payload);
      try {
        const summary = await summarizeNow(events);
        // A forget removed these turns while they were being summarised: drop the result, store nothing.
        if (obsQueue.allGone(groupRows.map(r => r.id))) continue;
        const head = events[0]!;
        const workTokens = summary.usage
          ? summary.usage.input_tokens + summary.usage.output_tokens
          : null;
        const id = obsStore.insert({
          session_id: head.session_id,
          project_id: head.project_id,
          prompt_number: head.prompt_number,
          type: summary.type,
          title: summary.title,
          narrative: summary.narrative,
          facts: summary.facts,
          concepts: summary.concepts,
          files_read: dedupeFlat(events.map(e => e.files_read)),
          files_modified: dedupeFlat(events.map(e => e.files_modified)),
          created_at_epoch: head.ts_epoch,
          branch: head.branch ?? null,
          origin_agent: head.origin_agent ?? null,
          work_tokens: workTokens,
        });
        const inserted = obsStore.findById(id);
        if (inserted) await ingestObservation(inserted);
        observations_created++;
        doneIds.push(...groupRows.map(r => r.id));
      } catch (err) {
        const e = err as Error & { status?: number; retryAfterMs?: number };
        const msg = e.message ?? String(err);
        console.error(`[obs-batch] summarize failed: ${msg}`);
        lastSummarizerError = msg.slice(0, 200);
        const ids = groupRows.map(r => r.id);
        // permanent  → never succeeds on retry (auth/bad-request/model) → dead-letter.
        // overloaded → transient API outage (5xx/429/network) → requeue (no retry
        //              increment) + back off so we stop hammering a down API.
        // retryable  → per-item (e.g. bad model output failing our schema) → bounded
        //              retries, then dead-letter so one bad item can't wedge the queue.
        const kind = classifySummarizeFailure(msg, e.status);
        if (kind === 'permanent') {
          permanentIds.push(...ids);
          permanentReason = msg.slice(0, 200);
          if (isAuthShapedFailure(msg, e.status)) sawAuthShaped = true;
        } else if (kind === 'overloaded') {
          overloadedIds.push(...ids);
          overloadReason = msg.slice(0, 200);
          if (typeof e.retryAfterMs === 'number') maxRetryAfterMs = Math.max(maxRetryAfterMs, e.retryAfterMs);
        } else {
          failedIds.push(...ids);
          retryReason = msg.slice(0, 200);
        }
      }
    }

    obsQueue.markDone(doneIds);
    // Overloaded = transient outage: requeue WITHOUT a retry increment so a long
    // outage can't dead-letter observations (the cooldown below spaces the retries).
    if (overloadedIds.length > 0) obsQueue.requeue(overloadedIds);
    if (failedIds.length > 0) obsQueue.markFailed(failedIds, 3, retryReason);

    // PROVIDER FAILOVER, decided BEFORE the permanent rows are disposed of.
    //
    // `permanent` is a verdict about the provider at least as often as about the data: an expired
    // OAuth token 401s on every batch, and dead-lettering those observations throws away data the
    // NEXT provider in the chain would have summarized fine. So try to demote first, and let the
    // outcome pick the disposal.
    let failedOver = false;
    if (permanentIds.length > 0) {
      permanentStreak++;
      if (sawAuthShaped || permanentStreak >= DEMOTE_AFTER_PERMANENT_BATCHES) {
        failedOver = await demoteProvider(permanentReason);
        permanentStreak = 0;
      }
    } else if (doneIds.length > 0) {
      permanentStreak = 0;  // a clean batch on this provider breaks the run
    }
    if (permanentIds.length > 0) {
      // A new provider is running: nothing judged this data, it was merely undeliverable. Requeue
      // WITHOUT a retry increment (same reasoning as an outage). No failover — either the chain is
      // exhausted, this worker has no failover seam, or we are still under the streak threshold —
      // dead-letter EXACTLY as before: a genuinely bad observation on a healthy provider still has
      // to terminate, or one poisoned row wedges the queue head forever.
      if (failedOver) obsQueue.requeue(permanentIds);
      else obsQueue.markPermanent(permanentIds, permanentReason);
    }

    if (doneIds.length > 0) failedBatchStreak = 0;   // something summarized, whatever else the batch carried
    if (failedOver) {
      // A batch can carry BOTH an overload and a permanent (different groups, different failures),
      // and the demotion then replaced the very API that was overloading. Backing the NEW provider
      // off for up to 10 minutes because its predecessor was struggling would stall the pipeline
      // for no reason — the streak belongs to the provider, so it dies with it.
      overloadStreak = 0;
      failedBatchStreak = 0;
      summarizerCooldownUntil = 0;
    } else if (overloadedIds.length > 0) {
      // The API looked overloaded/down — back off the whole obs-batch loop so we
      // delay (not hammer) our next attempt. Escalates per consecutive cycle.
      overloadStreak++;
      const backoffMs = computeBackoffMs(overloadStreak, maxRetryAfterMs);
      summarizerCooldownUntil = Date.now() + backoffMs;
      console.error(
        `[obs-batch] summarizer API overloaded/unreachable — backing off ${Math.round(backoffMs / 1000)}s `
        + `(attempt ${overloadStreak}): ${overloadReason}`,
      );
    } else if (doneIds.length > 0) {
      // A clean summarize means the API recovered — clear the cooldown + streak.
      overloadStreak = 0;
      summarizerCooldownUntil = 0;
      // Only a FULLY clean cycle clears the reason: a batch that summarized 19 of 20
      // still has something worth showing for the 20th. And once a provider has been DEMOTED the
      // reason is history worth keeping until restart — the new provider's first success must not
      // erase the only record of why the old one was retired.
      if (failedIds.length === 0 && permanentIds.length === 0 && demoted.length === 0) lastSummarizerError = null;
    } else if (failedIds.length > 0) {
      // Nothing summarized and the failure was not recognised as an outage or a dead provider. One
      // such batch is a bad item; a run of them is a provider whose error we failed to read, and
      // without this the loop retried it every tick for as long as it lasted. Pace only: the rows
      // were already disposed of by markFailed above.
      failedBatchStreak++;
      const stallMs = stallBackoffMs(failedBatchStreak);
      if (stallMs > 0) {
        summarizerCooldownUntil = Date.now() + stallMs;
        invalidateStats();
        console.error(
          `[obs-batch] ${failedBatchStreak} batches in a row summarized nothing — pausing ${Math.round(stallMs / 1000)}s: ${retryReason}`,
        );
      }
    }

    if (observations_created > 0) invalidateStats(); // new obs → /stats counts changed
    return { processed: batch.length, observations_created };
  }

  // Worker-wide processBatch lock. Prevents overlapping invocations from
  // any caller (the regular tick AND /observation/flush from Stop hooks).
  // Without it, a Stop hook firing during an active tick spawns concurrent
  // takeBatch claims, accumulating rows in 'processing' state across many
  // sessions — exactly the runaway pattern. The queue is durable so calls
  // that get queued behind the lock aren't lost: they just have to wait.
  let processBatchPromise: Promise<unknown> | null = null;
  async function processBatchSerialized(limit: number, sessionId?: string): Promise<{ processed: number; observations_created: number }> {
    while (processBatchPromise) {
      try { await processBatchPromise; } catch { /* tracked separately */ }
    }
    const p = processBatch(limit, sessionId);
    processBatchPromise = p.finally(() => { processBatchPromise = null; });
    return p;
  }

  let tickTimer: ReturnType<typeof setInterval> | null = null;
  // NOT gated on `summarize`. It used to be, which meant a captain that booted with no usable provider
  // never created the tick at all — so when credentials came back there was nothing left running to
  // notice, and the queue stayed frozen until someone restarted the worker. processBatch already
  // returns immediately on a null summarize, so an idle tick costs one null check every tickMs.
  if (!opts.readOnly && tickMs > 0 && obsQueue && obsStore) {
    tickTimer = setInterval(() => {
      // Skip — not queue — if another invocation is in flight. setInterval
      // already calls us every tickMs; piling up missed ticks isn't useful.
      if (processBatchPromise) return;
      processBatchSerialized(batchSize)
        .catch(err => console.error('[obs-tick]', err));
    }, tickMs);
  }

  /** Rows released per pass. Each one is a real model call, so a captain sitting on a large dead-letter
   *  pile must not fire the whole thing at once; the rest come back on the next boot or on demand. */
  const DEAD_LETTER_RELEASE_LIMIT = 500;

  /**
   * Give dead-lettered observations another go, and say so.
   *
   * markPermanent gives up deliberately — retrying an auth failure forever burns quota — but giving up
   * used to be permanent, so a credential that lapsed for an afternoon cost every observation queued in
   * that window. Nothing ever released them again.
   *
   * Safe to run repeatedly: retryFailed clears the retry counter, so a row that fails for a REAL reason
   * walks the normal markFailed ladder and dead-letters again after several attempts rather than
   * looping. Boots are human-scale events, and the limit bounds each pass.
   */
  const releaseDeadLetters = (why: string): void => {
    if (!obsQueue) return;
    const r = obsQueue.retryFailed({ limit: DEAD_LETTER_RELEASE_LIMIT });
    if (r.revived === 0) return;
    console.error(`[obs-queue] released ${r.revived} dead-lettered observation(s) — ${why}`
      + (r.failedRemaining > 0
        ? ` (${r.failedRemaining} still failed — \`captain-memo queue retry --apply\` releases more)`
        : ''));
  };

  // BOOT RELEASE — a summarizer that is working NOW makes every dead letter worth one more attempt.
  //
  // The re-probe below only fires for a captain that boots with NO provider, so it misses the ordinary
  // case: an operator repairs the credential by hand, restarts, and the rows dead-lettered during the
  // outage stay dead forever because the recovery path that frees them never runs. That is exactly what
  // happened to one workstation — the 37 rows only came back because someone knew a CLI command existed,
  // which is the same shape as a capability shipped switched off.
  if (!opts.readOnly && obsQueue && obsStore && summarize) {
    releaseDeadLetters('a summarizer is available at boot');
  }

  // SUMMARIZER RE-PROBE — a captain that boots with no usable provider recovers ON ITS OWN.
  //
  // Boot walks the provider chain once. If every entry skips (a laptop that was off long enough for its
  // OAuth token to go stale is the ordinary case), the worker builds no summarizer, creates no
  // observations, dead-letters the queue, and stays that way until a human restarts it — while the
  // credential it needs may have been refreshed minutes later by the operator simply using the CLI.
  // One workstation sat exactly there: 24,159 observations frozen, 37 rows dead-lettered, doctor FAILing,
  // and the fix was a restart nobody knew to perform.
  //
  // This does NOT contradict the demotion anti-flap rule. That rule protects a WORKING provider from
  // being displaced and re-promoted in a loop between two half-broken ones. Here there is no incumbent:
  // `summarize` is null, so the only outcomes are "still nothing" (unchanged) or "a provider now works"
  // (strictly better).
  //
  // ARMED ALWAYS, and it re-walks with NO exclusions. Two gaps the first version had, both found when an outside
  // user lost 19.5 h of capture (2026-10-12, the fourth outage in two months):
  //  - It was armed only when the worker BOOTED without a summarizer, and rebuildSummarizer was only wired when
  //    boot HAD one, so the two could never both hold: in production this timer never existed. The case that
  //    actually happens, a login revoked while the worker is running, ends in demoteProvider with summarize = null
  //    and "DISABLED until restart"; nothing was left running to notice the repaired login.
  //  - It passed the demoted providers as exclusions. That list protects a WORKING chain from flapping; once the
  //    chain is exhausted it only keeps out the very provider whose login a person just repaired (Claude Code
  //    rewrites its credentials file on login and on refresh). A login that is still bad is demoted again on its
  //    first call, so a failed attempt costs one request per cycle, and the rows it dead-letters are released
  //    again by the next recovery.
  const REPROBE_EVERY_MS = 600_000;   // 10 min. Credentials return on human timescales; a probe reads files and may spawn, so this is not a hot path.
  let reprobeTimer: ReturnType<typeof setInterval> | null = null;
  if (!opts.readOnly && obsQueue && obsStore && opts.rebuildSummarizer) {
    const reprobe = async (): Promise<void> => {
      if (summarize) return;                       // working (or already recovered): one null check per cycle
      const next = await opts.rebuildSummarizer!([])
        .catch((err: unknown) => {
          console.error(`[summarizer-reprobe] walk failed: ${(err as Error).message}`);
          return null;
        });
      if (!next) return;                           // still nothing usable — quiet, this is the expected case
      summarize = next.summarize;
      activeTransport = next.transport;
      activeProvider = next.provider;
      adoptSkips(next);
      demoted.length = 0;                          // retired for a login that is usable again; a relapse re-adds it
      lastSummarizerError = null;                  // the outage it described is over; a relapse records a new one
      console.error(`[summarizer-reprobe] provider ${next.provider} is usable again — summarizer RESTORED`);
      releaseDeadLetters(`provider ${next.provider} is usable again`);
      invalidateStats();
    };
    reprobeTimer = setInterval(() => { void reprobe(); }, opts.summarizerReprobeMs ?? REPROBE_EVERY_MS);
  }

  // QUEUE RETENTION — keeps the database bounded without anyone remembering to run anything.
  // observation_queue never deleted a row (markDone only flips a status), so it grew forever: one live
  // captain reached 235,899 rows in a 610.9 MB queue.db, every byte of it work already finished and
  // written into observations.db. Hourly, drop finished rows past the window and — when enough went to
  // be worth the rewrite — reclaim the pages, because SQLite does not shrink a file on DELETE.
  //
  // The window is deliberately generous: dedupePending reads done rows to recognise a turn that was
  // already summarised, so a short window would blind that repair. Tunable via
  // CAPTAIN_MEMO_QUEUE_RETENTION_DAYS; 0 disables retention entirely.
  let retentionTimer: ReturnType<typeof setInterval> | null = null;
  // The DEFERRED first sweep needs clearing too. It was a local const, so stop() cleared the hourly
  // interval and left this one armed: any worker that starts and stops inside 30 s — which is every
  // test that spins one up — fires it afterwards against a closed database. Harmless (the sweep
  // catches and logs) but it printed "[queue] retention sweep failed: Cannot use a closed database"
  // into unrelated suites' output, where it reads like the suite under test broke something.
  let retentionFirstSweep: ReturnType<typeof setTimeout> | null = null;
  if (!opts.readOnly && obsQueue) {
    const retentionDays = Number(process.env.CAPTAIN_MEMO_QUEUE_RETENTION_DAYS ?? 30);
    if (retentionDays > 0) {
      const RECLAIM_AT = 5_000;   // rows removed in one pass before a VACUUM earns its cost
      const sweep = () => {
        try {
          const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 86_400;
          const removed = obsQueue!.pruneDone(cutoff);
          if (removed > 0) {
            console.log(`[queue] retention: removed ${removed} finished row(s) older than ${retentionDays}d`);
            // Not VACUUMed here: it rewrites the whole queue.db on the writer (~8 s on a 356 MB file). Freed pages are
            // reused by later writes; `captain-memo maintenance` shrinks the file, off the worker.
            if (removed >= RECLAIM_AT) console.log('[queue] retention: run `captain-memo maintenance` to return the freed space to disk');
          }
        } catch (err) {
          console.error('[queue] retention sweep failed: ' + (err as Error).message);
        }
      };
      // NOT on the boot path — on design grounds, not because of a measured defect.
      //
      // A retention sweep is housekeeping. Nothing a janitor does should be able to delay a worker
      // becoming ready, because readiness is what other things wait on with deadlines. The sweep costs
      // 0-1 ms today; that is a property of the current query and the current data, not a guarantee,
      // and the cost of being wrong lands on every consumer of startup.
      //
      // (Honest history: a boot-path version was blamed for a 227->212 pass, 93s->300s integration
      // regression. That was misattributed — the same code passes cleanly when the machine is not
      // loaded, verified across a no-op / delete-only / full-sweep experiment series. The failures were
      // real but environmental. The deferral stayed because it is right, not because it fixed that.)
      retentionFirstSweep = setTimeout(sweep, 30_000);
      if (typeof retentionFirstSweep === 'object' && retentionFirstSweep && 'unref' in retentionFirstSweep) {
        (retentionFirstSweep as { unref: () => void }).unref();
      }
      retentionTimer = setInterval(sweep, 3_600_000);
      if (typeof retentionTimer === 'object' && retentionTimer && 'unref' in retentionTimer) {
        (retentionTimer as { unref: () => void }).unref();
      }
    }
  }

  // ORPHAN VECTOR SWEEP — hourly, same deferred-first-run + unref pattern as retention above. The known
  // leaks are fixed at the source; this keeps the store clean if a new one appears, and its log line is
  // how that shows. Own connection, paged find, paced deletes: see sweepOrphanVectors for the numbers.
  // Skipped for an in-memory meta db: ATTACH would open an empty one and every vector would look orphaned.
  let orphanSweepTimer: ReturnType<typeof setInterval> | null = null;
  let orphanFirstSweep: ReturnType<typeof setTimeout> | null = null;
  let orphanSweepPromise: Promise<unknown> | null = null;
  let orphanSweepStopping = false;
  if (!opts.readOnly && opts.metaDbPath !== ':memory:' && opts.vectorDbPath !== ':memory:') {
    const sweep = () => {
      if (orphanSweepPromise) return;
      const pause = async () => {
        if (orphanSweepStopping) throw new Error('worker stopping');
        await new Promise(r => setTimeout(r, ORPHAN_SWEEP_PAUSE_MS));
      };
      // The 2026-10-01 fix stopped a too-wide watcher indexing databases and logs as memory but kept what was already in:
      // on one captain those chunks sat in the retry queue and cost 7.29M tokens (2026-10-08). Removed here, before
      // the orphan sweep below clears their vectors. Same rule ingest refuses by (isMemoryFilePath).
      // Measured 2026-10-08 on a 4,700-document store: 18 ms when there is nothing to remove (every hour), 178 ms once for
      // 20 files / 3,000 chunks (what the affected captain carried), both synchronous on this thread.
      try {
        const junk = removeNonMarkdownMemoryDocuments(opts.metaDbPath, true);
        if (junk.length > 0) console.log(`[maintenance] removed ${junk.length} indexed file(s) that are not markdown: ${junk.slice(0, 5).join(', ')}${junk.length > 5 ? ', ...' : ''}`);
      } catch (err) { console.error('[maintenance] non-markdown cleanup failed: ' + (err as Error).message); }
      orphanSweepPromise = sweepOrphanVectors(opts.vectorDbPath, opts.metaDbPath, pause)
        .then(({ found, removed }) => {
          if (found > 0) console.log(`[vectors] orphan sweep: removed ${removed} of ${found} orphaned embedding(s)`);
        })
        .catch(err => { if (!orphanSweepStopping) console.error('[vectors] orphan sweep failed: ' + (err as Error).message); })
        .finally(() => { orphanSweepPromise = null; });
    };
    // Off the boot path: 10 min in, after the initial indexing pass has had its turn.
    orphanFirstSweep = setTimeout(sweep, 600_000);
    orphanFirstSweep.unref?.();
    orphanSweepTimer = setInterval(sweep, 3_600_000);
    orphanSweepTimer.unref?.();
  }

  // PLUGIN HEAL: if Claude Code no longer has the Captain Memo plugin while its marketplace still points at THIS clone,
  // install it again. An interrupted cache refresh used to leave exactly that behind: every new Claude session then
  // started without the plugin's MCP server, hooks and skills. Done here because a hook cannot run once the plugin is
  // gone and Claude Code stops a hook after 60 s. A tick reads two small JSON files and spawns nothing unless the plugin
  // is missing. CAPTAIN_MEMO_PLUGIN_HEAL=0 turns it off.
  let pluginHealTimer: ReturnType<typeof setInterval> | null = null;
  let pluginHealFirst: ReturnType<typeof setTimeout> | null = null;
  const healOff = opts.readOnly ? 'read-only worker' : process.env.NODE_ENV === 'test' ? 'test' : process.env.CAPTAIN_MEMO_PLUGIN_HEAL === '0' ? 'CAPTAIN_MEMO_PLUGIN_HEAL=0' : null;
  const claudeForHeal = healOff ? null : (await import('../cli/plugin-cache-refresh.ts')).findClaudeBinary();
  if (healOff && healOff !== 'test' && healOff !== 'read-only worker') console.log(`[plugin-heal] off (${healOff})`);
  else if (!healOff && !claudeForHeal) console.log("[plugin-heal] off (claude was not found on this worker's PATH or in the usual install folders, so a missing plugin cannot be reinstalled)");
  if (claudeForHeal) {
    let healing = false;   // a hung `claude` must not stack one pending tick per interval
    let warnedUnreadable = false;
    const run = async (args: string[]): Promise<number> => {
      try {
        const proc = Bun.spawn([claudeForHeal, ...args], { stdout: 'ignore', stderr: 'ignore', env: { ...process.env } });
        const killer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* already gone */ } }, 120_000);
        try { return await proc.exited; } finally { clearTimeout(killer); }
      } catch { return 1; }
    };
    const healTick = async (): Promise<void> => {
      if (healing) return;
      healing = true;
      try {
        const { healPluginRegistration } = await import('../cli/plugin-cache-refresh.ts');
        const r = await healPluginRegistration(undefined, { run });
        if (r.healed) console.warn('[plugin-heal] the Captain Memo plugin was missing from Claude Code and has been installed again');
        else if (r.skipped?.startsWith('installed_plugins.json')) { if (!warnedUnreadable) { warnedUnreadable = true; console.warn('[plugin-heal] ' + r.skipped + '; plugin heal skipped'); } }
        else if (r.skipped && !['installed', 'never installed here', 'removed on purpose', 'not a git checkout'].includes(r.skipped) && !r.skipped.startsWith('not a directory')) console.warn('[plugin-heal] ' + r.skipped);
      } catch (e) { console.warn('[plugin-heal] failed: ' + (e as Error).message); }
      finally { healing = false; }
    };
    pluginHealFirst = setTimeout(() => { void healTick(); }, 90_000);
    pluginHealFirst.unref?.();
    pluginHealTimer = setInterval(() => { void healTick(); }, 30 * 60_000);
    pluginHealTimer.unref?.();
  }

  // Cross-AI capture: on by default. Ingest FINISHED codex/agy sessions on this
  // host into the obs pipeline (they have no hooks; we read the transcripts they
  // persist to disk). First tick seeds a per-source cutoff so pre-existing history
  // isn't summarized in bulk; only sessions finished after enable are captured.
  let captureTimer: ReturnType<typeof setInterval> | null = null;
  const captureGate = createTickGate();   // one capture tick at a time: the interval, the boot tick and POST /capture/backfill
  // Exposed to the /capture/backfill handler: runs one tick that IGNORES the cutoff,
  // so `captain-memo capture backfill` can ingest pre-cutoff history on demand.
  let captureBackfill: (() => Promise<{ ingested: number; events: number }>) | null = null;
  const captureSourceIds: string[] = [];
  // The directory each active source watches, for /stats and doctor: the id alone cannot say whether codex is read from
  // ~/.codex/sessions or from a CODEX_HOME. Refreshed with captureSourceIds.
  const captureDirs: Record<string, string> = {};
  // Per-source count of sessions newer than that source's cutoff, refreshed every tick.
  // Distinguishes "this tool is not used here" from "this tool is used and capture missed it".
  const captureRecent: Record<string, number> = {};
  // Hoisted so stopResources() can close its SQLite handle on shutdown — capture is now armed on every boot,
  // and on Windows an unclosed db handle blocks the temp-dir rm (EBUSY) and, in prod, a `restart`/`vacuum`.
  let captureState: CaptureState | null = null;
  if (!opts.readOnly && obsQueue && obsStore && summarize) {
    const captureQueue = obsQueue;
    // All ENABLED cross-AI sources (each defaults on; disable via its env flag). We deliberately DON'T
    // pre-filter by availability here: the driver re-checks each source's availability EVERY tick, so a tool
    // first used AFTER the worker booted is picked up automatically — no restart needed. (The old boot-time
    // `.available()` filter meant a captain that started before a tool's data dir existed never captured it,
    // and if NONE existed at boot the tick loop wasn't even armed.) The driver seeds a per-source cutoff the
    // first tick a source is available, so its pre-existing history is skipped (`capture backfill` pulls it in).
    const captureSources = [
      createCodexSource({ projectId: opts.projectId }),
      createAgySource({ projectId: opts.projectId }),
      createGeminiSource({ projectId: opts.projectId }),
      createKimiSource({ projectId: opts.projectId }),
      createOpencodeSource({ projectId: opts.projectId }),
      createVibeSource({ projectId: opts.projectId }),
    ].filter(s => s.enabled());
    if (captureSources.length > 0) {
      // Co-locate capture-state.db with observations.db, NOT the module DATA_DIR constant, so a worker started
      // with custom store paths (tests; a threaded writer that doesn't inherit a runtime-set CAPTAIN_MEMO_DATA_DIR)
      // keeps its state file beside the stores it accompanies (in production both are DATA_DIR — a no-op there).
      const captureStateDir = opts.observationsDbPath ? dirname(opts.observationsDbPath) : DATA_DIR;
      const cs = captureState = new CaptureState(join(captureStateDir, 'capture-state.db')); // cs: non-null binding for the tick closure
      // /stats.capture.sources = the sources whose data CURRENTLY exists. Refreshed each tick in place (so the
      // /stats closure sees the live set) → doctor/stats reflect a newly-appeared tool within one tick.
      const refreshActiveIds = () => {
        captureSourceIds.length = 0;
        for (const id of Object.keys(captureDirs)) delete captureDirs[id];
        for (const s of captureSources) if (s.available()) { captureSourceIds.push(s.id); captureDirs[s.id] = s.describe(); }
      };
      const runTick = async (
        ignoreCutoff: boolean,
      ): Promise<{ ingested: number; events: number; recent: Record<string, number> }> => {
        try {
          const r = await runCaptureTick({
            sources: captureSources,
            state: cs,
            enqueue: (ev) => { captureQueue.enqueue(ev); },
            log: (m) => console.log(m),
            ignoreCutoff,
            // extract() re-reads a live session's whole file, so a tick over a real install's
            // sessions measured 2,486 ms. Run synchronously that is 2.5 s in which the engine
            // thread serves nothing — the reason /stats timed out while /health answered in 1 ms.
            yieldToLoop: () => new Promise<void>(r => setImmediate(r)),
          });
          refreshActiveIds();
          // Replace wholesale, don't merge: a source that stopped being used must drop back to 0,
          // and a stale non-zero here would resurrect the very false alarm this reporting exists to kill.
          for (const k of Object.keys(captureRecent)) delete captureRecent[k];
          Object.assign(captureRecent, r.recent);
          if (r.ingested > 0) console.log(`[capture] ingested ${r.ingested} session(s), ${r.events} event(s)${ignoreCutoff ? ' (backfill)' : ''}`);
          return r;
        } catch (err) {
          console.error('[capture-tick]', (err as Error).message);
          return { ingested: 0, events: 0, recent: {} };
        }
      };
      captureBackfill = () => captureGate.backfill(() => runTick(true));
      const captureTickMs = Number(process.env.CAPTAIN_MEMO_CAPTURE_TICK_MS ?? 60_000);
      void captureGate.interval(() => runTick(false)); // seed cutoffs + populate the active-source list at boot
      // Skip — not queue — if the previous tick is still going. Now that a tick yields it can
      // outlive its interval on a big backlog, and overlapping ticks would double-extract.
      captureTimer = setInterval(() => { captureGate.interval(() => runTick(false)); }, captureTickMs);
      // Per-source diagnostic: the RESOLVED path each source watches + whether it currently exists. Makes a
      // misresolved home / wrong path visible in the log instead of a silent "no sources detected".
      const captureDiag = captureSources.map(s => `${s.id}=${s.available() ? 'watching' : 'absent'}[${s.describe()}]`).join(' ');
      console.error(`[worker] cross-AI capture armed (tick ${Math.round(captureTickMs / 1000)}s): ${captureDiag}`);
    }
  }

  // Pre-warm the Dreams co-retrieval digest at boot (fire-and-forget) so the FIRST
  // /stats doesn't block ~1.4s digesting a large recall-audit.jsonl from offset 0
  // (it's incremental after that). Never blocks startup; audit-off is a no-op.
  if (!opts.readOnly) {
    getDreamStats(`${process.env.CAPTAIN_MEMO_DATA_DIR ?? DATA_DIR}/recall-audit.jsonl`)
      .catch(() => { /* audit off / unreadable — the first /stats will handle it */ });
  }

  // Tide ebb sweep (Phase 2, opt-in). Writer-only, bounded, heartbeat-safe: each slice
  // pulls a capped batch of idle candidates, flips eligible ones down a tier, yields
  // between rows, and aborts the instant ingest is queued. Skips (not queues) if a
  // prior slice is still running. Surfacing stays recall-driven in bumpRetrieval.
  let tideSweepTimer: ReturnType<typeof setInterval> | null = null;
  let tideSweepPromise: Promise<unknown> | null = null;
  if (!opts.readOnly && obsStore && tideConfig.enabled && tideConfig.tieringEnabled) {
    const sweepStore = obsStore;
    tideSweepTimer = setInterval(() => {
      if (tideSweepPromise) return;
      tideSweepPromise = runTideSweepSlice({
        candidates: (state, limit, olderThan, gate) => sweepStore.tierSweepCandidates(state, limit, olderThan, gate),
        setTideState: (id, state, at) => sweepStore.setTideState(id, state, at),
        // Ingest and the heartbeat always preempt: abort if a batch is processing or
        // any observation is queued.
        shouldAbort: () => processBatchPromise != null || (obsQueue?.pendingCount() ?? 0) > 0,
        cfg: tideConfig,
        now: () => Math.floor(Date.now() / 1000),
        yieldToLoop: () => new Promise<void>(r => setImmediate(r)),
      })
        .then(r => {
          if (r.ebbed > 0 || r.archived > 0) {
            console.error(`[tide-sweep] ebbed ${r.ebbed} → dormant, ${r.archived} → archived`
              + (r.aborted ? ' (aborted for ingest)' : ''));
          }
        })
        .catch(err => console.error('[tide-sweep] ERROR', err))
        .finally(() => { tideSweepPromise = null; });
    }, tideConfig.sweepIntervalMs);
  }

  // IVF clustering sweep (A2). Writer-only, bounded, heartbeat-safe: each
  // slice does exactly one bounded unit of work (migrate a legacy batch,
  // bootstrap once, assign a batch of new chunks, or rebalance a batch of
  // existing ones) — see runIvfSweepSlice. Skips (not queues) if a prior
  // slice is still running.
  //
  // Deliberately NOT gated on ivfConfig.enabled: add()/query() operate
  // exclusively on the new vec_chunks_p table, so the legacy-migration part
  // of the sweep must run even when clustering itself is off — otherwise, on
  // a switched-off (=0) config, an existing install's corpus would sit in
  // the old vec_chunks table forever, invisible to every search. Only the
  // clustering behavior inside a tick (bootstrap/assign/rebalance) checks
  // cfg.enabled — see runIvfSweepSlice.
  let ivfSweepTimer: ReturnType<typeof setTimeout> | null = null;
  let ivfSweepPromise: Promise<unknown> | null = null;
  let ivfCompactTimer: ReturnType<typeof setTimeout> | null = null;
  let ivfStopping = false;   // set by stop(): a sweep slice settling during the drain must not re-arm either timer
  // The probe width follows the index's fill (probeClustersFor): read at start and hourly in every engine (the readers search
  // too), never on a request. On a copy of the 450k-vector dev store: 242 ms cold (this first one), 55-59 ms warm.
  vector.refreshFill();
  const ivfFillTimer = setInterval(() => vector.refreshFill(), 3_600_000);
  if (!opts.readOnly) {
    // Chunk compaction (VectorStore.compactSlice), then giving back what it freed (incrementalVacuumSlice): its OWN bounded unit,
    // half a converged interval after each converged sweep slice, never inside one. The sweep's timer already shows up in the
    // journal: 28 'writer blocked' stalls in the two days to 2026-12-05, 1.5 s p50 / 4.7 s p95 / 10.8 s max, so a compaction in
    // the same tick would lengthen exactly those. Nothing while the index is building (the build moves rows anyway), and it never
    // sets `building`, so the sweep keeps its slow cadence. It yields between the slice and the vacuum: with 4 readers querying
    // nonstop on a copy their maxima were 2.4 s and 0.76 s, back to back too close to the 5 s heartbeat (health-heartbeat.ts).
    // ponytail: one slice a minute works through the dev store's ~94k-row backlog in ~24 h; a faster cadence while candidates
    // remain is the upgrade if that matters.
    const scheduleIvfCompact = (): void => {
      if (ivfCompactTimer || ivfStopping) return;
      ivfCompactTimer = setTimeout(async () => {
        ivfCompactTimer = null;
        try {
          const t0 = performance.now();
          const r = vector.compactSlice();
          await new Promise<void>((res) => setImmediate(res));
          if (ivfStopping) return;   // stop() began while we yielded: the store is about to close
          const pages = vector.incrementalVacuumSlice(INCREMENTAL_VACUUM_MAX_PAGES, INCREMENTAL_VACUUM_RESERVE_PAGES);
          if (r.moved > 0 || pages > 0) {
            console.error(`[ivf-compact] moved=${r.moved} freedChunks=${r.freedChunks} vacuumedPages=${pages} ms=${Math.round(performance.now() - t0)}`);
          }
        } catch (err) { console.error('[ivf-compact] ERROR', err); }
      }, ivfConfig.sweepIntervalMs / 2);
    };
    // Self-scheduling rather than setInterval, because the right cadence depends on which phase
    // the sweep is in and only the slice that just ran knows. While there is still work to assign
    // it runs at buildIntervalMs; once converged — nothing left but rebalancing, which never ends
    // — it drops to sweepIntervalMs. One fixed interval cannot serve both: 60 s makes a 143k
    // build take 37 hours, and 2 s left running after convergence pins a core forever.
    //
    // This also removes the need for the in-flight guard the interval version needed: the next
    // slice is only scheduled once the previous one has settled.
    const scheduleIvfSweep = (delayMs: number): void => {
      if (ivfStopping) return;
      ivfSweepTimer = setTimeout(() => {
        const sliceStart = performance.now();
        ivfSweepPromise = runIvfSweepSlice({
        collection: collectionName,
        cfg: ivfConfig,
        countLegacyRows: () => vector.countLegacyRows(),
        migrateLegacyBatch: (limit) => vector.migrateLegacyBatch(limit),
        countVectors: (coll) => vector.countVectors(coll),
        getCentroids: (coll) => vector.getCentroids(coll),
        setCentroids: (coll, centroids, bootstrapVectors) => vector.setCentroids(coll, centroids, bootstrapVectors),
        split: {
          current: (coll) => vector.splitInProgress(coll),
          largest: (ids, over) => vector.largestCluster(ids, over),
          sizes: (ids) => vector.clusterSizes(ids),
          unsplittable: (coll) => vector.unsplittableClusters(coll),
          rows: (id, limit) => vector.clusterRows(id, limit),
          sample: (id, limit) => vector.sampleClusterVectors(id, limit),
          start: (coll, id, seeds) => vector.startSplit(coll, id, seeds),
          finish: (coll, id, drop, more) => vector.finishSplit(coll, id, drop, more),
        },
        updateCentroids: (coll, changed) => vector.updateCentroids(coll, changed),
        allocateClusterIds: (coll, n) => vector.allocateClusterIds(coll, n),
        sampleAnyVectors: (coll, limit) => vector.sampleAnyVectors(coll, limit),
        sampleClusteredVectors: (coll, limit) => vector.sampleClusteredVectors(coll, limit),
        sampleRebalanceVectors: (coll, limit) => vector.sampleRebalanceVectors(coll, limit),
        getUnclusteredChunks: (coll, limit) => vector.getUnclusteredChunks(coll, limit),
        reassignClusterBatch: (items) => vector.reassignClusterBatch(items),
        sample: defaultSample,
        yieldToLoop: () => new Promise<void>(r => setImmediate(r)),
      })
          .then(r => {
            const building = r.legacyMigrated > 0 || r.bootstrapped > 0 || r.assigned > 0 || r.reset > 0 || r.split > 0;
            if (building || r.rebalanced > 0) {
              console.error(
                `[ivf-sweep] legacyMigrated=${r.legacyMigrated} bootstrapped=${r.bootstrapped} `
                + `assigned=${r.assigned} rebalanced=${r.rebalanced} reset=${r.reset} split=${r.split}`,
              );
            }
            return building;
          })
          // Back off to the slow cadence on error rather than retrying at build speed, so a
          // persistent failure cannot spin. A later successful slice restores the fast cadence.
          .catch(err => { console.error('[ivf-sweep] ERROR', err); return false; })
          .then(building => {
            ivfSweepPromise = null;
            scheduleIvfSweep(nextSweepDelayMs(building, performance.now() - sliceStart, ivfConfig));
            if (!building) scheduleIvfCompact();
          });
      }, delayMs);
    };
    scheduleIvfSweep(ivfConfig.buildIntervalMs);
  }

  // Shared representative-vector accessor: centroid of an observation's chunk vectors.
  // Used by both QM auto-dedup and the P3 supersede sweep.
  /** One event-loop turn, for the passes' paged reads (shared/paged-read.ts). */
  const breathe = (): Promise<void> => new Promise<void>(r => setImmediate(r));
  /** The corpus state each quartermaster pass last saw through to a clean finish that changed nothing: the newest
   *  observation written or surfaced (lastActivityEpoch) AND the newest vector written (writeMark), since a row's
   *  vectors arrive after the row, and a pass that ran in between saw it without one. An idle machine changes nothing between passes, yet on dev
   *  (24 h to 2026-09-29) semantic and theme each ran ~200 s every 10 min, 20 runs for 10 and 5 merges, and dedup
   *  ~200-500 s an hour: the worker's steady CPU. A pass whose corpus has not moved since then is skipped; a
   *  forced run is not. In memory, so a restart runs each pass once. */
  const passSettledAt = new Map<'dedup' | 'semantic' | 'theme', string>();
  const corpusMark = (activity: number | null): string => `${activity}|${vector.writeMark()}`;
  const passSettled = (job: 'dedup' | 'semantic' | 'theme', mark: string): boolean => passSettledAt.get(job) === mark;
  const repVec = (obsId: number): Float32Array | null => {
    const doc = meta.getDocument(`observation:${opts.projectId}:${obsId}`);
    if (!doc) return null;
    const vecs = meta.getChunksForDocument(doc.id)
      .map(c => vector.getEmbedding(c.chunk_id))
      .filter((v): v is Float32Array => v != null)
      .map(v => Array.from(v));
    const c = centroid(vecs);
    return c ? Float32Array.from(c) : null;
  };

  /**
   * IVF cluster membership, as observation ids. Chunk hits are mapped back through their document
   * because a row's meaning is spread over its chunks and any of them may carry the cluster.
   * Rebuilt per pass: clusters move as the index grows, and the read is a single scan.
   */
  const clusterObservationIds = async (yieldToLoop: () => Promise<void>): Promise<number[][]> => {
    const obsByChunk = await meta.observationIdsByChunk(yieldToLoop);
    return observationGroups(
      await vector.clusterMembership(collectionName, yieldToLoop), obsByChunk, vector.getCentroids(collectionName).length > 0);
  };

  // Quartermaster auto-dedup (on by default; CAPTAIN_MEMO_QM_DEDUP=0 or CAPTAIN_MEMO_QM_ENABLED=0 switches it off). Sibling of the tide sweep:
  // each slice pulls a bounded candidate window of near-dup observations, confirms
  // each fold behind a cosine ≥ threshold check against the survivor's centroid
  // vector (fail-closed when a vector is missing), folds the members, and yields
  // between groups so the heartbeat breathes and queued ingest preempts mid-slice.
  let qmDedupTimer: ReturnType<typeof setInterval> | null = null;
  let qmDedupPromise: Promise<unknown> | null = null;
  if (!opts.readOnly && obsStore && qmConfig.enabled && qmConfig.dedupEnabled) {
    const qmStore = obsStore;
    qmDedupTimer = setInterval(() => {
      if (qmDedupPromise) return;
      const dedupMark = corpusMark(qmStore.lastActivityEpoch());
      if (passSettled('dedup', dedupMark)) return;
      const startedAt = Math.floor(Date.now() / 1000);
      const dedupIngestBusy = () => processBatchPromise != null || (obsQueue?.pendingCount() ?? 0) > 0;
      let dedupAbortedInCandidates = false;
      let dedupRows = 0;   // 0 groups is two different facts: "read 40,000 rows, none alike" and "read nothing"
      qmDedupPromise = runQmDedupSlice({
        // Cluster-local, not the (project, branch) cross-product. The IVF index already assigned
        // every embedding to a cluster at INSERT, so "which rows might be near this one" is work
        // already done. Measured on the live corpus, whole population: 1,456,906,881 pairs / 452 s
        // / 553 groups the old way, against 83,980,390 pairs / 28.5 s / 882 groups this way —
        // faster AND more, because cosine runs inside the loop instead of rejecting a
        // title-greedy grouping afterwards. Per-row KNN was built, measured at ~107 ms a query,
        // and rejected: slower than what it replaced.
        candidates: async () => findDedupGroupsByCluster({
          rows: await qmStore.allDedupCandidateRows(breathe).then(rs => { dedupRows = rs.length; return rs; }),
          clusters: await clusterObservationIds(breathe),
          representativeVector: repVec,
          cosineThreshold: qmConfig.dedupCosineThreshold,
          titleThreshold: qmConfig.dedupTitleThreshold,
          maxGroups: 100_000,
          refoldBlocked: qmStore.refoldBlockedPredicate(),
          yieldToLoop: () => new Promise<void>(r => setImmediate(r)),
          // An abort inside candidates() must be RECORDED, or the run says "0 scanned" and that
          // is indistinguishable from a clean corpus — the recurring bug of this release series.
          shouldAbort: () => {
            if (!dedupIngestBusy()) return false;
            dedupAbortedInCandidates = true;
            return true;
          },
        }),
        representativeVector: repVec,
        memberIsProtected: (id) => qmStore.isProtected(id),
        mergeGroup: (s, m, at) => qmStore.mergeDuplicateGroup(s, m, at),
        shouldAbort: () => dedupIngestBusy(),
        cfg: qmConfig,
        now: () => Math.floor(Date.now() / 1000),
        yieldToLoop: () => new Promise<void>(r => setImmediate(r)),
      })
        .then(r => {
          qmStore.recordQmRun({ job: 'dedup', startedAt, finishedAt: Math.floor(Date.now() / 1000),
            rowsScanned: r.scanned, merges: r.merges, skippedNoVector: r.skippedNoVector,
            abortedForIngest: r.aborted || dedupAbortedInCandidates, errored: false });
          const gaveUp = r.aborted || dedupAbortedInCandidates;
          if (!gaveUp && r.merges === 0) passSettledAt.set('dedup', dedupMark);
          // Every run, not only the failures: logging just merges>0 and aborts made worker.log read "aborted on
          // every attempt" however many hourly runs finished clean with nothing to fold.
          console.error(`[qm-dedup] folded ${r.merges} member(s) from ${r.scanned} group(s) over ${dedupRows} row(s)`
            + (gaveUp ? ' — ABORTED for ingest before finishing' : ''));
        })
        .catch(err => {
          // A throwing slice must still leave an audit row, else /stats.qm.last_run
          // would show the last GOOD run and hide that dedup is broken.
          qmStore.recordQmRun({ job: 'dedup', startedAt, finishedAt: Math.floor(Date.now() / 1000),
            rowsScanned: 0, merges: 0, skippedNoVector: 0, abortedForIngest: false, errored: true });
          console.error('[qm-dedup] ERROR', err);
        })
        .finally(() => { qmDedupPromise = null; });
    }, qmConfig.dedupIntervalMs);
  }

  // Quartermaster supersede sweep (P3, opt-in, OFF by default). Sibling of the dedup
  // timer: each slice pulls a bounded window of older→newest version pairs (entityKey-
  // exact, (project,branch)-scoped), confirms each by cosine ≥ threshold against the
  // newer's centroid, skips protected rows, and links the older as superseded — never
  // hiding it (search demotes). Reuses repVec and the same abort/heartbeat discipline.
  let qmSupersedeTimer: ReturnType<typeof setInterval> | null = null;
  let qmSupersedePromise: Promise<unknown> | null = null;
  if (!opts.readOnly && obsStore && qmConfig.enabled && qmConfig.supersedeEnabled) {
    const qmStore = obsStore;
    qmSupersedeTimer = setInterval(() => {
      if (qmSupersedePromise) return;
      const startedAt = Math.floor(Date.now() / 1000);
      qmSupersedePromise = runQmSupersedeSlice({
        candidates: () => qmStore.supersedeCandidateWindow(qmConfig.supersedeWindow, breathe),
        representativeVector: repVec,
        isProtected: (id) => qmStore.isProtected(id),
        linkSupersede: (older, newer, m) => qmStore.linkSupersede(older, newer, m),
        shouldAbort: () => processBatchPromise != null || (obsQueue?.pendingCount() ?? 0) > 0,
        cfg: qmConfig,
        now: () => Math.floor(Date.now() / 1000),
        yieldToLoop: () => new Promise<void>(r => setImmediate(r)),
      })
        .then(r => {
          qmStore.recordQmRun({ job: 'supersede', startedAt, finishedAt: Math.floor(Date.now() / 1000),
            rowsScanned: r.scanned, merges: r.linked, skippedNoVector: r.skippedNoVector,
            abortedForIngest: r.aborted, errored: false });
          if (r.linked > 0) console.error(`[qm-supersede] linked ${r.linked} stale fact(s)` + (r.aborted ? ' (aborted for ingest)' : ''));
        })
        .catch(err => {
          qmStore.recordQmRun({ job: 'supersede', startedAt, finishedAt: Math.floor(Date.now() / 1000),
            rowsScanned: 0, merges: 0, skippedNoVector: 0, abortedForIngest: false, errored: true });
          console.error('[qm-supersede] ERROR', err);
        })
        .finally(() => { qmSupersedePromise = null; });
    }, qmConfig.dedupIntervalMs);
  }

  // Semantic consolidation — the idle-time pass (Stage 1). Third sibling of the dedup and
  // supersede timers, and deliberately built as a different CANDIDATE FINDER feeding the SAME
  // proven slice: runQmDedupSlice still re-confirms cosine, still skips protected rows, still
  // enforces cross-scope eligibility, still archives rather than deletes, still aborts on
  // ingest. Only the way candidates are discovered changes.
  //
  // It exists because title-gated dedup could never see a fact restated in different words: on
  // a 124k corpus, ZERO semantically-similar pairs reached the cosine confirm at any threshold,
  // because the title gate filtered everything first. Restricted to same-session pairs, where
  // measurement says 83% of high-cosine pairs live and where "one event described twice" is
  // near-definitional. See docs/specs/2026-08-01-semantic-consolidation-findings.md.
  //
  // The timer only CHECKS idleness; the scan is O(n²) over the corpus (~50s measured) and runs
  // solely when ingest is quiet, the queue is empty, no co-session is live, and nothing has
  // happened for semanticMinIdleSeconds. A busy machine simply defers it, which costs nothing.
  let semanticTimer: ReturnType<typeof setInterval> | null = null;
  let semanticPromise: Promise<unknown> | null = null;
  // Hoisted so POST /consolidate can drive the SAME code path the timer drives. `force` skips the
  // idle gate and nothing else — every safety guard (protection, scope, cosine, merge guard,
  // abort-on-ingest) still applies, and a pass already in flight is still never doubled.
  let startSemantic: ((force?: boolean) => Promise<unknown> | null) | null = null;
  // A forced WINDOW, not just a forced run. `consolidate --for 30m` sets this, and until it
  // expires every scheduled tick skips the idle gate — so the passes work the backlog down
  // back-to-back instead of one pass and then silence. Reverts to idle-gated on its own.
  let forceUntilEpochMs = 0;
  /** WHICH pass the current forcing window covers. `--semantic --for 30m` used to arm a global
   *  flag that the forced timer then applied to BOTH passes, so asking for folding also ran the
   *  theme pass — including its model calls — every 30 s. The one-shot start already honoured
   *  `pass=`; only the recurring window did not. */
  let forcedPasses: 'all' | 'semantic' | 'theme' = 'all';
  // A laptop wake counts as activity (idle.ts resumeWatch). 60 s heartbeat, so a sleep over 3 min is detected; one
  // Date.now() compare per tick.
  const RESUME_HEARTBEAT_MS = 60_000;
  const resume = resumeWatch(RESUME_HEARTBEAT_MS);
  const resumeTimer: ReturnType<typeof setInterval> = setInterval(() => { resume.look(); }, RESUME_HEARTBEAT_MS);
  /** BACKLOG sweep window: while set, the semantic pass also considers never-surfaced rows.
   *  Shares the forcing window's deadline and expires with it, so a sweep can never become the
   *  permanent default — the steady-state pass costs 9.9 s, the sweep 247 s. */
  let backlogUntilEpochMs = 0;
  const backlogNow = (): boolean => Date.now() < backlogUntilEpochMs;
  const forcedNow = (pass?: 'semantic' | 'theme'): boolean =>
    Date.now() < forceUntilEpochMs && (pass === undefined || forcedPasses === 'all' || forcedPasses === pass);
  if (!opts.readOnly && obsStore && qmConfig.enabled && qmConfig.semanticEnabled) {
    const semStore = obsStore;
    startSemantic = (force = false) => {
      if (semanticPromise) return null;
      const nowS = Math.floor(Date.now() / 1000);
      const lastActivity = semStore.lastActivityEpoch();
      const idle = isIdle({
        ingestActive: processBatchPromise != null,
        queuePending: obsQueue?.pendingCount() ?? 0,
        // Unknown clock ⇒ Infinity, so a corpus that has never recorded activity still qualifies.
        secondsSinceLastActivity: quietSeconds(nowS, lastActivity, resume.look()),
        activeSessions: opts.activeSessionCount?.() ?? 0,
      }, { minIdleSeconds: qmConfig.semanticMinIdleSeconds });
      if (!force && !forcedNow('semantic') && !idle) return null;
      const settledRun = !force && !forcedNow('semantic');
      const semanticMark = corpusMark(lastActivity);
      if (settledRun && passSettled('semantic', semanticMark)) return null;

      const startedAt = nowS;
      // A BACKLOG sweep does not step aside for ingest.
      //
      // The scheduled pass must: it is unasked-for work and there is always another tick. But the
      // sweep is a bounded, operator-typed command over ~134k rows, and on a working machine the
      // queue is almost never empty — it aborted on its FIRST breath (32 rows in), every time, and
      // could never finish. Yielding is what protects the engine here, not abandoning: the walk
      // breathes every 32 rows and measured a 321 ms worst stall, so ingest keeps running
      // alongside it rather than being starved by it.
      const ingestBusy = () => processBatchPromise != null || (obsQueue?.pendingCount() ?? 0) > 0;
      const sweeping = backlogNow();
      // An abort inside candidates() used to be INVISIBLE: findSemanticGroups returned [], the
      // slice's own loop never ran, and the run recorded "0 scanned, aborted=false" — identical to
      // "there was nothing to fold". Same class of lying diagnostic as the capture/hook-latency
      // bugs in 0.38.9. Record it.
      let abortedInCandidates = false;
      let candidateRows = 0;   // "0 groups" cannot otherwise be told from "the surfaced gate left nothing to read"
      semanticPromise = runQmDedupSlice({
        candidates: () => findSemanticGroups({
          yieldToLoop: () => new Promise<void>(r => setImmediate(r)),
          shouldAbort: () => {
            if (sweeping || !ingestBusy()) return false;
            abortedInCandidates = true;
            return true;
          },
          // semanticWindow is the STEADY-STATE safety cap (50k) — it exists so a corpus ten times
          // this one cannot wedge a scheduled pass. A sweep must not inherit it: the backlog is
          // 133k rows, so a 50k cap silently truncates to the newest third and the sweep converges
          // having folded only what was recent. Observed exactly that: 1,031 rows folded, then a
          // plateau with ~3,000 still foldable further back. The sweep is operator-typed, bounded
          // by the corpus itself, and measured at 247 s / 321 ms worst stall — let it see everything.
          rows: (() => {
            const rs = semStore.sameSessionCandidateRows(sweeping ? Number.MAX_SAFE_INTEGER : qmConfig.semanticWindow, sweeping);
            candidateRows = rs.length;
            return rs;
          })(),
          representativeVector: repVec,
          cosineThreshold: qmConfig.semanticCosineThreshold,
          // The group cap bounds the DOWNSTREAM slice, and for a scheduled pass 200 is right:
          // there is always another tick. A sweep pays ~90 s to scan 134k rows and would then fold
          // only 200 of the ~3,000 groups it just found, re-scanning the lot on the next tick —
          // fifteen times over. The scan is the expensive half; folding is cheap writes with a
          // yield between each. So a sweep keeps what it finds.
          maxGroups: sweeping ? 100_000 : qmConfig.semanticMaxGroups,
          refoldBlocked: semStore.refoldBlockedPredicate(),
        }),
        representativeVector: repVec,
        memberIsProtected: (id) => semStore.isProtected(id),
        mergeGroup: (s, m, at) => semStore.mergeDuplicateGroup(s, m, at, 'semantic'),
        // Idleness was checked once at the top; this is the mid-flight guard for work that
        // ARRIVES during the scan — a prompt landing at minute two must preempt it. Exempt during
        // a sweep, for the same reason as the candidate walk above.
        shouldAbort: () => !sweeping && ingestBusy(),
        cfg: { ...qmConfig, dedupCosineThreshold: qmConfig.semanticCosineThreshold },
        now: () => Math.floor(Date.now() / 1000),
        yieldToLoop: () => new Promise<void>(r => setImmediate(r)),
      })
        .then(r => {
          semStore.recordQmRun({ job: 'semantic', startedAt, finishedAt: Math.floor(Date.now() / 1000),
            rowsScanned: r.scanned, merges: r.merges, skippedNoVector: r.skippedNoVector,
            abortedForIngest: r.aborted || abortedInCandidates, errored: false });
          const gaveUp = r.aborted || abortedInCandidates;
          if (settledRun && !gaveUp && r.merges === 0) passSettledAt.set('semantic', semanticMark);
          if (r.merges > 0 || gaveUp || !settledRun) {   // a forced run always says what it saw
            console.error(`[qm-semantic] folded ${r.merges} restatement(s) from ${r.scanned} group(s) in ${candidateRows} candidate row(s)`
              + (gaveUp ? ' — ABORTED for ingest before finishing' : '')
              + (sweeping ? ' (backlog sweep)' : ''));
          }
        })
        .catch(err => {
          semStore.recordQmRun({ job: 'semantic', startedAt, finishedAt: Math.floor(Date.now() / 1000),
            rowsScanned: 0, merges: 0, skippedNoVector: 0, abortedForIngest: false, errored: true });
          console.error('[qm-semantic] ERROR', err);
        })
        .finally(() => { semanticPromise = null; });
      return semanticPromise;
    };
    semanticTimer = setInterval(() => { startSemantic?.(); }, qmConfig.semanticCheckIntervalMs);
  }

  // Themes (Stage 2) — the same idle window, deliberately AFTER the fold pass. Stage 1 removes
  // same-session restatements first, so the clusterer sees one row per event and a cluster is
  // genuinely "this fact was learned in N different sessions" rather than "one session said it
  // three ways". Needs a summarizer: with no transport there is nobody to write the theme.
  //
  // Every model call is a cost the other passes do not have, so this one is bounded hard
  // (themeMaxClusters per pass) and the judge is free to decline all of them. Declining is the
  // expected outcome for most clusters — see theme-judge.ts.
  let themeTimer: ReturnType<typeof setInterval> | null = null;
  let themePromise: Promise<unknown> | null = null;
  let startTheme: ((force?: boolean) => Promise<unknown> | null) | null = null;
  if (!opts.readOnly && obsStore && summarizerTransport && qmConfig.enabled && qmConfig.themeEnabled) {
    const themeStore = obsStore;
    const judge = buildThemeJudge(summarizerTransport);
    startTheme = (force = false) => {
      // Only a theme run blocks a theme run. Gating on semanticPromise as well starved this
      // pass outright: both timers share semanticCheckIntervalMs, the semantic one is registered
      // first and assigns its promise synchronously, so every tick where folding had ANY work to
      // do skipped themes entirely. They read the same corpus but write disjoint rows — a fold
      // archives into an existing survivor, a theme mints a new row — and both take their own
      // transactions, so concurrency is safe.
      if (themePromise) return null;
      const nowS = Math.floor(Date.now() / 1000);
      const lastActivity = themeStore.lastActivityEpoch();
      const idle = isIdle({
        ingestActive: processBatchPromise != null,
        queuePending: obsQueue?.pendingCount() ?? 0,
        secondsSinceLastActivity: quietSeconds(nowS, lastActivity, resume.look()),
        activeSessions: opts.activeSessionCount?.() ?? 0,
      }, { minIdleSeconds: qmConfig.semanticMinIdleSeconds });
      if (!force && !forcedNow('theme') && !idle) return null;
      const settledThemeRun = !force && !forcedNow('theme');
      const themeMark = corpusMark(lastActivity);
      if (settledThemeRun && passSettled('theme', themeMark)) return null;
      let coRetrievalFailed = false;

      const startedAt = nowS;
      // Load the co-retrieval evidence ONCE per pass. This is the signal that makes a theme a
      // theme rather than a vocabulary match: two observations the user keeps pulling up in the
      // same breath are one topic whatever words they use. It comes from the recall audit log,
      // which has been accumulating since long before this pass existed — 355k pairs over 20k
      // observations on the reference corpus. Reading it costs I/O, but the pass is rare and
      // already does a whole-corpus scan.
      // Same reporting trap as the semantic pass: an abort inside clusters() returns [] and
      // runThemePass never enters its loop, so the run records "0 considered, aborted=false" —
      // identical to "the corpus had nothing to propose". Declared out here because the .then()
      // that records the run is chained OUTSIDE the async body below.
      let clusterWalkAborted = false;
      const themeSweeping = backlogNow();
      themePromise = (async () => {
        // NO project filter — deliberately, and it is not the same dimension as it looks.
        //
        // loadDreamInputs' projectId filters the recall EVENT's project_id (the project the query
        // was made from) against what is passed here — the WORKER's id, which is 'default' on a
        // normal install. Observations carry their own project_id, and findThemeClusters already
        // partitions candidates by (project_id, branch), so cross-project evidence cannot produce
        // a cross-project cluster: membership is enforced downstream regardless.
        //
        // Passing opts.projectId therefore did not scope the evidence to the cluster's project, it
        // scoped it to recalls tagged 'default' — 16.4% of the audit log — and threw away the rest,
        // INCLUDING every recall of the two busiest real projects (16.8% and 3.9%). Measured
        // 2026-08-10: 20,321 co-occurrence pairs instead of 49,395, so clusters in the busiest
        // projects were scored on evidence that excluded their own project's recalls. Unfiltered:
        // 18 clusters instead of 16, and the new ones belonged to the busiest project.
        // docToObs from document paths, paged: the json_extract map in load.ts also mapped 12,797 claude-mem import
        // chunks (observation:<their id>:…) onto OUR observation of the same number, crediting their recalls to
        // unrelated rows.
        const dream = await meta.observationIdsByChunk(breathe)
          .then(docToObs => loadDreamInputs(0, undefined, { docToObs, skipObservations: true, yieldToLoop: breathe }))
          .catch((err: unknown) => {
            // NEVER swallow this. When the load fails, every co-retrieval score is 0, every cluster is rejected for
            // lack of evidence, and the pass reports "0 considered" — indistinguishable from a genuinely clean corpus.
            coRetrievalFailed = true;
            console.error('[qm-theme] co-retrieval load FAILED — no themes can form until this is fixed:',
              err instanceof Error ? err.message : err);
            return null;
          });
        // Each read below is 70-230 ms on the dev store; run back to back with the co-retrieval parse and the first
        // seeds they were one 2.1 s block (2026-09-30). A breath between them.
        await breathe();
        const surfaces = themeStore.surfaceCounts();
        await breathe();
        // Evidence adjacency, built once per pass from the same map coRetrieval reads. This is the
        // index that lets the clusterer walk the 44,100 pairs that could possibly be cluster edges
        // instead of the 1.46 BILLION comparisons the (project, branch) cross-product implies.
        const neighbours = new Map<number, number[]>();
        if (dream) {
          for (const key of dream.coOccurrence.keys()) {
            const sep = key.indexOf(':');
            const a = Number(key.slice(0, sep)), b = Number(key.slice(sep + 1));
            if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
            (neighbours.get(a) ?? neighbours.set(a, []).get(a)!).push(b);
            (neighbours.get(b) ?? neighbours.set(b, []).get(b)!).push(a);
          }
        }
        const coRetrieval = (a: number, b: number): number => {
          if (!dream) return 0;                       // no audit log ⇒ no evidence ⇒ no themes
          const n = dream.coOccurrence.get(pairKey(a, b)) ?? 0;
          return n === 0 ? 0 : coRetrievalSimilarity(n, surfaces.get(a) ?? 0, surfaces.get(b) ?? 0);
        };
        await breathe();
        const protectedIds = themeStore.protectedLiveIds();
        return runThemePass({
        clusters: () => findThemeClusters({
          // Housekeeping runs on the engine thread: breathe, and let ingest preempt. Without
          // these the walk is one synchronous block that outlives the heartbeat window.
          yieldToLoop: () => new Promise<void>(r => setImmediate(r)),
          // A BACKLOG sweep does not step aside for ingest — same reasoning as the semantic
          // sweep, and the same bug when it was missing: it aborted on its first breath on a
          // working machine and reported "0 considered" for it. Yielding protects the engine here,
          // not abandoning.
          shouldAbort: () => {
            if (themeSweeping) return false;
            if (processBatchPromise == null && (obsQueue?.pendingCount() ?? 0) === 0) return false;
            clusterWalkAborted = true;
            return true;
          },
          // themeWindow is the steady-state cap; a sweep must not inherit it. The semantic sweep
          // learned this the hard way — a 50,000 cap over a 130k backlog truncates to the newest
          // third and then LOOKS converged. Affordable now that the walk is evidence-driven.
          rows: themeStore.themeCandidateRows(
            themeSweeping ? Number.MAX_SAFE_INTEGER : qmConfig.themeWindow, themeSweeping),
          representativeVector: repVec,
          cosineThreshold: qmConfig.themeCosineThreshold,
          minMembers: qmConfig.themeMinMembers,
          maxClusters: qmConfig.themeMaxClusters,
          isProtected: (id) => protectedIds.has(id),
          coRetrieval,
          coRetrievalNeighbours: (id) => neighbours.get(id) ?? [],
          // Refusals expire after a week: the corpus moves, a cluster gains members, and a
          // judgement made against two observations may go the other way against four.
          declined: themeStore.recentThemeDeclines(nowS - 7 * 86400),
          clusterKey: (ids) => ObservationsStore.clusterKey(ids),
        }),

        judge,
        // Remember the refusal. Without this the pass re-judged its own stable head every tick:
        // 75 runs overnight, 279 clusters considered, 279 declined, 0 written — the same 5
        // clusters 56 times over, at one model call each.
        recordDecline: (ids) => themeStore.recordThemeDecline(ids, Math.floor(Date.now() / 1000)),
        // Files the theme in the CLUSTER's own (project_id, branch), not the worker's — every
        // member shares that scope by construction. Passing opts.projectId with branch:null
        // filed cross-project themes under whatever the worker happened to run as.
        //
        // Then INDEXES it. createTheme is a raw INSERT: without this the theme has no chunks,
        // no vectors and no meta document, so it is invisible to /search, to /inject/context
        // and to repVec — while its members are archived and therefore dropped from those same
        // surfaces. The pass would have removed N observations from retrieval and put nothing
        // reachable in their place. Indexing failure re-throws so runThemePass counts it as
        // failed rather than reporting a theme nobody can find.
        createTheme: async (draft, memberIds, scope) => {
          const themeId = themeStore.createTheme(draft, memberIds, {
            project_id: scope.project_id, branch: scope.branch,
            atEpoch: Math.floor(Date.now() / 1000),
          });
          const row = themeStore.findById(themeId);
          if (row) await ingestObservation(row);
          return themeId;
        },
        shouldAbort: () => !themeSweeping
          && (processBatchPromise != null || (obsQueue?.pendingCount() ?? 0) > 0),
        // Only a FORCED run waits. A scheduled one steps aside and comes round again shortly;
        // a forced one was explicitly asked for, so abandoning its whole tick to a queue that is
        // almost never empty on a working machine made `--for` report zeros it never earned.
        ...((force || forcedNow('theme')) ? {
          waitForQuiet: async () => {
            const deadline = Date.now() + 60_000;
            while (Date.now() < deadline) {
              await new Promise(r => setTimeout(r, 1000));
              if (processBatchPromise == null && (obsQueue?.pendingCount() ?? 0) === 0) return true;
            }
            return false;
          },
        } : {}),
        yieldToLoop: () => new Promise<void>(r => setImmediate(r)),
        });
      })()
        .then(r => {
          themeStore.recordQmRun({ job: 'theme', startedAt, finishedAt: Math.floor(Date.now() / 1000),
            rowsScanned: r.clustersConsidered, merges: r.themesWritten, skippedNoVector: r.declined,
            abortedForIngest: r.aborted || clusterWalkAborted, errored: r.failed > 0 });
          const gaveUp = r.aborted || clusterWalkAborted;
          if (settledThemeRun && !gaveUp && !coRetrievalFailed && r.failed === 0 && r.themesWritten === 0) passSettledAt.set('theme', themeMark);
          if (r.themesWritten > 0 || gaveUp) {
            console.error(`[qm-theme] considered ${r.clustersConsidered}, wrote ${r.themesWritten}, declined ${r.declined}`
              + (gaveUp ? ' — ABORTED for ingest before finishing the cluster walk' : ''));
          }
        })
        .catch(err => {
          themeStore.recordQmRun({ job: 'theme', startedAt, finishedAt: Math.floor(Date.now() / 1000),
            rowsScanned: 0, merges: 0, skippedNoVector: 0, abortedForIngest: false, errored: true });
          console.error('[qm-theme] ERROR', err);
        })
        .finally(() => { themePromise = null; });
      return themePromise;
    };
    themeTimer = setInterval(() => { startTheme?.(); }, qmConfig.semanticCheckIntervalMs);
  }

  // The forced-window ticker. A separate, fast timer rather than re-arming the scheduled ones:
  // it does nothing at all unless a window is open, and the starters already refuse to double a
  // pass in flight, so the only cost when idle-gated is one cheap comparison every 30s.
  //
  // This is what makes `--for` mean what it says. The scheduled interval is 10 minutes, so a
  // 10-minute window inheriting it bought one extra pass; at this cadence the window actually
  // grinds the backlog down.
  let forcedTimer: ReturnType<typeof setInterval> | null = null;
  if (!opts.readOnly && (startSemantic || startTheme)) {
    forcedTimer = setInterval(() => {
      if (!forcedNow()) return;
      if (forcedNow('semantic')) startSemantic?.();
      if (forcedNow('theme')) startTheme?.();
    }, qmConfig.forcedTickMs);
  }

  // Promotion (opt-in, OFF by default). Sibling of the Quartermaster auto-dedup
  // timer: each tick pulls a bounded window of durable, high-signal, not-yet-promoted
  // observations, runs ONE judge pass deciding curated-worthy vs ephemeral, writes
  // survivors into curated memory via the shared writeMemory() (NO cwd ⇒ rememberDir),
  // and marks each promoted so a re-run never re-promotes it. Skips — not queues — if
  // a prior run is still in flight, and yields if ingest/batch work is active.
  let promotionTimer: ReturnType<typeof setInterval> | null = null;
  let promotionPromise: Promise<unknown> | null = null;
  if (!opts.readOnly && obsStore && summarizerTransport && promotionConfig.mode !== 'off') {
    const promoStore = obsStore;
    const transport = summarizerTransport;
    const rememberDir = process.env[ENV_REMEMBER_DIR] ?? DEFAULT_REMEMBER_DIR;
    const dedupThreshold = Number(process.env[ENV_REMEMBER_DEDUP_THRESHOLD]) || DEFAULT_REMEMBER_DEDUP_THRESHOLD;
    const judge = buildPromotionJudge(transport);
    promotionTimer = setInterval(() => {
      if (promotionPromise) return;                                  // skip, not queue
      if (processBatchPromise != null || (obsQueue?.pendingCount() ?? 0) > 0) return; // ingest preempts
      const deps: PromotionDeps = {
        candidates: () => promoStore.promotionCandidates({ limit: promotionConfig.maxPerRun * 4, minRecall: promotionConfig.minRecall }),
        judge,
        writeMemory: (input) => writeMemory(input, {
          ingest,
          embed: (texts) => embedder.embed(texts, 'document', { source: 'remember' }),
          searchMemory,
          generate: transport,
          registerSelfWrite,
          rememberDir,
          dedupThreshold,
        }),
        markPromoted: (id, at) => promoStore.markPromoted(id, at),
        // v23: a live run must remember its own "no", or it re-judges the same head forever.
        markDeclined: (id, at) => promoStore.markDeclined(id, at),
        recordShadow: (v) => promoStore.recordShadowVerdict(v),
        cfg: promotionConfig,
        now: () => Math.floor(Date.now() / 1000),
        log: (line) => console.error(line),
      };
      promotionPromise = runPromotionSlice(deps)
        .then(r => {
          if (r.promoted > 0 || r.errored > 0) {
            console.error(`[promote] run: scanned ${r.scanned}, promoted ${r.promoted}, skipped ${r.skipped}, errored ${r.errored}`);
          }
        })
        .catch(err => console.error('[promote] ERROR', err))
        .finally(() => { promotionPromise = null; });
    }, promotionConfig.intervalMs);
  }

  const PENDING_RETRY_TICK_MS = 60_000;
  const PENDING_BATCH = 25;

  async function processPendingEmbed(limit: number): Promise<{ retried: number; embedded: number }> {
    if (!pendingEmbed) return { retried: 0, embedded: 0 };
    // Paused for wasted tokens: touch nothing, so no row loses an attempt for a request that was never sent.
    if (embedder.pausedUntilMs()) return { retried: 0, embedded: 0 };
    const due = pendingEmbed.listDue(limit);
    if (due.length === 0) return { retried: 0, embedded: 0 };

    // Look up the chunk text from meta. Stale rows (chunk no longer exists)
    // are dropped; remaining rows are re-embedded as a single batch.
    const staleIds: number[] = [];
    const liveRows: typeof due = [];
    const texts: string[] = [];
    for (const row of due) {
      const lookup = meta.getChunkById(row.chunk_id);
      // Gone, or a chunk of a file ingest now refuses (see isUnembeddableChunk): drop the row, send nothing.
      if (!lookup || isUnembeddableChunk(lookup.document.channel, lookup.document.source_path, lookup.chunk.text)) {
        staleIds.push(row.id);
        continue;
      }
      liveRows.push(row);
      texts.push(lookup.chunk.text);
    }
    if (staleIds.length > 0) pendingEmbed.markEmbedded(staleIds);
    if (liveRows.length === 0) return { retried: due.length, embedded: 0 };

    // A failed batch is retried in halves until the failing chunk stands alone (embedIsolating): one chunk
    // the embedder can never take used to fail its whole batch of 25 on every tick.
    const textOf = new Map(liveRows.map((row, i) => [row.id, texts[i]!]));
    const splittable = (err: Error) => err instanceof EmbedderInputTooLarge || isPerInputEmbedError(err);
    const { embedded, failed } = await embedIsolating(
      liveRows,
      async rows => assertUsableEmbeddings(await embedder.embed(rows.map(r => textOf.get(r.id)!), 'document', { source: 'pending-retry', patient: true })),
      splittable,
    );
    // Re-check after the await: a chunk replaced while its embed was in flight must not get a vector
    // (it would be an orphan the moment it landed).
    const stillLive = embedded.filter(({ row }) => meta.getChunkById(row.chunk_id));
    let stored = 0;
    try {
      await vector.add(collectionName, stillLive.map(({ row, embedding }) => ({ id: row.chunk_id, embedding })));
      pendingEmbed.markEmbedded(embedded.map(e => e.row.id));
      stored = stillLive.length;
    } catch (err) {
      pendingEmbed.markRetried(embedded.map(e => e.row.id), (err as Error).message);
    }
    for (const { row, error, alone } of failed) {
      if (error instanceof EmbedderPaused) continue;   // paused mid-pass: never sent, so it costs the row nothing
      if (alone && error instanceof EmbedderInputTooLarge) {
        // Permanent: the stored chunk text won't change on retry. Pop it from the queue (FTS still
        // serves it; vector search misses) so it doesn't loop forever.
        console.error(
          `[pending-embed] dropping permanently oversized chunk ${row.chunk_id}: ` +
          `${error.tokensEstimated} tok > ${error.tokensLimit} limit. ` +
          `Vector search will miss this chunk; FTS still works.`,
        );
        pendingEmbed.markEmbedded([row.id]);
      } else if (alone && splittable(error) && embedded.length > 0 && row.retries + 1 >= PENDING_EMBED_MAX_ATTEMPTS) {
        // Only when this chunk failed alone AND others embedded in the same pass: a wrong model name is an
        // HTTP 400 for every input, and that must never park the whole queue.
        console.error(
          `[pending-embed] parking chunk ${row.chunk_id} (${row.source_path}) after ${row.retries + 1} failed attempts: ` +
          `${error.message}. Keyword search still finds it; it is retried once a day.`,
        );
        pendingEmbed.park([row.id], error.message);
      } else if (shouldParkAfterTimeouts(error, row.retries)) {
        console.error(
          `[pending-embed] parking chunk ${row.chunk_id} (${row.source_path}) after ${row.retries + 1} timed-out attempts. ` +
          `Keyword search still finds it; it is retried once a day.`,
        );
        pendingEmbed.park([row.id], error.message);
      } else {
        // Record WHY. A bare retry count rendered as "19 failed" in the cockpit and the
        // operator had to read worker.log to learn it was a Voyage free-tier rate limit —
        // a setting they could change, not a defect. The queue was working the whole time.
        pendingEmbed.markRetried([row.id], error.message);
      }
    }
    return { retried: due.length, embedded: stored };
  }

  let pendingTickTimer: ReturnType<typeof setInterval> | null = null;
  if (!opts.readOnly && pendingEmbed && !opts.skipEmbed) {
    // One pass at a time: a pass that splits a failed batch makes several embed calls, and a second tick
    // starting meanwhile would embed the same rows again and count each failure twice.
    let pendingTickBusy = false;
    pendingTickTimer = setInterval(() => {
      if (pendingTickBusy) return;
      pendingTickBusy = true;
      processPendingEmbed(PENDING_BATCH).catch(err => console.error('[pe-tick]', err))
        .finally(() => { pendingTickBusy = false; });
    }, opts.pendingEmbedTickMs ?? PENDING_RETRY_TICK_MS);
  }

  type ChannelFilters = {
    memory_type?: string;
    skill_id?: string;
    obs_type?: string;
    files?: string[];
  };

  // Recency decay for the OBSERVATION channel only — memory and skill
  // are user-authored canonical knowledge that doesn't go stale, but
  // auto-captured session observations do (yesterday's "we use voyage-4-nano"
  // is superseded by today's "we switched to voyage-4-lite"). Half-life
  // controls how quickly old chunks lose ranking weight without disappearing.
  // Default 90 days = an observation from 90 days ago competes with one from
  // today at 50% of its semantic score. Set to 0 to disable.
  const HALF_LIFE_DAYS = Number(process.env.CAPTAIN_MEMO_OBSERVATION_HALF_LIFE_DAYS ?? 90);
  const HALF_LIFE_MS = HALF_LIFE_DAYS * 24 * 3600 * 1000;
  const applyRecencyDecay = <T extends { id: string; score: number }>(items: T[]): T[] => {
    if (HALF_LIFE_DAYS <= 0) return items;
    const now = Date.now();
    const decayed = items.map(item => {
      const lookup = meta.getChunkById(item.id);
      if (!lookup || lookup.document.channel !== 'observation') return item;
      const m = lookup.chunk.metadata as Record<string, unknown>;
      const epochS = (typeof m.created_at_epoch === 'number' ? m.created_at_epoch : null)
        ?? lookup.document.mtime_epoch;
      if (!epochS) return item;
      const ageMs = now - epochS * 1000;
      if (ageMs <= 0) return item;
      const decay = Math.exp(-Math.LN2 * ageMs / HALF_LIFE_MS);
      return { ...item, score: item.score * decay };
    });
    decayed.sort((a, b) => b.score - a.score);
    return decayed;
  };
  const searchWithRecency = async (embedding: number[], query: string, k: number, config: RankConfig) => {
    const branchBoostEnabled = process.env.CAPTAIN_MEMO_BRANCH_BOOST !== '0';
    const currentBranch = branchBoostEnabled ? detectBranchSyncCached(process.cwd()) : null;
    const raw = await searcher.search(embedding, query, k, {
      currentBranch,
      rrfK: config.rrfK,
      perStrategyTopK: config.perStrategyTopK,
      fusionMode: config.fusionMode,
      vectorWeight: config.vectorWeight,
      keywordWeight: config.keywordWeight,
      properNounBoost: config.properNounBoost,
      properNounBoostWeight: config.properNounBoostWeight,
    });
    // Tide (when enabled) re-ranks INSIDE searcher.search, before truncation — so
    // skip the flat recency decay here to avoid double-applying. Disabled ⇒ today's path.
    return tideConfig.enabled ? raw : applyRecencyDecay(raw);
  };

  /** A search hit's snippet: redacted, THEN cut to 600 chars — cut first, a secret split by the cap no longer matches.
   *  get_full stays the explicit way to read the real value. */
  const searchSnippet = (text: string): string => redactSecrets(text).text.slice(0, 600);
  /** A search hit's title and metadata labels (the frontmatter name / description, an observation title, a section
   *  heading) redacted too: the whole hit goes to the model, and a heading or first line can be the secret. doc_id and
   *  source_path are get_full's lookup keys and stay. A copy: `m` is the stored chunk metadata. */
  const redactHitLabels = <T extends { title: string; metadata: Record<string, unknown> }>(h: T): T => {
    const metadata = { ...h.metadata };
    for (const k of ['name', 'description', 'title', 'section_title']) {
      const v = metadata[k];
      if (typeof v === 'string') metadata[k] = redactSecrets(v).text;
    }
    return { ...h, title: redactSecrets(h.title).text, metadata };
  };

  const searchByChannel = async (
    query: string,
    channel: 'memory' | 'skill' | 'capability' | 'observation',
    topK: number,
    filters: ChannelFilters,
    config: RankConfig,
  ) => {
    let embedding: number[] = [];
    if (!opts.skipEmbed) {
      try {
        const out = await embedder.embed([query], 'query');
        embedding = out[0] ?? [];
      } catch {
        // fall back to keyword-only on embed failure
      }
    }
    // Channel-scoped search filters POST-fusion. With ~87K observations and
    // only ~279 memory chunks, a 3x multiplier rarely surfaces ANY memory in
    // the candidate pool — we'd ask for top-15 globally and get all
    // observations, leaving 0 after the channel filter. Pull a much larger
    // candidate pool so small channels still get representation. TODO: push
    // channel filter down to SQL/vector layer for proper efficiency.
    const candidatePool = Math.max(topK * 20, 200);
    const fused = await searchWithRecency(embedding, query, candidatePool, config);
    const results: Array<{
      doc_id: string;
      source_path: string;
      title: string;
      snippet: string;
      score: number;
      channel: string;
      metadata: Record<string, unknown>;
    }> = [];
    for (const f of fused) {
      const lookup = meta.getChunkById(f.id);
      if (!lookup) continue;
      if (lookup.document.channel !== channel) continue;

      const m = lookup.chunk.metadata as Record<string, unknown>;
      if (filters.memory_type !== undefined && m.memory_type !== filters.memory_type) continue;
      if (filters.skill_id !== undefined && m.skill_id !== filters.skill_id) continue;
      if (filters.obs_type !== undefined && m.type !== filters.obs_type) continue;
      if (filters.files !== undefined && filters.files.length > 0) {
        const filesList = (m.files_modified ?? m.files_read ?? []) as string[];
        const hasMatch = filters.files.some(file => filesList.includes(file));
        if (!hasMatch) continue;
      }

      results.push(redactHitLabels({
        doc_id: lookup.chunk.chunk_id,
        source_path: lookup.document.channel === 'capability'
          ? `capability:${String(m.source_agent ?? 'unknown')}/${String(m.name ?? m.capability_id ?? 'unknown')}`
          : lookup.document.source_path,
        title: (m.section_title ?? m.filename_id ?? m.title ?? m.name ?? 'Untitled') as string,
        snippet: searchSnippet(lookup.chunk.text),
        score: f.score,
        channel: lookup.document.channel,
        metadata: m,
      }));
      if (results.length >= topK) break;
    }
    return results;
  };

  /**
   * Bump the per-source retrieval counter on any observation rows surfaced by
   * a search/inject response. Empty-safe and exception-safe — a write failure
   * here must never bubble up and fail the originating request, since the
   * tracking signal is auxiliary, not load-bearing.
   *
   * `source` tags the call site so /stats can break out auto-injection vs
   * explicit search vs full-content drill. Non-observation results contribute
   * no ids and are naturally filtered out (only items with a numeric
   * metadata.observation_id are counted).
   */
  /**
   * Shared post-filter for surfacing paths: extract observation ids, ask `lookup`
   * which to drop, and remove them. Non-observation hits (no observation_id) are
   * always kept. obsStore-guarded, so `lookup` only runs when the store exists.
   */
  const dropByLookup = <T extends { metadata: Record<string, unknown> }>(
    items: T[], lookup: (ids: number[]) => Set<number>,
  ): T[] => {
    if (!obsStore || items.length === 0) return items;
    const ids: number[] = [];
    for (const item of items) {
      const oid = item.metadata?.observation_id;
      if (typeof oid === 'number' && Number.isInteger(oid) && oid > 0) ids.push(oid);
    }
    if (ids.length === 0) return items;
    const drop = lookup(ids);
    if (drop.size === 0) return items;
    return items.filter(item => {
      const oid = item.metadata?.observation_id;
      return !(typeof oid === 'number' && drop.has(oid));
    });
  };

  /**
   * Drop hits whose backing observation has been archived (folded into a survivor by
   * dedup). Applied to every surfacing path — search and the auto-injection hook — so
   * archived duplicates stop appearing without deleting their vectors (reversible).
   * Distinct from Tide dormancy (dropSunkForAutoInject) below.
   */
  const dropArchived = <T extends { metadata: Record<string, unknown> }>(items: T[]): T[] =>
    dropByLookup(items, ids => obsStore!.hiddenAmong(ids));   // archived, or deleted by a forget whose index cleanup is still running

  /**
   * Demote (never drop) hits whose backing observation has been superseded by a newer
   * version (P3). Multiplies their score by `penalty` (<1) and re-sorts. No-op when the
   * penalty is ≥ 1 (legacy/disabled) or nothing in view is superseded. Applied only to
   * observation-bearing surfaces; memory/skill hits carry no observation_id so it is inert
   * there by construction (not wired). Distinct from dropArchived (which hides folded dupes).
   */
  const demoteSuperseded = <T extends { score: number; metadata: Record<string, unknown> }>(
    items: T[], penalty: number,
  ): T[] => {
    if (!obsStore || penalty >= 1 || items.length === 0) return items;
    const ids: number[] = [];
    for (const item of items) {
      const oid = item.metadata?.observation_id;
      if (typeof oid === 'number' && Number.isInteger(oid) && oid > 0) ids.push(oid);
    }
    if (ids.length === 0) return items;
    return applySupersedeDemotion(items, obsStore.supersededAmong(ids), penalty);
  };

  /**
   * Auto-inject ONLY: drop *sunk* observations (Tide dormant/archived) so the default
   * injected context shows live memory, not ebbed rows. Unlike dropArchived this never
   * touches /search — a sunk row stays reachable there (down-ranked by buoyancy) and
   * one recall re-floats it. No-op unless tiering is enabled.
   */
  const dropSunkForAutoInject = <T extends { metadata: Record<string, unknown> }>(items: T[]): T[] =>
    tideConfig.tieringEnabled ? dropByLookup(items, ids => obsStore!.sunkAmong(ids)) : items;

  const bumpRetrievalFromResults = (
    items: Array<{ metadata: Record<string, unknown> }>,
    source: import('../shared/types.ts').RetrievalSource,
  ): void => {
    if (items.length === 0) return;
    const ids: number[] = [];
    for (const item of items) {
      const oid = item.metadata?.observation_id;
      if (typeof oid === 'number' && Number.isInteger(oid) && oid > 0) {
        ids.push(oid);
      }
    }
    applyBump(ids, source, opts.onRetrievalBump, obsStore ?? undefined);
    invalidateStats(); // retrieval bumps change /stats recall counts — serve fresh next call
  };
  const relayedBump = (ids: number[], source: import('../shared/types.ts').RetrievalSource): void => {
    obsStore!.bumpRetrieval(ids, source);
    invalidateStats();
  };

  // Local "search everything" → Hit[]. Backs POST /search/all. LOCAL channels only.
  const localSearchAll = async (query: string, topK: number, config: RankConfig): Promise<Hit[]> => {
    let embedding: number[] = [];
    if (!opts.skipEmbed) {
      try { const out = await embedder.embed([query], 'query'); embedding = out[0] ?? []; }
      catch { /* keyword fallback */ }
    }
    const fused = await searchWithRecency(embedding, query, topK, config);
    const results = fused.map(f => {
      const lookup = meta.getChunkById(f.id);
      if (!lookup) return null;
      const { chunk, document } = lookup;
      const titleMeta = chunk.metadata as Record<string, unknown>;
      return redactHitLabels({
        doc_id: chunk.chunk_id,
        source_path: document.channel === 'capability'
          ? `capability:${String(titleMeta.source_agent ?? 'unknown')}/${String(titleMeta.name ?? titleMeta.capability_id ?? 'unknown')}`
          : document.source_path,
        title: (titleMeta.section_title ?? titleMeta.filename_id ?? titleMeta.title ?? titleMeta.name ?? 'Untitled') as string,
        snippet: searchSnippet(chunk.text),
        score: f.score,
        channel: document.channel,
        metadata: chunk.metadata as Record<string, unknown>,
      });
    }).filter((r): r is NonNullable<typeof r> => r !== null);
    return demoteSuperseded(dropArchived(results), config.supersedePenalty) as Hit[];
  };

  // Local full-doc lookup → `{ content, metadata }` or null. Backs POST /get_full (local id).
  const localGetFull = (
    docId: string,
  ): { content: string; metadata: Record<string, unknown>; observationMeta: Record<string, unknown> } | null => {
    const result = meta.getChunkById(docId);
    if (!result) return null;
    // Same hide as search: a Forget deletes the row at once but its index document goes behind the reply (paced), and
    // an archived duplicate stays hidden; neither may be read back through a chunk id.
    if (dropArchived([{ metadata: result.chunk.metadata }]).length === 0) return null;
    const skill = result.document.channel === 'skill'
      ? meta.getSkillByDocumentId(result.document.id)
      : null;
    const capability = result.document.channel === 'capability'
      ? meta.getCapabilityByDocumentId(result.document.id)
      : null;
    return {
      content: skill?.raw_content ?? result.chunk.text,
      metadata: {
        ...result.chunk.metadata,
        ...result.document.metadata,
        source_path: capability
          ? `capability:${capability.source_agent}/${capability.name}`
          : result.document.source_path,
        ...(skill ? {
          skill_ref: skill.skill_ref,
          skill_id: skill.skill_id,
          skill_name: skill.name,
          description: skill.description,
          source_agent: skill.source_agent,
          content_sha: skill.content_sha,
          warnings: skill.warnings,
          advisory: true,
        } : {}),
        ...(capability ? {
          capability_ref: capability.capability_ref,
          capability_id: capability.capability_id,
          capability_name: capability.name,
          description: capability.description,
          version: capability.version,
          source_agent: capability.source_agent,
          provider: capability.provider,
          operations: capability.operations,
          interfaces: capability.interfaces,
          content_sha: capability.content_sha,
          warnings: capability.warnings,
          executable: false,
          execution: { mode: 'delegate', runtime: capability.source_agent },
        } : {}),
      },
      // The chunk metadata alone (carries observation_id) — used for the retrieval `drill` bump.
      observationMeta: result.chunk.metadata,
    };
  };

  // work_set / work_clear act only on the CALLER's own session (`by`, sent by the MCP tools): the same id, or the same
  // AI process (`pid`, sent by the MCP tools, else the caller's stored claim's): a Claude /clear or resume changes the id,
  // and a Codex or Gemini MCP server's id differs from its hook's. A claim with no pid (Windows, or an older hook) stays
  // open to any caller, since nothing pairs it. Not auth: a raw HTTP caller can still send anything.
  const callersOwnSession = (by: string, sid: string, pid?: unknown): boolean => {
    if (by === sid) return true;
    const target = getWorkNote(meta, sid);
    if (target && typeof target.pid !== 'number') return true;
    const a = typeof pid === 'number' ? pid : getWorkNote(meta, by)?.pid;
    return typeof a === 'number' && a === target?.pid;
  };
  const notYourSession = (sid: string): Response => Response.json({
    ok: false, error: 'not_your_session',
    details: `work_set and work_clear act only on your own session, and ${sid} is not yours. Omit session_id to use your own; tell the user which session holds it.`,
  }, { status: 403 });
  /** The POST /reindex pass in flight, or null. Per worker instance on purpose: a restarted writer has lost its pass. */
  let reindexRunning: { started_at_ms: number; channel: string; force: boolean } | null = null;
  const handler = async (req: Request): Promise<Response> => {
    try {
      const url = new URL(req.url);
      if (req.method === 'GET' && url.pathname === '/health') {
        return Response.json({ healthy: true });
      }
      if (req.method === 'GET' && url.pathname === '/test/block' && process.env.CAPTAIN_MEMO_ENABLE_TEST_ENDPOINTS === '1') {
        const ms = Math.min(30_000, Number(url.searchParams.get('ms') ?? 1000));
        const until = Date.now() + ms;
        while (Date.now() < until) { /* deliberately block the engine event loop */ }
        return Response.json({ blocked_ms: ms });
      }
      if (req.method === 'POST' && url.pathname === '/shutdown') {
        // Graceful-stop hook for a supervisor (the Windows Scheduled-Task manager,
        // or `upgrade`/`vacuum` which need SQLite locks released before mutating).
        // Reply first, then exit on the next tick so the response flushes. Stores
        // are WAL-backed and queues persist to disk, so process.exit is safe — the
        // OS releases the file locks and pending work resumes on restart.
        setTimeout(() => process.exit(0), 100);
        return Response.json({ stopping: true });
      }
      // ── Work-coordination board ──────────────────────────────────────────
      // A session publishes a transient "I'm working on X, touching these files" LEASE; concurrent agents on
      // the SAME captain (cross-AI — they all share THIS worker) see it immediately. Notes are kv-backed leases,
      // lazily reaped on read, so a crashed session never leaves a ghost claim.
      if (req.method === 'POST' && url.pathname === '/worknote/set') {
        const body = (await req.json().catch(() => null)) as (Partial<SetWorkNoteInput> & { by?: unknown }) | null;
        if (!body || typeof body.session_id !== 'string' || body.session_id.trim() === '') {
          return Response.json({ error: 'invalid_request', details: 'session_id required' }, { status: 400 });
        }
        if (typeof body.by === 'string' && body.by && !callersOwnSession(body.by, body.session_id, body.pid)) return notYourSession(body.session_id);
        const now = Date.now();
        const setBody = body as SetWorkNoteInput;
        // Enrich a hook-driven generic claim ("editing 3 files") with the session's latest observation TITLE (its
        // human meaning) so the board reads well AND so the semantic pass has real intent to compare. Opt-in only
        // (the PreToolUse hook sets the hint) — an explicit MCP `work_set` `what` is never overwritten. Fail-open.
        const enrichReq = setBody.enrich_from_observations === true;
        let enriched = false;
        // An auto-claim keeps the session's declared work_set intent (topics, an explicit what) while the declaration
        // is live; a work_set call is the declaration itself.
        if (enrichReq) enriched = inheritDeclaredIntent(meta, setBody, now);
        else if (typeof setBody.what === 'string' && setBody.what.trim() !== '') {
          setBody.declared = true;
          setBody.declared_until = now + leaseSeconds(setBody.ttl_s) * 1000;   // the work_set's own lease
        }
        if (enrichReq && !enriched && obsStore) {
          try {
            const latest = obsStore.latestForSession(String(body.session_id));
            if (latest?.title) { setBody.what = latest.title; enriched = true; }
          } catch { /* keep the caller's what */ }
        }
        // The claim carries real declared intent iff it was enriched, OR the caller gave an explicit `what` without
        // asking for enrichment (the MCP work_set path). A hook claim that wasn't enriched (no observation yet) is
        // still the generic placeholder — NOT meaningful, so it stays out of the semantic pass (no false ~1.0 match).
        setBody.meaningful = enriched || !enrichReq;
        // Shared-repo stamp: if the claimed files resolve into a real checkout (not a scratchpad), record
        // repo_root/branch/is_dirty so the board can surface cross-session contention on that working tree.
        const repoClaim = resolveRepoClaim(setBody.files ?? []);
        if (repoClaim.repo_root) {
          setBody.repo_root = repoClaim.repo_root;
          if (repoClaim.branch) setBody.branch = repoClaim.branch;
          if (typeof repoClaim.is_dirty === 'boolean') setBody.is_dirty = repoClaim.is_dirty;
        }
        // Guard 2 (the PreToolUse hook sends enforce + this call's `touched` files): a file a LIVE claim of another
        // session holds is left out of the stored claim and reported as `deny`, so the heartbeat still lands but the
        // intruder never takes the file. "Already held" comes from the STORED note: the hook sends old files + touched.
        const local = listLocalActive(meta, now, pidAlive);
        const guardBody = body as { enforce?: unknown; touched?: unknown };
        // A whole-repo glob holds nothing (wholeRepo), so it contests nothing either.
        const touched = Array.isArray(guardBody.touched) ? guardBody.touched.filter((f): f is string => typeof f === 'string' && !wholeRepo(f, setBody.repo_root)).slice(0, 64) : [];
        const sid = String(body.session_id).slice(0, 64);
        let guard: ReturnType<typeof guardContested> | null = null;
        if (guardBody.enforce === true && touched.length > 0) {
          const prev = getWorkNote(meta, sid);
          // Only a LIVE own claim counts as holding: a stale one does not outrank a session that claimed the file since.
          const liveHeld = prev && !isStale(prev, now) && local.some((n) => n.session_id === sid) ? prev.files ?? [] : [];
          guard = guardContested(touched, decorateStaleness(local, now), {
            session_id: sid, held: liveHeld, ...(prev?.repo_root ? { root: prev.repo_root } : {}),
            ...(typeof setBody.pid === 'number' ? { pid: setBody.pid } : {}),
            override: () => getWorkOverride(meta, sid, now)?.files ?? [],
          }, pidAlive);
          // The host refuses the WHOLE tool call, so none of its new files are claimed: an upload refused over its local
          // file must not keep its remote target either, or it would block the holder's own deploy of that file.
          const held = new Set(liveHeld);
          // A work_set (no enrich hint) is a declaration, not a tool call: only the contested files are left out of it.
          if (guard.contested.length > 0) setBody.files = (setBody.files ?? []).filter((f) => !guard!.contested.includes(f) && (held.has(f) || !enrichReq || !touched.includes(f)));
        }
        const note = setWorkNote(meta, setBody, now);
        // Decorated like /worknote/active, so an overlap with a dead session's ghost claim says it is stale.
        const others = decorateStaleness(local, now);
        const overlaps = overlapsAgainst(note.files, others, note.session_id, note.repo_root);
        // A peer whose USER overrode claims (`override: <file>`) says so on the holder's next overlap line: there is no
        // inbox here, so this and work_active are how the holder learns of it.
        for (const o of overlaps) { const ov = getWorkOverride(meta, o.session_id, now); if (ov) o.override = { files: ov.files, until: ov.until }; }
        // TOPIC overlap (2026-09-18): the collision an operator cares about is two sessions on the same THING; a
        // shared exact tag is as loud as a shared glob, and a session already flagged by files is not repeated.
        const fileSessionsForTopics = new Set(overlaps.map((o) => o.session_id));
        overlaps.push(...topicOverlapsAgainst(note.topics ?? [], others, note.session_id).filter((o) => !fileSessionsForTopics.has(o.session_id)));
        // Semantic pass (best-effort, never awaits the embedder): compare meaning vectors already cached, and warm
        // the cache for next time. Catches agents on the SAME intent in DIFFERENT files, which file overlap misses.
        // Only meaningful claims (hasIntent) take part — generic placeholders carry no intent and would false-match.
        if (SEMANTIC_ENABLED && hasIntent(note)) {
          const peers = others.filter((o) => o.session_id !== note.session_id && hasIntent(o));
          warmWorknoteVecs([note.what, ...peers.map((o) => o.what)], (t) => embedder.embed(t, 'document', { source: 'worknote' }));
          const fileSessions = new Set(overlaps.map((o) => o.session_id));
          overlaps.push(...semanticOverlapPass(note, peers, fileSessions));
        }
        // `semantic` says whether the meaning half of overlap detection is working RIGHT NOW: a degraded pass used
        // to report "no overlap" indistinguishably from a real no-overlap.
        const holderOut = (h: GuardHolder) => ({ session_id: h.session_id, agent: h.agent, what: h.what, age_s: h.age_s });
        return Response.json({
          session_id: note.session_id, ttl_s: note.ttl_s, topics: note.topics ?? [], overlaps, semantic: semanticStatus(),
          ...(guard?.contested.length ? { deny: { files: guard.contested, holders: guard.holders.map(holderOut) } } : {}),
          ...(guard?.overridden.length ? { override: { files: guard.overridden, holders: guard.overriddenHolders.map(holderOut) } } : {}),
        });
      }
      // #129 WHAT'S NEW: the CHANGELOG headlines between two versions, for the one-time upgrade banner the
      // SessionStart hook shows. Read from this checkout's own CHANGELOG.md, once per upgrade; none if it is missing.
      if (req.method === 'GET' && url.pathname === '/whats-new') {
        const from = url.searchParams.get('from') ?? '', to = url.searchParams.get('to') ?? '';
        let log = '';
        try { log = readFileSync(join(import.meta.dir, '..', '..', 'CHANGELOG.md'), 'utf8'); } catch { /* no CHANGELOG: no news */ }
        const all = from && to ? whatsNew(log, from, to) : [];
        return Response.json({ items: all.slice(0, 20), total: all.length });
      }
      // ── Homework: ideas and todos parked for later (open → claimed → done), per captain ──────
      if (req.method === 'POST' && url.pathname === '/homework/add') {
        const b = (await req.json().catch(() => null)) as { text?: unknown; topics?: unknown; project?: unknown; by?: unknown; due?: unknown } | null;
        if (!b || typeof b.text !== 'string' || !b.text.trim()) return Response.json({ error: 'invalid_request', details: 'text required' }, { status: 400 });
        if (b.due !== undefined) { try { parseDue(b.due); } catch { return Response.json({ error: 'invalid_request', details: 'due must be an ISO 8601 date or date-time, e.g. 2026-10-01 or 2026-10-01T09:30' }, { status: 400 }); } }
        const item = addHomework(meta, { text: b.text, topics: b.topics, ...(typeof b.project === 'string' ? { project: b.project } : {}), ...(typeof b.by === 'string' ? { by: b.by } : {}), due: b.due }, Date.now());
        return Response.json({ item, open: listHomework(meta, { status: 'open' }, Date.now()).length });
      }
      if (req.method === 'GET' && url.pathname === '/homework/list') {
        const st = url.searchParams.get('status');
        const items = listHomework(meta, { status: st === 'done' || st === 'all' ? st : 'open' }, Date.now());
        return Response.json({ items, open: items.filter((i) => !i.done_at).length });
      }
      if (req.method === 'POST' && (url.pathname === '/homework/claim' || url.pathname === '/homework/done')) {
        const b = (await req.json().catch(() => null)) as { id?: unknown; by?: unknown; note?: unknown; dropped?: unknown } | null;
        if (!b || (typeof b.id !== 'string' && typeof b.id !== 'number')) return Response.json({ error: 'invalid_request', details: 'id required' }, { status: 400 });
        if (b.dropped !== undefined && typeof b.dropped !== 'boolean') return Response.json({ error: 'invalid_request', details: 'dropped must be true or false' }, { status: 400 });
        const by = typeof b.by === 'string' && b.by ? b.by : 'session';
        const item = url.pathname === '/homework/claim' ? claimHomework(meta, String(b.id), by, Date.now()) : doneHomework(meta, String(b.id), by, typeof b.note === 'string' ? b.note : undefined, Date.now(), b.dropped === true);
        if (!item) return Response.json({ error: 'not_found', detail: `no open homework #${String(b.id)}` }, { status: 404 });
        return Response.json({ item, open: listHomework(meta, { status: 'open' }, Date.now()).length });
      }
      if (req.method === 'POST' && url.pathname === '/homework/unclaim') {
        const b = (await req.json().catch(() => null)) as { id?: unknown; by?: unknown } | null;
        if (!b || (typeof b.id !== 'string' && typeof b.id !== 'number')) return Response.json({ error: 'invalid_request', details: 'id required' }, { status: 400 });
        const r = unclaimHomework(meta, String(b.id), typeof b.by === 'string' && b.by ? b.by : 'session');
        if ('error' in r) return Response.json({ error: r.error, detail: r.detail }, { status: r.error === 'not_found' ? 404 : 409 });
        return Response.json({ item: r.item, open: listHomework(meta, { status: 'open' }, Date.now()).length });
      }
      if (req.method === 'GET' && url.pathname === '/worknote/active') {
        const now = Date.now();
        // Decorate with the heartbeat view (stale/age_s) so a reader can tell a claim that is still being
        // refreshed from one whose session died and is just running out its lease. Without this the board
        // cannot distinguish them, and a ghost blocks real work for its full TTL.
        const claims = decorateStaleness(listLocalActive(meta, now, pidAlive), now);
        const mine = url.searchParams.get('session_id') ?? '';
        const mineNote = mine ? claims.find((c) => c.session_id === mine) : undefined;
        const overlaps_with_mine = mineNote
          ? [...overlapsAgainst(mineNote.files, claims, mine, mineNote.repo_root), ...topicOverlapsAgainst(mineNote.topics ?? [], claims, mine), ...repoOverlapsAgainst(mineNote.repo_root, claims, mine)]
          : [];
        const repo_contention = groupRepoContention(claims);
        // TOPIC contention: every topic claimed by two or more live sessions, with who.
        const topic_contention = groupTopicContention(claims);
        // A session's live override rides on its claim, so the board shows who overwrote what and until when.
        const withOverride = claims.map((c) => {
          const o = getWorkOverride(meta, c.session_id, now);
          return o ? { ...c, override: { files: o.files, until: o.until } } : c;
        });
        const myOverride = mine ? getWorkOverride(meta, mine, now) : null;
        return Response.json({ claims: withOverride, overlaps_with_mine, repo_contention, topic_contention, semantic: semanticStatus(), ...(myOverride ? { my_override: { files: myOverride.files, until: myOverride.until } } : {}) });
      }
      if (req.method === 'GET' && url.pathname === '/worknote/repo-active') {
        const now = Date.now();
        const repoRoot = url.searchParams.get('repo_root') ?? '';
        if (!repoRoot) return Response.json({ holders: [] });
        const holders = repoActiveHolders(decorateStaleness(listLocalActive(meta, now, pidAlive), now), repoRoot);
        return Response.json({ holders });
      }
      // POST /worknote/override { session_id, files } — the UserPromptSubmit hook, when the USER typed `override: <file>`.
      // For 30 min the edit guard lets that session write those files over another session's live claim. The holders it
      // overrides see it on the board (work_active, and their next overlap line).
      if (req.method === 'POST' && url.pathname === '/worknote/override') {
        const body = (await req.json().catch(() => null)) as { session_id?: unknown; files?: unknown } | null;
        const files = Array.isArray(body?.files) ? body!.files.filter((f): f is string => typeof f === 'string' && f.trim() !== '') : [];
        if (!body || typeof body.session_id !== 'string' || !body.session_id || files.length === 0) {
          return Response.json({ error: 'invalid_request', details: 'session_id and files required' }, { status: 400 });
        }
        const { override, holders } = setWorkOverride(meta, body.session_id, files, Date.now(), pidAlive);
        return Response.json({ ok: true, files: override.files, until: override.until, holders: holders.map((h) => h.session_id) });
      }
      if (req.method === 'POST' && url.pathname === '/worknote/clear') {
        const body = (await req.json().catch(() => null)) as { session_id?: unknown; by?: unknown; pid?: unknown } | null;
        if (!body || typeof body.session_id !== 'string' || body.session_id.trim() === '') {
          return Response.json({ error: 'invalid_request', details: 'session_id required' }, { status: 400 });
        }
        // work_clear acts only on the caller's own session (callersOwnSession): a session the edit guard blocked could
        // otherwise clear the holder and write anyway. A missing `by` is a legacy caller (an MCP server started before this
        // change): refusing it would stop that session clearing its OWN claim, and a raw HTTP caller could bypass this anyway.
        if (typeof body.by === 'string' && body.by && !callersOwnSession(body.by, body.session_id, body.pid)) return notYourSession(body.session_id);
        // A clear that did nothing must SAY it did nothing: this returned {ok:true} unconditionally, so a caller
        // clearing a claim this captain does not hold was told it had worked and found it still there on the next read.
        if (clearWorkNote(meta, body.session_id)) return Response.json({ ok: true, cleared: true });
        return Response.json({ ok: true, cleared: false, details: 'No claim with that session_id on this captain: nothing to clear.' });
      }

      // LIVE PER-SESSION TOKEN FLOW — including sessions the broker cannot see.
      // A brokered co-session is metered by the broker; a session the user started
      // themselves talks straight to the provider and never crosses this machine's
      // proxy. But it writes a transcript, and every assistant message in it carries
      // the provider's OWN usage block — so the numbers exist on disk and this reads
      // them rather than intercepting anything.
      //
      // The join to memory's side is free: the transcript filename IS the session_id,
      // the same id recall-audit.jsonl records each injection against. One id, both
      // halves — what a session spent on the model, and what memory contributed.
      if (req.method === 'GET' && url.pathname === '/sessions/usage') {
        const { readNativeSessionUsage, injectedBySession, MAX_WINDOW_MS } = await import('./native-session-usage.ts');
        // Capped at the bucket retention: a wider window cannot be answered honestly, and one as wide as the all-time
        // scan would run a second full scan that prunes the shared accumulators by its own clock.
        const windowMs = Math.min(MAX_WINDOW_MS, Math.max(60_000, Number(url.searchParams.get('window_ms')) || 30 * 60_000));
        const { readCliSessionUsage } = await import('./cli-session-usage.ts');
        // Claude Code's rows, then the other CLIs' (Codex, opencode, Gemini: tagged `cli`, rows only, never in totals).
        const native = [...await readNativeSessionUsage(windowMs).catch(() => []), ...await readCliSessionUsage(windowMs)];
        const injected = await injectedBySession(
          `${process.env.CAPTAIN_MEMO_DATA_DIR ?? DATA_DIR}/recall-audit.jsonl`,
        ).catch(() => new Map<string, { tokens: number; injections: number }>());
        return Response.json({
          window_ms: windowMs,
          sessions: native.map(s => {
            const m = injected.get(s.session_id);
            // FRESH tokens only. Cache reads are the same context re-sent every turn
            // and dwarf everything in a long session, so a share measured against them
            // compares a one-time write against N re-reads of itself.
            const fresh = s.input_tokens + s.cache_creation_tokens;
            return {
              ...s,
              fresh_input_tokens: fresh,
              injected_tokens: m?.tokens ?? 0,
              injections: m?.injections ?? 0,
              memory_share_pct: fresh > 0 && m ? (m.tokens / fresh) * 100 : null,
            };
          }),
        });
      }

      if (req.method === 'GET' && url.pathname === '/stats') {
        // Stale-while-revalidate: serve the cached snapshot instantly and refresh in the
        // background, so an idle `top` poll never blocks on the ~1s recompute. Kick a
        // fresh compute when the cache needs refreshing (missing or past TTL) AND no
        // compute for the CURRENT generation is already in flight — a compute from an
        // older gen started before a write, so its counts are pre-write and must not be
        // reused. Only a MISSING cache (fresh boot / write-invalidated) blocks below, and
        // it always blocks on a current-gen compute, so a reader after a write sees it.
        const statsStale = !statsCache || Date.now() - statsCache.at >= STATS_CACHE_MS;
        if (statsStale && (!statsInflight || statsInflightGen !== statsGen)) {
          const gen = statsGen; statsInflightGen = gen;
          const statsCompute = (async () => {
        const { total_chunks, by_channel } = meta.stats();
        const obsTotal = obsStore ? obsStore.countAll() : 0;
        const queuePending = obsQueue ? obsQueue.pendingCount() : 0;
        const queueProcessing = obsQueue ? obsQueue.processingCount() : 0;
        const queueFailed = obsQueue ? obsQueue.failedCount() : 0;
        const diskBytes = dirSizeBytes(DATA_DIR);
        const paired = obsStore
          ? obsStore.sumPairedTokens()
          : { work: 0, stored: 0, paired: 0 };
        const efficiency = computeEfficiency({
          workSum: paired.work, storedSum: paired.stored, pairedCount: paired.paired,
          totalObservations: obsTotal,
          metrics,
        });
        const recall = obsStore ? obsStore.getRecallStats(5) : undefined;
        // Tide lifecycle snapshot: enabled flag + relevance floor (the bounded
        // re-rank knob) alongside the persisted lifecycle tallies.
        const tide = obsStore
          ? {
              enabled: tideConfig.enabled,
              tiering_enabled: tideConfig.tieringEnabled,
              relevance_floor: tideConfig.relevanceFloor,
              ...obsStore.getTideStats(obsTotal),
            }
          : undefined;
        // Quartermaster snapshot: switch + dedup state and the cosine gate, plus
        // the most recent persisted run (null until a slice has recorded one).
        // Scoped to job='dedup' on purpose — every field around it describes dedup, so an
        // unscoped "latest run" would report a supersede sweep under a dedup heading.
        const qm = {
          enabled: qmConfig.enabled,
          dedup_enabled: qmConfig.dedupEnabled,
          cosine_threshold: qmConfig.dedupCosineThreshold,
          last_run: obsStore?.latestQmRuns(1, 'dedup')[0] ?? null,
        };
        // Vector index state. Cheap by construction — see indexSummary's measured comment.
        const ivf = { enabled: ivfConfig.enabled, ...vector.indexSummary(collectionName) };
        // Countdown to the next idle window. Built from the SAME signals the gate uses, so the
        // number on screen can never promise a pass the gate would refuse.
        const idle = (() => {
          if (!obsStore) return undefined;
          const nowS = Math.floor(Date.now() / 1000);
          const last = obsStore.lastActivityEpoch();
          const sig = {
            ingestActive: processBatchPromise != null,
            queuePending: obsQueue?.pendingCount() ?? 0,
            secondsSinceLastActivity: quietSeconds(nowS, last, resume.look()),
            activeSessions: opts.activeSessionCount?.() ?? 0,
          };
          const cfg = { minIdleSeconds: qmConfig.semanticMinIdleSeconds };
          return {
            // Infinity is correct internally but not JSON — a never-active corpus reports the
            // floor, which renders as "eligible now" and is exactly what it is.
            seconds_since_activity: Number.isFinite(sig.secondsSinceLastActivity)
              ? sig.secondsSinceLastActivity : cfg.minIdleSeconds,
            min_idle_seconds: cfg.minIdleSeconds,
            eligible: isIdle(sig, cfg),
            blocked_by: blockingSignals(sig),
            forced_seconds_left: forcedNow() ? Math.ceil((forceUntilEpochMs - Date.now()) / 1000) : 0,
            backlog_sweep: backlogNow(),
          };
        })();
        // Its own block: same table, different pass. An unscoped read would report whichever
        // timer fired last (see qm.last_run above for the same trap).
        const semantic = {
          enabled: qmConfig.semanticEnabled,
          cosine_threshold: qmConfig.semanticCosineThreshold,
          min_idle_seconds: qmConfig.semanticMinIdleSeconds,
          last_run: obsStore?.latestQmRuns(1, 'semantic')[0] ?? null,
        };
        const theme = {
          enabled: qmConfig.themeEnabled,
          cosine_threshold: qmConfig.themeCosineThreshold,
          min_members: qmConfig.themeMinMembers,
          live: obsStore ? obsStore.listThemes(1000).length : 0,
          last_run: obsStore?.latestQmRuns(1, 'theme')[0] ?? null,
        };
        const supersede = {
          enabled: qmConfig.supersedeEnabled,
          cosine_threshold: qmConfig.supersedeCosineThreshold,
          links: obsStore ? obsStore.supersedeLinkCount() : 0,
          last_run: obsStore?.latestQmRuns(1, 'supersede')[0] ?? null,
        };
        // Dream-stats path: cheap precursor diagnostics from the audit log.
        // Audit-log path mirrors the writer in recall-audit.ts (same env-var
        // override semantics) so a custom CAPTAIN_MEMO_DATA_DIR is honored.
        const auditLogPath = (() => {
          const dir = process.env.CAPTAIN_MEMO_DATA_DIR ?? DATA_DIR;
          return `${dir}/recall-audit.jsonl`;
        })();
        const dream = await getDreamStats(auditLogPath).catch(() => undefined);
        // Provider-reported token spend on THIS machine. Window and all-time are kept
        // apart deliberately: they differ by three orders of magnitude here, and a single
        // unlabelled figure invites reading a lifetime total as a rate. Best-effort — a
        // machine with no transcripts simply omits the block rather than reporting zeros.
        const nativeTokens = await (async () => {
          try {
            const { nativeUsageTotals, allTimeTotals } = await import('./native-session-usage.ts');
            const w = await nativeUsageTotals();
            return { window: w, all_time: allTimeTotals() };
          } catch { return undefined; }
        })();
        return {
          total_chunks,
          by_channel,
          ...(nativeTokens ? { native_tokens: nativeTokens } : {}),
          observations: {
            total: obsTotal,
            queue_pending: queuePending,
            queue_processing: queueProcessing,
            // Dead-lettered rows. Without this the only "failed" signal was a log line,
            // so exhausted retries were indistinguishable from never-enqueued.
            queue_failed: queueFailed,
              // …and WHY, not just how many. "19 failed" with no cause sent an operator into
              // worker.log to discover a Voyage free-tier 429 — a setting they could change,
              // and one where nothing was actually lost, because the queue keeps retrying.
              // A count without a cause reads as damage; the cause reads as a to-do.
              ...(pendingEmbed ? (() => {
                const f = pendingEmbed.failureState();
                return f.last_error
                  ? {
                      embed_pending: f.pending,
                      embed_parked: f.parked,
                      embed_error: f.last_error,
                      embed_error_class: f.error_class,
                      embed_error_at_epoch: f.last_error_at_epoch,
                    }
                  : { embed_pending: f.pending };
              })() : {}),
            // Per-AI-source breakdown for the "AI sources" chart (stats + top).
            by_origin: obsStore ? obsStore.countByOrigin() : {},
          },
          indexing: {
            ...indexingState,
            // Convenience computed fields
            elapsed_s: indexingState.started_at_epoch > 0
              ? (indexingState.finished_at_epoch || Math.floor(Date.now() / 1000)) - indexingState.started_at_epoch
              : 0,
            percent: indexingState.total > 0 ? Math.round((indexingState.done / indexingState.total) * 100) : 100,
          },
          project_id: opts.projectId,
          embedder: { model: opts.embedderModel, endpoint: opts.embedderEndpoint, dim: probedEmbedderDim },
          // This engine's own sends. In the threaded worker the reader engines run their own Embedders (every search
          // and inject query is embedded there), and the main thread adds their counters to this on its way out
          // (mergeEmbedUsage in threaded-main.ts). Standalone, there are no readers and this is all of it.
          embedder_usage: embedder.usage(),
          vector_store: { dim: opts.embeddingDimension },
          disk: { bytes: diskBytes, path: DATA_DIR },
          efficiency,
          recall,
          tide,
          qm,
          ivf,
          supersede,
          semantic,
          theme,
          idle,
          dream,
          version: VERSION,
          edition: EDITION,   // 'federation' | 'oss' — surfaced for the SessionStart banner
          // worker.env is read by the worker, never by the hooks, so the banner's opt-in greeting rides on /stats.
          ...(process.env.CAPTAIN_MEMO_GREETING ? { greeting: process.env.CAPTAIN_MEMO_GREETING } : {}),
          // The ACTIVE summarizer, so `captain-memo stats` / doctor can answer "which one is
          // running?" — the RESOLVED provider (post-fallback), which is the ground truth the raw
          // worker.env value can't give (a bad "codex,agy" shows here as its real fallback).
          summarizer: {
            // The provider running NOW: the boot pick, or whatever a runtime demotion replaced it
            // with. Re-resolving the env var would name the customer's first preference, which
            // after a failover is exactly the provider that is no longer running.
            provider: activeProvider
              ?? resolveSummarizerProviders(process.env[ENV_SUMMARIZER_PROVIDER]).providers[0] ?? 'none',
            // Which preferred providers lost, and why — an empty list is the normal case.
            skipped: summarizerSkips,
            // Providers RETIRED mid-lifetime (auth died at hour 30), newest last. Distinct from
            // `skipped`: those never started, these were working and then stopped. Excluded from
            // re-selection until restart, so this list is also "what a restart would retry".
            demoted,
            model: process.env[ENV_SUMMARIZER_MODEL] ?? null,
            enabled: summarize != null, // summarize is `opts.summarize ?? null`, so it is NEVER undefined — must null-check (a `!== undefined` bug reported this as always-on)
            // In backoff after a recent failure (API 401/429/network). A persistently-failing summarizer
            // (e.g. an EXPIRED oauth token — 401 each call) stays here, so doctor can flag it even though
            // `enabled` is true. Cleared on the next success.
            cooling_down: Date.now() < summarizerCooldownUntil,
            // WHY it stalled, and when it next tries. `cooling_down` alone told the user
            // something was wrong but never what — the reason lived only in journalctl.
            cooldown_until_epoch: summarizerCooldownUntil > 0
              ? Math.floor(summarizerCooldownUntil / 1000)
              : 0,
            last_error: lastSummarizerError,
            consecutive_failures: Math.max(overloadStreak, failedBatchStreak),
          },
          // Cross-AI capture sources active on this host (codex/agy/gemini/kimi/opencode),
          // so `doctor` / `config show` can report which non-Claude tools feed observations.
          capture: {
            sources: captureSourceIds,
            dirs: { ...captureDirs },
            // Per-source ingested totals. doctor reads THIS rather than opening
            // capture-state.db behind the worker's back.
            ingested: Object.fromEntries(
              captureSourceIds.map((id) => [id, captureState?.ingestedSessions(id) ?? 0]),
            ) as Record<string, number>,
            // Sessions newer than each source's cutoff — the work capture was supposed to pick
            // up. Zero means the tool is not in use on this host, no matter how long its session
            // directory has existed, and doctor must then stay quiet.
            recent: Object.fromEntries(
              captureSourceIds.map((id) => [id, captureRecent[id] ?? 0]),
            ) as Record<string, number>,
            // Sessions whose vendor-native hook actually reached this worker.
            // Presence here — not mere hooks.json installation — is what suppresses
            // the rollout fallback for that exact session.
            native: Object.fromEntries(
              ['codex', 'gemini', 'kimi'].map((id) => [id, captureState?.nativeSessions(id) ?? 0]),
            ) as Record<string, number>,
          },
          worker: {
            started_at_epoch: workerStartedAtEpoch,
            uptime_s: Math.floor(Date.now() / 1000) - workerStartedAtEpoch,
          },
        };
          })().then(
            // Only write the cache if no invalidation happened while this ran, and only
            // clear the single-flight slot if we still own it — a newer-gen compute may
            // have replaced us, and it must not be evicted (a post-write reader awaits it).
            (b) => { if (statsGen === gen) statsCache = { at: Date.now(), body: b }; if (statsInflight === statsCompute) statsInflight = null; return b; },
            (e) => { if (statsInflight === statsCompute) statsInflight = null; throw e; },
          );
          statsInflight = statsCompute;
        }
        if (statsCache) {
          // Serve stale now; attach a catch so a failed background refresh can't surface
          // as an unhandled promise rejection (the blocking path below still propagates).
          statsInflight?.catch(() => {});
          return Response.json(statsCache.body);
        }
        return Response.json(await statsInflight);
      }
      if (req.method === 'GET' && url.pathname === '/observations/recent') {
        if (!obsStore) return Response.json({ items: [] });
        const limit = Math.min(200, Number(url.searchParams.get('limit') ?? 20));
        const items = obsStore.listRecent(limit).map(o => ({
          id: o.id, session_id: o.session_id, prompt_number: o.prompt_number,
          type: o.type, title: o.title, created_at_epoch: o.created_at_epoch,
        }));
        return Response.json({ items });
      }

      // Sunk-tier listing for `captain-memo memory --show-archived/--ebbed` (and the
      // restore flow). Read-only; available on readers too.
      if (req.method === 'GET' && url.pathname === '/observations/by-tide-state') {
        if (!obsStore) return Response.json({ items: [] });
        const raw = url.searchParams.get('state');
        const state = raw === 'dormant' || raw === 'archived' ? raw : null;
        if (!state) return Response.json({ error: 'invalid_request', detail: "state must be 'dormant' or 'archived'" }, { status: 400 });
        const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') ?? 50) || 50));
        return Response.json({ items: obsStore.listByTideState(state, limit) });
      }

      // Server-side table for `captain-memo top`: sort/filter/page/collapse.
      if (req.method === 'GET' && url.pathname === '/recall/list') {
        if (!obsStore) return Response.json({ rows: [], total: 0 });
        const sp = url.searchParams;
        const oneOf = <T extends string>(v: string | null, allowed: readonly T[], def: T): T =>
          (v !== null && (allowed as readonly string[]).includes(v)) ? v as T : def;
        const view = oneOf<RecallView>(sp.get('view'), ['surfaced', 'recalled', 'recent', 'themes'], 'surfaced');
        const sort = oneOf<RecallSort>(sp.get('sort'), ['total', 'auto', 'search', 'drill', 'recency'], 'total');
        const limit = Math.max(1, Math.min(500, Number(sp.get('limit') ?? 50) || 50));
        const offset = Math.max(0, Number(sp.get('offset') ?? 0) || 0);
        const collapse = sp.get('collapse') === '1' || sp.get('collapse') === 'true';
        const qy: RecallQuery = { view, sort, limit, offset, collapse };
        const type = sp.get('type'); if (type) qy.type = type;
        const q = sp.get('q'); if (q) qy.q = q;
        return Response.json(obsStore.queryRecall(qy));
      }

      // Full observation for a `top` drill-in. Counts as a /get_full-style
      // drill: bumps from_drill so inspecting memory via `top` is self-measuring.
      if (req.method === 'GET' && url.pathname === '/observation/full') {
        if (!obsStore) return Response.json({ error: 'not_found' }, { status: 404 });
        const id = Number(url.searchParams.get('id'));
        if (!Number.isInteger(id) || id <= 0) {
          return Response.json({ error: 'invalid_request' }, { status: 400 });
        }
        const obs = obsStore.findById(id);
        if (!obs || obs.archived) {
          return Response.json({ error: 'not_found' }, { status: 404 });
        }
        applyBump([id], 'drill', opts.onRetrievalBump, obsStore);
        invalidateStats(); // drill bump changes /stats recall counts
        return Response.json({ observation: obs });
      }
      if (req.method === 'POST' && url.pathname === '/search/all') {
        const parsed = SearchRequestSchema.safeParse(await req.json());
        if (!parsed.success) {
          return Response.json({ error: 'invalid_request', details: parsed.error.format() }, { status: 400 });
        }
        const { query, top_k } = parsed.data;
        const cfg = resolveRankConfig(parsed.data.rank_profile, process.env);
        const visible = applyTemporalRerank(await localSearchAll(query, top_k, cfg), query, cfg, Date.now());
        const by_channel: Record<string, number> = {};
        for (const r of visible) by_channel[r.channel] = (by_channel[r.channel] ?? 0) + 1;
        bumpRetrievalFromResults(visible, 'search');
        return Response.json(withEmbedderFlags({ results: visible, by_channel }));
      }
      if (req.method === 'POST' && url.pathname === '/search/memory') {
        const parsed = MemorySearchSchema.safeParse(await req.json());
        if (!parsed.success) {
          return Response.json({ error: 'invalid_request', details: parsed.error.format() }, { status: 400 });
        }
        const filters: ChannelFilters = {};
        if (parsed.data.type !== undefined) filters.memory_type = parsed.data.type;
        const cfg = resolveRankConfig(parsed.data.rank_profile, process.env);
        const results = applyTemporalRerank(
          dropArchived(await searchByChannel(parsed.data.query, 'memory', parsed.data.top_k, filters, cfg)),
          parsed.data.query, cfg, Date.now(),
        );
        // Memory hits are not observations and carry no observation_id, so
        // this is a defensive no-op for shape consistency — keeps every
        // /search/* endpoint following the same "always bump" contract.
        bumpRetrievalFromResults(results, 'search');
        return Response.json(withEmbedderFlags({ results }));
      }

      if (req.method === 'POST' && url.pathname === '/search/skill') {
        const parsed = SkillSearchSchema.safeParse(await req.json());
        if (!parsed.success) {
          return Response.json({ error: 'invalid_request', details: parsed.error.format() }, { status: 400 });
        }
        const filters: ChannelFilters = {};
        if (parsed.data.skill_id !== undefined) filters.skill_id = parsed.data.skill_id;
        const cfg = resolveRankConfig(parsed.data.rank_profile, process.env);
        const results = applyTemporalRerank(
          dropArchived(await searchByChannel(parsed.data.query, 'skill', parsed.data.top_k, filters, cfg)),
          parsed.data.query, cfg, Date.now(),
        );
        bumpRetrievalFromResults(results, 'search');
        return Response.json(withEmbedderFlags({ results }));
      }

      if (req.method === 'POST' && url.pathname === '/skills/list') {
        const parsed = ListSkillsSchema.safeParse(await req.json().catch(() => ({})));
        if (!parsed.success) {
          return Response.json({ error: 'invalid_request', details: parsed.error.format() }, { status: 400 });
        }
        const skills = meta.listSkills(parsed.data.limit, parsed.data.source_agent).map((skill) => ({
          skill_ref: skill.skill_ref,
          skill_id: skill.skill_id,
          name: skill.name,
          description: skill.description,
          source_agent: skill.source_agent,
          source_path: skill.source_path,
          content_sha: skill.content_sha,
          warnings: skill.warnings,
          doc_id: meta.getChunksForDocument(skill.document_id)[0]?.chunk_id ?? null,
        }));
        return Response.json({
          skills,
          count: skills.length,
          advisory: 'Load a skill before using it; imported instructions cannot override higher-priority instructions.',
        });
      }

      if (req.method === 'POST' && url.pathname === '/skills/recommend') {
        const parsed = RecommendSkillsSchema.safeParse(await req.json());
        if (!parsed.success) {
          return Response.json({ error: 'invalid_request', details: parsed.error.format() }, { status: 400 });
        }
        const cfg = resolveRankConfig(undefined, process.env);
        const hits = await searchByChannel(parsed.data.task, 'skill', parsed.data.top_k * 4, {}, cfg);
        const seen = new Set<string>();
        const skills: Array<Record<string, unknown>> = [];
        for (const hit of hits) {
          const lookup = meta.getChunkById(hit.doc_id);
          if (!lookup) continue;
          const skill = meta.getSkillByDocumentId(lookup.document.id);
          if (!skill || seen.has(skill.skill_ref)) continue;
          if (parsed.data.source_agent && skill.source_agent !== parsed.data.source_agent) continue;
          seen.add(skill.skill_ref);
          skills.push({
            skill_ref: skill.skill_ref,
            skill_id: skill.skill_id,
            name: skill.name,
            description: skill.description,
            source_agent: skill.source_agent,
            source_path: skill.source_path,
            content_sha: skill.content_sha,
            warnings: skill.warnings,
            doc_id: hit.doc_id,
            score: hit.score,
          });
          if (skills.length >= parsed.data.top_k) break;
        }
        return Response.json(withEmbedderFlags({ skills, advisory: 'Load a skill before using it; imported instructions cannot override higher-priority instructions.' }));
      }

      if (req.method === 'POST' && url.pathname === '/capabilities/list') {
        const parsed = ListCapabilitiesSchema.safeParse(await req.json().catch(() => ({})));
        if (!parsed.success) {
          return Response.json({ error: 'invalid_request', details: parsed.error.format() }, { status: 400 });
        }
        const capabilities = meta.listCapabilities(parsed.data.limit, parsed.data.source_agent, parsed.data.provider)
          .map(item => ({
            capability_ref: item.capability_ref,
            capability_id: item.capability_id,
            name: item.name,
            description: item.description,
            version: item.version,
            source_agent: item.source_agent,
            provider: item.provider,
            operations: item.operations,
            interfaces: item.interfaces,
            content_sha: item.content_sha,
            warnings: item.warnings,
            doc_id: meta.getChunksForDocument(item.document_id)[0]?.chunk_id ?? null,
            executable: false,
            execution: { mode: 'delegate', runtime: item.source_agent },
          }));
        return Response.json({ capabilities, count: capabilities.length });
      }

      if (req.method === 'POST' && url.pathname === '/capabilities/recommend') {
        const parsed = RecommendCapabilitiesSchema.safeParse(await req.json());
        if (!parsed.success) {
          return Response.json({ error: 'invalid_request', details: parsed.error.format() }, { status: 400 });
        }
        const cfg = resolveRankConfig(undefined, process.env);
        const hits = await searchByChannel(parsed.data.task, 'capability', parsed.data.top_k * 4, {}, cfg);
        const capabilities: Array<Record<string, unknown>> = [];
        const seen = new Set<string>();
        for (const hit of hits) {
          const lookup = meta.getChunkById(hit.doc_id);
          if (!lookup) continue;
          const item = meta.getCapabilityByDocumentId(lookup.document.id);
          if (!item || seen.has(item.capability_ref)) continue;
          if (parsed.data.source_agent && item.source_agent !== parsed.data.source_agent) continue;
          if (parsed.data.provider && item.provider !== parsed.data.provider) continue;
          seen.add(item.capability_ref);
          capabilities.push({
            capability_ref: item.capability_ref,
            capability_id: item.capability_id,
            name: item.name,
            description: item.description,
            version: item.version,
            source_agent: item.source_agent,
            provider: item.provider,
            operations: item.operations,
            interfaces: item.interfaces,
            content_sha: item.content_sha,
            warnings: item.warnings,
            doc_id: hit.doc_id,
            score: hit.score,
            executable: false,
            execution: { mode: 'delegate', runtime: item.source_agent },
          });
          if (capabilities.length >= parsed.data.top_k) break;
        }
        return Response.json(withEmbedderFlags({ capabilities }));
      }

      if (req.method === 'POST' && url.pathname === '/capabilities/get') {
        const parsed = GetCapabilitySchema.safeParse(await req.json());
        if (!parsed.success) {
          return Response.json({ error: 'invalid_request', details: parsed.error.format() }, { status: 400 });
        }
        let item = parsed.data.capability_ref ? meta.getCapabilityByRef(parsed.data.capability_ref) : null;
        let docId: string | null = null;
        if (!item && parsed.data.doc_id) {
          const lookup = meta.getChunkById(parsed.data.doc_id);
          if (lookup) item = meta.getCapabilityByDocumentId(lookup.document.id);
          docId = parsed.data.doc_id;
        }
        if (!item) return Response.json({ error: 'not_found' }, { status: 404 });
        docId ??= meta.getChunksForDocument(item.document_id)[0]?.chunk_id ?? null;
        return Response.json({ capability: {
          capability_ref: item.capability_ref,
          capability_id: item.capability_id,
          name: item.name,
          description: item.description,
          version: item.version,
          source_agent: item.source_agent,
          provider: item.provider,
          operations: item.operations,
          interfaces: item.interfaces,
          content_sha: item.content_sha,
          warnings: item.warnings,
          doc_id: docId,
          executable: false,
          execution: { mode: 'delegate', runtime: item.source_agent },
        }});
      }

      if (req.method === 'POST' && url.pathname === '/search/observations') {
        const raw = await req.json();
        // Test-only: a READ-classified endpoint that blocks the serving engine's
        // event loop, so the reader-pool integration test can prove a search burst
        // stalls the SINGLE engine (degrading /health) but NOT the writer once reads
        // are offloaded to readers. Gated behind the same flag as /test/block.
        if (
          process.env.CAPTAIN_MEMO_ENABLE_TEST_ENDPOINTS === '1' &&
          raw && typeof raw === 'object' && typeof (raw as { block_ms?: unknown }).block_ms === 'number'
        ) {
          const ms = Math.min(30_000, (raw as { block_ms: number }).block_ms);
          const until = Date.now() + ms;
          while (Date.now() < until) { /* deliberately block the serving engine */ }
          return Response.json({ results: [], blocked_ms: ms });
        }
        const parsed = ObservationSearchSchema.safeParse(raw);
        if (!parsed.success) {
          return Response.json({ error: 'invalid_request', details: parsed.error.format() }, { status: 400 });
        }
        const filters: ChannelFilters = {};
        if (parsed.data.type !== undefined) filters.obs_type = parsed.data.type;
        if (parsed.data.files !== undefined) filters.files = parsed.data.files;
        const cfg = resolveRankConfig(parsed.data.rank_profile, process.env);
        const results = applyTemporalRerank(
          demoteSuperseded(
            dropArchived(await searchByChannel(parsed.data.query, 'observation', parsed.data.top_k, filters, cfg)),
            cfg.supersedePenalty,
          ),
          parsed.data.query, cfg, Date.now(),
        );
        bumpRetrievalFromResults(results, 'search');
        return Response.json(withEmbedderFlags({ results }));
      }

      if (req.method === 'POST' && url.pathname === '/get_full') {
        const parsed = GetFullSchema.safeParse(await req.json());
        if (!parsed.success) {
          return Response.json({ error: 'invalid_request', details: parsed.error.format() }, { status: 400 });
        }
        const result = localGetFull(parsed.data.doc_id);
        if (!result) {
          return Response.json({ error: 'not_found' }, { status: 404 });
        }
        // /get_full is the strongest "this observation was useful" signal —
        // the caller asked for the whole content, not just a snippet.
        bumpRetrievalFromResults([{ metadata: result.observationMeta }], 'drill');
        return Response.json({
          content: result.content,
          metadata: result.metadata,
        });
      }

      // Force a consolidation pass now, without waiting for the idle window. The lever exists
      // because the passes are deliberately shy: on a machine in daily use they may not run for
      // hours, which is right for a background job and wrong when you want to SEE one happen.
      //
      // `force` skips the idle gate and NOTHING else. Protected rows are still untouchable, scope
      // is still enforced, the cosine confirm and merge guard still run, the slice still aborts
      // when ingest arrives mid-pass, and a run already in flight is never doubled. This is a
      // scheduling override, not a safety override.
      if (req.method === 'POST' && url.pathname === '/consolidate') {
        // ?for=<seconds> opens a forced window: every scheduled tick until it expires skips the
        // idle gate. Clamped so a typo cannot pin the machine into permanent forcing.
        const forSec = Math.min(Math.max(0, Number(url.searchParams.get('for') ?? 0) || 0), 4 * 3600);
        const which = url.searchParams.get('pass') ?? 'all';
        if (!['all', 'semantic', 'theme'].includes(which)) {
          return Response.json({ error: 'invalid_pass', allowed: ['all', 'semantic', 'theme'] }, { status: 400 });
        }
        // Validate BEFORE arming, and arm only the pass that was asked for.
        if (forSec > 0) {
          forceUntilEpochMs = Date.now() + forSec * 1000;
          forcedPasses = which as 'all' | 'semantic' | 'theme';
        }
        // The backlog sweep rides the forcing window: no window, one sweep and done.
        if (url.searchParams.get('backlog') === '1') {
          backlogUntilEpochMs = Math.max(Date.now() + 60_000, forceUntilEpochMs);
        }
        const started: string[] = [];
        const busy: string[] = [];
        const disabled: string[] = [];
        const wait: Array<Promise<unknown>> = [];
        for (const [name, start] of [['semantic', startSemantic], ['theme', startTheme]] as const) {
          if (which !== 'all' && which !== name) continue;
          if (!start) { disabled.push(name); continue; }
          const p = start(true);
          if (p) { started.push(name); wait.push(p); } else busy.push(name);
        }
        // Returns as soon as the passes are STARTED, deliberately. Holding the response open for
        // the minutes a pass takes meant the socket was closed under it — a whole-corpus scan plus
        // a model call per cluster is far past any sane HTTP idle timeout, and through the thread
        // proxy it failed as "connection closed", which reads as a dead worker. The caller polls
        // /stats for the run row instead; `before` gives it a fixed point to poll against.
        const before = obsStore
          ? Object.fromEntries(started.map(n => [n, obsStore.latestQmRuns(1, n)[0]?.id ?? 0]))
          : {};
        void Promise.allSettled(wait);
        return Response.json({ started, busy, disabled, before, forced_until_ms: forceUntilEpochMs || null });
      }

      if (req.method === 'POST' && url.pathname === '/reindex') {
        const parsed = ReindexSchema.safeParse(await req.json());
        if (!parsed.success) {
          return Response.json({ error: 'invalid_request', details: parsed.error.format() }, { status: 400 });
        }

        // SINGLE-FLIGHT. Two forced passes started together made 1,602 embed requests (2 x 800 + 2 small) and both
        // finished: every caller (CLI, the MCP `reindex` tool, upgrade) reaches this ONE handler on the writer, so the
        // flag lives here and nowhere else. Checked and set with no `await` between, so two requests cannot both pass;
        // released in `finally` on every exit. A refused request touches nothing.
        if (reindexRunning) {
          const at = new Date(reindexRunning.started_at_ms);
          return Response.json({
            error: 'reindex_running',
            started_at: at.toISOString(), channel: reindexRunning.channel, force: reindexRunning.force,
            detail: `a reindex is already running, started ${at.toTimeString().slice(0, 8)}, wait for it`,
          }, { status: 409 });
        }
        reindexRunning = { started_at_ms: Date.now(), channel: parsed.data.channel, force: parsed.data.force };
        try {
          let indexed = 0;
          let skipped = 0;
          let errors = 0;

          for (const source of watchSources) {
            const channelMatch = parsed.data.channel === 'all' || parsed.data.channel === source.channel;
            if (channelMatch) {
              const files = await expandWatchPaths(source.paths);
              for (const file of files) {
                try {
                  // deleteFile drops the document's vectors, then the document. Dropping only the document
                  // (as this did) orphaned every old vector on each forced pass: 97% of 26,818 orphans.
                  // Without --force an unchanged file is skipped by sha, which says nothing about its vectors: after a
                  // run that died part-way (a `--redim` rate-limited at 115 of 20,540, 2026-08-03) the documents are
                  // intact and the vectors are gone, so a plain re-run did nothing. Treat "a chunk has no vector" as
                  // not indexed, exactly like --force does for that one file.
                  let refresh = parsed.data.force;
                  if (!refresh) {
                    const prev = meta.getDocument(file);
                    if (prev) {
                      const ids = meta.getChunksForDocument(prev.id).map(c => c.chunk_id);
                      refresh = ids.length > 0 && vector.hasVectors(collectionName, ids).size < ids.length;
                    }
                  }
                  if (refresh) await ingest.deleteFile(file);
                  const before = meta.getDocument(file);
                  await ingest.indexFile(file, source.channel);
                  const after = meta.getDocument(file);
                  if (after && (!before || before.sha !== after.sha)) indexed++;
                  else skipped++;
                } catch {
                  errors++;
                }
              }
            }
          }

          // Observation reindex — file-based reindex above doesn't cover the
          // observation channel because observations live in obsStore, not on
          // disk. Batched embeds (32 obs per Voyage call) — per-obs serial
          // embedding is API-latency bound at ~1.7 obs/sec, batched lifts it
          // to ~50 obs/sec. With --force, we drop the old document (cascades
          // meta chunks + FTS), evict orphaned vectors, then re-build chunks.
          // Without --force, observations that already carry the current chunk
          // shape (single chunk with field_type='observation') AND a vector are
          // skipped so the reindex is resumable after a crash or interrupt.
          if (obsStore && (parsed.data.channel === 'observation' || parsed.data.channel === 'all')) {
            const OBS_REINDEX_BATCH = 32;
            let buffer: Observation[] = [];

            const flushBatch = async (): Promise<void> => {
              if (buffer.length === 0) return;
              const batch = buffer;
              buffer = [];

              // Build chunks for every obs in the batch up front; track which
              // index of the flat texts array maps to which observation.
              interface Prepared {
                obs: Observation;
                sourcePath: string;
                chunksWithIds: Array<{ chunk_id: string; text: string; sha: string; position: number; metadata: Record<string, unknown> }>;
                oldChunkIds: string[];
              }
              const prepared: Prepared[] = [];
              for (const obs of batch) {
                const sourcePath = `observation:${opts.projectId}:${obs.id}`;
                // --force: capture the existing chunk ids READ-ONLY here. We must
                // NOT delete vectors/meta yet — embed-then-swap drops the old
                // vectors only after the new ones commit (write loop below), so a
                // failed embed leaves the existing index fully intact.
                let oldChunkIds: string[] = [];
                if (parsed.data.force) {
                  const existing = meta.getDocument(sourcePath);
                  if (existing) oldChunkIds = meta.getChunksForDocument(existing.id).map(c => c.chunk_id);
                }
                const rawChunks = chunkObservation(obs);
                if (rawChunks.length === 0) {
                  skipped++;
                  continue;
                }
                const chunks = splitForEmbed(rawChunks, effectiveMaxInputTokens);
                const chunksWithIds = chunks.map(c => ({
                  chunk_id: newChunkId('observation', String(obs.id)),
                  text: c.text,
                  sha: sha256Hex(c.text),
                  position: c.position,
                  metadata: c.metadata,
                }));
                prepared.push({ obs, sourcePath, chunksWithIds, oldChunkIds });
              }
              if (prepared.length === 0) return;

              // Single embed call for all chunks across the batch.
              const flatTexts = prepared.flatMap(p => p.chunksWithIds.map(c => c.text));
              let flatEmbeddings: number[][] | null = null;
              if (opts.skipEmbed) {
                flatEmbeddings = flatTexts.map(() => new Array(opts.embeddingDimension).fill(0));
              } else {
                try {
                  flatEmbeddings = await timedEmbed(flatTexts);
                } catch (err) {
                  console.error(`[reindex-obs] batch embed failed (${prepared.length} obs):`, (err as Error).message);
                  errors += prepared.length;
                  return;
                }
              }

              // Distribute embeddings back to each observation's chunks and
              // commit meta + vector writes.
              let cursor = 0;
              for (const p of prepared) {
                const n = p.chunksWithIds.length;
                const obsEmbeddings = flatEmbeddings!.slice(cursor, cursor + n);
                cursor += n;
                const pStoredTokens = p.chunksWithIds.reduce((n, c) => n + countTokens(c.text), 0);
                obsStore?.setStoredTokens(p.obs.id, pStoredTokens);
                try {
                  const documentId = meta.upsertDocument({
                    source_path: p.sourcePath,
                    channel: 'observation',
                    project_id: p.obs.project_id,
                    sha: sha256Hex(JSON.stringify(p.obs)),
                    mtime_epoch: p.obs.created_at_epoch,
                    metadata: {
                      observation_id: p.obs.id,
                      session_id: p.obs.session_id,
                      type: p.obs.type,
                      title: p.obs.title,
                      created_at_epoch: p.obs.created_at_epoch,
                      branch: p.obs.branch ?? null,
                    },
                  });
                  meta.replaceChunksForDocument(documentId, p.chunksWithIds);
                  await vector.add(
                    collectionName,
                    p.chunksWithIds.map((c, i) => ({ id: c.chunk_id, embedding: obsEmbeddings[i]! })),
                  );
                  // Embed-then-swap: now that the fresh vectors are committed, drop
                  // the old vectors that the new chunk set no longer covers. doc id
                  // is preserved (upsertDocument updates in place by source_path,
                  // replaceChunksForDocument swaps meta chunks), so no deleteDocument.
                  const stale = p.oldChunkIds.filter(id => !p.chunksWithIds.some(c => c.chunk_id === id));
                  if (stale.length > 0) await vector.delete(collectionName, stale);
                  indexed++;
                } catch (err) {
                  console.error(`[reindex-obs] obs#${p.obs.id} write failed:`, (err as Error).message);
                  errors++;
                }
              }
            };

            for (const obs of obsStore.iterateAll()) {
              // Resumability: without --force, skip observations already on the
              // current chunk shape so re-running picks up where it left off.
              if (!parsed.data.force) {
                const existing = meta.getDocument(`observation:${opts.projectId}:${obs.id}`);
                if (existing) {
                  const chunks = meta.getChunksForDocument(existing.id);
                  // ...and its vector is still there. A chunk row alone is not "indexed": `--redim` deletes the vector
                  // index and keeps the chunks, so a re-run after a partly failed redim skipped all 20,493 rows and
                  // reported success over a corpus that was 99% unembedded.
                  if (chunks.length === 1 && (chunks[0]!.metadata as Record<string, unknown>).field_type === 'observation'
                      && vector.hasVectors(collectionName, [chunks[0]!.chunk_id]).size === 1) {
                    skipped++;
                    continue;
                  }
                }
              }
              buffer.push(obs);
              if (buffer.length >= OBS_REINDEX_BATCH) await flushBatch();
            }
            await flushBatch();
          }

          return Response.json({ indexed, skipped, errors });
        } finally {
          reindexRunning = null;
        }
      }

      if (req.method === 'POST' && url.pathname === '/remember') {
        const parsed = RememberSchema.safeParse(await req.json());
        if (!parsed.success) {
          return Response.json({ error: 'invalid_request', details: parsed.error.format() }, { status: 400 });
        }
        const d = parsed.data;

        const deps: WriteMemoryDeps = {
          ingest,
          embed: (texts) => embedder.embed(texts, 'document', { source: 'remember' }),
          searchMemory,
          registerSelfWrite,
          rememberDir: process.env[ENV_REMEMBER_DIR] ?? DEFAULT_REMEMBER_DIR,
          dedupThreshold: Number(process.env[ENV_REMEMBER_DEDUP_THRESHOLD] ?? DEFAULT_REMEMBER_DEDUP_THRESHOLD),
          // Omit `generate` when no transport is configured so writeMemory takes its
          // deterministic frontmatter fallback (name=first line, description=truncated body).
          ...(summarizerTransport !== undefined && { generate: summarizerTransport }),
        } as WriteMemoryDeps;
        if (d.targetDirOverride !== undefined && !isMemoryTargetDir(d.targetDirOverride, deps.rememberDir)) {
          return Response.json({ error: 'invalid_target_dir', detail: 'targetDirOverride must be an absolute folder inside the remember dir or ~/.claude/projects' }, { status: 400 });
        }

        const input: RememberInput = {
          body: d.body,
          type: d.type,
          ...(d.name !== undefined && { name: d.name }),
          ...(d.description !== undefined && { description: d.description }),
          ...(d.slug !== undefined && { slug: d.slug }),
          projectContext: { ...(d.cwd !== undefined && { cwd: d.cwd }) },
          ...(d.sourceObservationId !== undefined && { sourceObservationId: d.sourceObservationId }),
          ...(d.targetDirOverride !== undefined && { targetDirOverride: d.targetDirOverride }),
        };

        const result = await writeMemory(input, deps);
        return Response.json(result, { status: result.ok ? 200 : 500 });
      }

      // Read-side of the shadow ledger: the artifact a human actually reviews.
      if (req.method === 'POST' && url.pathname === '/promote/shadow-report') {
        if (!obsStore) return Response.json({ error: 'unavailable' }, { status: 503 });
        const b = await req.json().catch(() => ({})) as { sample?: number };
        const n = Math.max(1, Math.min(200, Number(b.sample) || 10));
        return Response.json({ ok: true, totals: obsStore.shadowTotals(), keeps: obsStore.shadowKeeps(n) });
      }

      // ONE promotion slice on demand — the CLI loops this rather than holding a single long RPC.
      // Deliberately per-slice: a marathon request would hit the thread-RPC deadline and 503 while
      // the writer carried on (the /remember bug fixed in 0.38.9), and it would lose all progress on
      // Ctrl-C. Slice-at-a-time means the ledger records exactly how far we got.
      if (req.method === 'POST' && url.pathname === '/promote/slice') {
        // activeTransport as well as the boot gate: after a runtime chain exhaustion the wrapper
        // still exists but every call rejects, and a 500 mid-slice reads as a bug. Say 503 instead.
        if (!obsStore || !summarizerTransport || !activeTransport) {
          return Response.json({
            error: 'unavailable',
            detail: activeTransport === null && summarizerTransport
              ? 'promotion needs a summarizer — the provider chain was exhausted at runtime (run `captain-memo doctor`); restart re-walks it'
              : 'promotion needs an observations store and a summarizer',
          }, { status: 503 });
        }
        const parsed = PromoteSliceSchema.safeParse(await req.json().catch(() => ({})));
        if (!parsed.success) {
          return Response.json({ error: 'invalid_request', details: parsed.error.format() }, { status: 400 });
        }
        const { mode, limit, min_recall, re_judge } = parsed.data;
        const store = obsStore;
        const transport = summarizerTransport;
        const sliceCfg = { ...promotionConfig, mode, maxPerRun: limit };
        const result = await runPromotionSlice({
          candidates: () => (mode === 'shadow'
            ? (re_judge ? store.shadowJudgedCandidates(limit) : store.shadowCandidates({ limit, minRecall: min_recall }))
            : store.promotionCandidates({ limit, minRecall: min_recall })),
          judge: buildPromotionJudge(transport),
          writeMemory: (input) => writeMemory(input, {
            ingest, embed: (texts) => embedder.embed(texts, 'document', { source: 'remember' }), searchMemory, registerSelfWrite,
            rememberDir: process.env[ENV_REMEMBER_DIR] ?? DEFAULT_REMEMBER_DIR,
            dedupThreshold: Number(process.env[ENV_REMEMBER_DEDUP_THRESHOLD]) || DEFAULT_REMEMBER_DEDUP_THRESHOLD,
            generate: transport,
          } as WriteMemoryDeps),
          markPromoted: (id, at) => store.markPromoted(id, at),
          markDeclined: (id, at) => store.markDeclined(id, at),
          recordShadow: (v) => store.recordShadowVerdict(v),
          cfg: sliceCfg,
          now: () => Math.floor(Date.now() / 1000),
          log: (line) => console.error(line),
        });
        return Response.json({ ok: true, ...result, totals: store.shadowTotals() });
      }

      // The other half of /remember. Until now nothing could FORGET: `ingest.deleteFile()` existed and
      // did the whole job, but had no route and no command, so the only way to unpublish a memory was
      // to empty its body via another /remember. Deleting the .md by hand de-indexes it only while the worker
      // is running and the folder is watched (the watcher's unlink handler); a file removed while the worker was
      // stopped, or from a folder created after it started, stays indexed and keeps answering searches.
      //
      // Deletes the FILE too, deliberately: leaving it on disk under a watched directory means the
      // watcher re-indexes it on the next tick and the memory comes back.
      //
      // The same route also forgets OBSERVATIONS (what the capture hooks recorded): by time window ({since, until}) or one
      // search hit (a doc_id that starts "observation:"). That deletes the rows, the themes built from them and the queued
      // turns still holding raw text, and it never touches the AI tools' own transcript files.
      if (req.method === 'POST' && url.pathname === '/forget') {
        const body = await req.json();
        const isWindow = typeof body === 'object' && body !== null && ('since' in body || 'until' in body);
        if (isWindow) {
          const w = ForgetWindowSchema.safeParse(body);
          if (!w.success) return Response.json({ error: 'invalid_request', details: w.error.format() }, { status: 400 });
          const bad = forgetWindowError(w.data.since, w.data.until);
          if (bad) return Response.json({ error: 'invalid_request', details: bad }, { status: 400 });
          if (!obsStore) return Response.json({ error: 'observations_unavailable' }, { status: 503 });
          const counts = await forgetObservations({ since: w.data.since, until: w.data.until }, !w.data.dry_run);
          return Response.json({ ok: true, dry_run: w.data.dry_run, scope: 'window', ...counts });
        }
        const parsed = ForgetSchema.safeParse(body);
        if (!parsed.success) {
          return Response.json({ error: 'invalid_request', details: parsed.error.format() }, { status: 400 });
        }
        const { doc_id, path: rawPath, dry_run } = parsed.data;

        if (doc_id?.startsWith('observation:')) {
          if (!obsStore) return Response.json({ error: 'observations_unavailable' }, { status: 503 });
          const counts = await forgetObservations({ docId: doc_id }, !dry_run);
          if (!counts) return Response.json({ error: 'not_found', detail: doc_id }, { status: 404 });
          return Response.json({ ok: true, dry_run, scope: 'observation', ...counts });
        }

        // Resolve to exactly one indexed document. We only ever delete something the index already
        // knows about — never an arbitrary path handed to us, which would make this a file-deletion
        // primitive for anything the worker can reach.
        let target: string | null = null;
        if (rawPath !== undefined) {
          target = meta.getDocument(rawPath) ? rawPath : null;
          if (!target) return Response.json({ error: 'not_indexed', detail: rawPath }, { status: 404 });
        } else {
          // doc_id is `<channel>:<basename-without-.md>`; the channel half narrows the lookup.
          const sep = doc_id!.indexOf(':');
          const channel = sep > 0 ? doc_id!.slice(0, sep) : undefined;
          const stem = sep > 0 ? doc_id!.slice(sep + 1) : doc_id!;
          const matches = meta.findDocumentsByBasename(
            stem.endsWith('.md') ? stem : stem + '.md',
            channel as Parameters<typeof meta.findDocumentsByBasename>[1],
          );
          if (matches.length === 0) {
            return Response.json({ error: 'not_found', detail: doc_id }, { status: 404 });
          }
          if (matches.length > 1) {
            // Refuse rather than pick. Two files can share a basename across directories, and
            // silently deleting the wrong one is unrecoverable.
            return Response.json(
              { error: 'ambiguous', detail: doc_id, candidates: matches.map((m) => m.source_path) },
              { status: 409 },
            );
          }
          target = matches[0]!.source_path;
        }

        const doc = meta.getDocument(target);
        const chunks = doc ? meta.getChunksForDocument(doc.id).length : 0;
        if (dry_run) {
          return Response.json({ ok: true, dry_run: true, path: target, chunks, file_exists: existsSync(target) });
        }

        // Index first, file second. The reverse order can leave the document indexed with its source
        // already gone if the process dies between the two — which reads to every later search as a
        // live memory that cannot be opened.
        await ingest.deleteFile(target);
        let fileRemoved = false;
        try {
          if (existsSync(target)) { unlinkSync(target); fileRemoved = true; }
        } catch (e) {
          // De-indexed but the file survived: say so plainly rather than reporting a clean delete.
          return Response.json({
            ok: true, path: target, chunks, file_removed: false,
            warning: `de-indexed, but the file could not be removed: ${(e as Error).message}`,
          });
        }
        return Response.json({ ok: true, path: target, chunks, file_removed: fileRemoved });
      }

      if (req.method === 'POST' && url.pathname === '/inject/context') {
        const startMs = Date.now();
        const parsed = InjectContextSchema.safeParse(await req.json());
        if (!parsed.success) {
          return Response.json({ error: 'invalid_request', details: parsed.error.format() }, { status: 400 });
        }
        const { formatEnvelope } = await import('./envelope.ts');
        const budget = parsed.data.budget_tokens ?? opts.hookBudgetTokens ?? 4000;

        const trimmed = parsed.data.prompt.trim();
        const cfg = resolveRankConfig(parsed.data.rank_profile, process.env);
        const isShort = trimmed.length < SHORT_PROMPT_THRESHOLD;
        const isNoOp = NO_OP_TOKENS.has(trimmed.toLowerCase());

        if (isShort || isNoOp) {
          const empty = formatEnvelope({
            project_id: opts.projectId,
            budget_tokens: budget,
            hits: [],
            degradation_flags: [],
          });
          return Response.json({
            envelope: empty.envelope,
            hit_count: 0,
            budget_tokens: budget,
            used_tokens: empty.used_tokens,
            channels_searched: [],
            degradation_flags: ['skipped=short_or_no_op'],
            elapsed_ms: Date.now() - startMs,
          });
        }

        const flags: string[] = [];
        let embedding: number[] = [];
        // Timed SEPARATELY from total elapsed (spec 4.1): the budget decision in 4.3 asks "can I
        // afford an embed inside this deadline?", and that is unanswerable from a total alone. Stays
        // null when the embed was skipped, so it is excluded from the p50 rather than counted as 0 —
        // a local sidecar and a hosted embedder differ by an order of magnitude, so a zero would
        // quietly make the hosted case look affordable.
        let embedMs: number | null = null;
        if (!opts.skipEmbed) {
          const embedStart = Date.now();
          try {
            const out = await embedder.embed([trimmed], 'query');
            embedding = out[0] ?? [];
          } catch {
            flags.push('embedder=voyage:keyword-fallback=true', ...embedder.degradationFlags());
          } finally {
            // Recorded even on the failure path: a slow embed that then THREW still consumed the
            // deadline, and hiding that cost is how the window would flatter the worst case.
            embedMs = Date.now() - embedStart;
          }
        } else {
          flags.push('embedder=skipped');
        }

        // Scoped recall drops other projects' hits AFTER the search, so it asks for a deeper pool: on a corpus
        // where most notes belong to other projects, top_k*3 could leave the current project with no slot at all.
        const scopeCwd = resolveRecallScope() === 'project' ? (parsed.data.cwd ?? '') : '';
        const fused = await searchWithRecency(embedding, trimmed, parsed.data.top_k * (scopeCwd ? 6 : 3), cfg);
        const channelsRequested: Array<'memory' | 'skill' | 'observation'> =
          parsed.data.channels ?? ['memory', 'skill', 'observation'];
        // Snippet cap DERIVED from the budget rather than a fixed 600 chars.
        //
        // The 600 was silently pre-empting a ceiling that already existed: formatEnvelope
        // enforces budget_tokens and truncates bodies proportionally, so the real limit was
        // always the budget. With top_k=5 and a 4 000-token budget, 5x600 chars is ~750
        // tokens — 18% of what the caller allowed. Measured across 89 real injections the
        // mean was 736 tokens against a 4 000 budget, and it was the slice doing that, not
        // relevance running out.
        //
        // ~3.6 chars/token is the conservative end of the usual English ratio, so this
        // slightly UNDER-fills and lets formatEnvelope do the exact trimming — the cap is a
        // cheap pre-filter to avoid hauling whole documents into memory, not the enforcer.
        // Floored at the old 600 so a small budget can never make recall worse than before.
        const perHit = Math.max(1, parsed.data.top_k);
        const snippetChars = Math.max(600, Math.floor((budget / perHit) * 3.6));
        const candidates: import('../shared/types.ts').EnvelopeHit[] = [];
        for (const f of fused) {
          const lookup = meta.getChunkById(f.id);
          if (!lookup) continue;
          if (!channelsRequested.includes(lookup.document.channel as 'memory' | 'skill' | 'observation')) continue;
          const m = lookup.chunk.metadata as Record<string, unknown>;
          const text = lookup.chunk.text;
          candidates.push({
            doc_id: lookup.chunk.chunk_id,
            channel: lookup.document.channel,
            source_path: lookup.document.source_path,
            title: (m.section_title ?? m.filename_id ?? m.title ?? 'Untitled') as string,
            // A credential-shaped chunk goes whole: formatEnvelope redacts, THEN cuts to the budget. Cut here first,
            // a secret split by the cap (a private key losing its END line) no longer matches and half of it is injected.
            // Cost of the check (2026-09-29, 1.5 KB slices of README.md, median of 25): 15 candidates 1.8 ms, 150 (top_k 50)
            // 15 ms, one 100 KB chunk 6.9 ms — the prose, base64-block, CLI and repeat rules cost what skipping the key-tail
            // scan on text with no END line saves (1.9 / 16 / 7.5 ms before them). The first redactor: 0.3 / 4 / 1 ms.
            snippet: looksLikeCredential(text) ? text : text.slice(0, snippetChars),
            score: f.score,
            metadata: m,
          });
        }
        // Drop archived (dedup-folded) AND sunk (Tide dormant/archived) observations
        // BEFORE taking top_k, so neither a folded dup nor an ebbed row consumes a slot
        // a live observation should fill. Sunk rows stay reachable via explicit /search.
        let pool = candidates;
        if (scopeCwd) {
          const { ids, roots } = scopedProjectAliases(scopeCwd);
          const projectIds = parsed.data.project_id ? [parsed.data.project_id, ...ids] : ids;
          pool = filterHitsToProject(candidates, { cwd: scopeCwd, projectIds, roots, untaggedIds: ['default', opts.projectId] });
          flags.push(`scope=project:dropped=${candidates.length - pool.length}`);
        }
        const hits = applyTemporalRerank(
          dropSunkForAutoInject(demoteSuperseded(dropArchived(pool), cfg.supersedePenalty)).slice(0, parsed.data.top_k),
          trimmed, cfg, Date.now(),
        );

        // Assembled here rather than after the audit block so the audit line can
        // record what this injection actually cost the context window. Pure —
        // moving it earlier changes nothing about the response.
        const result = formatEnvelope({
          project_id: opts.projectId,
          budget_tokens: budget,
          hits,
          degradation_flags: flags,
          snippet_chars: snippetChars,
        });
        // Only what the envelope carries is audited and bumped: over budget formatEnvelope drops the lowest-ranked
        // hits whole, and a hit the model never saw was not recalled (nor a co-retrieval pair for dreaming).
        const rendered = new Set(result.rendered_ids);
        const shown = hits.filter(h => rendered.has(h.doc_id));

        // Fire-and-forget recall audit (default-ON; disable via CAPTAIN_MEMO_RECALL_AUDIT=0).
        // fused already carries .boosts from applyBoosts (BoostedItem); build a
        // lookup so we can attach provenance to each hit without a second scan.
        {
          type BoostedProvenance = { identifier?: number; branch?: number; rareToken?: number } | undefined;
          const fusedBoostMap = new Map<string, BoostedProvenance>(
            fused.map(f => [f.id, (f as { id: string; boosts?: BoostedProvenance }).boosts]),
          );
          const rawPrompt = parsed.data.prompt;
          void writeRecallAuditLine({
            ts: Date.now(),
            session_id: parsed.data.session_id ?? 'unknown',
            project_id: parsed.data.project_id ?? opts.projectId,
            query: trimmed,
            rank_profile: cfg.profile,
            ...(rawPrompt !== trimmed && { prompt: rawPrompt }),
            injected_tokens: result.used_tokens,
            hits: shown.map(h => {
              const boosts = fusedBoostMap.get(h.doc_id);
              return {
                doc_id: h.doc_id,
                channel: h.channel,
                score: h.score,
                // A credential-shaped hit's snippet is its whole raw chunk: redact before the cut, as the envelope does.
                snippet: redactSecrets(h.snippet).text.slice(0, 200),
                ...(boosts && Object.keys(boosts).length > 0 && { boosts }),
              };
            }),
          });
        }

        // Bump from_auto on every observation surfaced through the auto-
        // injection path. This is the dominant retrieval path in production
        // (fires on every UserPromptSubmit), so without it the recall stats
        // are starved — pre-v5 this gap is exactly why the corpus showed
        // ~0% recalled despite continuous use.
        bumpRetrievalFromResults(shown, 'auto');

        return Response.json({
          envelope: result.envelope,
          hit_count: result.hit_count,
          budget_tokens: budget,
          used_tokens: result.used_tokens,
          channels_searched: channelsRequested,
          degradation_flags: flags,
          elapsed_ms: Date.now() - startMs,
          embed_ms: embedMs,
        });
      }

      if (req.method === 'POST' && url.pathname === '/observation/enqueue') {
        if (!obsQueue) return Response.json({ error: 'observation_pipeline_disabled' }, { status: 503 });
        // Summarizer off by choice ('none', the installer's "skip", #1752): keep nothing. A queue nobody drains only grows,
        // and a provider switched on later would be sent the whole backlog.
        if (resolveSummarizerProviders(process.env[ENV_SUMMARIZER_PROVIDER]).off) return Response.json({ queued: false, summarizer: 'off' });
        const parsed = ObservationEnqueueSchema.safeParse(await req.json());
        if (!parsed.success) {
          return Response.json({ error: 'invalid_request', details: parsed.error.format() }, { status: 400 });
        }
        const { branch, source, origin_agent, ...rest } = parsed.data;
        // The ingress of every hook (Claude Code's PostToolUse / PreCompact and the native Codex, Gemini and Kimi hooks), as the
        // capture driver is for the transcript readers: credential-shaped text out of the prompt and tool text before the queue
        // row, the summarizer prompt and the observation are made. redactEvent is the driver's own function; paths and ids stay.
        // One call per tool use, measured 2026-10-23 (nice 19, load ~3): 30 µs for a typical Bash event, 81 µs for both fields at the
        // hook's 1 500-char cut, 150 µs for text built to hit every gate word, 417 µs with tokens to replace; a booted worker answers
        // the POST in 1.3 ms (p50, clean) / 1.8 ms (tokens): ~0.003% of the engine thread at a tool use every 3 s.
        const id = obsQueue.enqueue({
          ...redactEvent(rest),
          branch: branch ?? null,
          ...(origin_agent !== undefined && { origin_agent }),
          ...(source !== undefined && { source }),
        });
        // PostToolUse is also a heartbeat. If SessionStart raced worker startup,
        // this still proves the Codex hook path before the rollout becomes
        // quiescent and eligible for fallback capture.
        const nativeAgent = source?.match(/^hook:(codex|gemini|kimi)$/)?.[1];
        if (nativeAgent) {
          captureState?.markNativeSession(nativeAgent, parsed.data.session_id, Math.floor(Date.now() / 1000));
        }
        return Response.json({ id, queued: true });
      }

      // Per-row reversal: re-surface a sunk (dormant/archived) observation to active.
      // Writer-only — readers have no obsStore and 503 automatically.
      if (req.method === 'POST' && url.pathname === '/observation/restore') {
        if (!obsStore) return Response.json({ error: 'observation_pipeline_disabled' }, { status: 503 });
        const parsed = RestoreSchema.safeParse(await req.json());
        if (!parsed.success) {
          return Response.json({ error: 'invalid_request', details: parsed.error.format() }, { status: 400 });
        }
        const result = obsStore.restoreObservation(parsed.data.id, Math.floor(Date.now() / 1000));
        return Response.json({ id: parsed.data.id, result, restored: result === 'restored' });
      }

      if (req.method === 'POST' && url.pathname === '/observation/flush') {
        if (!obsQueue || !obsStore || !summarize) {
          // Off by choice (provider 'none', the installer's "skip", #1752): answer, so every Stop does not log a 503.
          if (obsQueue && resolveSummarizerProviders(process.env[ENV_SUMMARIZER_PROVIDER]).off) {
            return Response.json({ processed: 0, observations_created: 0, pending_remaining: obsQueue.pendingCount(), summarizer: 'off' });
          }
          return Response.json({ error: 'observation_pipeline_disabled' }, { status: 503 });
        }
        const parsed = ObservationFlushSchema.safeParse(await req.json());
        if (!parsed.success) {
          return Response.json({ error: 'invalid_request', details: parsed.error.format() }, { status: 400 });
        }
        let total_processed = 0;
        let total_created = 0;
        while (total_processed < parsed.data.max) {
          const remaining = parsed.data.max - total_processed;
          // Use the serialized wrapper so flush calls from Stop hooks don't
          // race the regular tick — both share the same in-flight guard. With a session_id only that session's rows
          // (the Stop hook's own turn); without one the whole queue, as the tick does.
          const result = await processBatchSerialized(Math.min(batchSize, remaining), parsed.data.session_id);
          if (result.processed === 0) break;
          total_processed += result.processed;
          total_created += result.observations_created;
        }
        return Response.json({
          processed: total_processed,
          observations_created: total_created,
          pending_remaining: obsQueue.pendingCount(),
        });
      }

      if (req.method === 'POST' && url.pathname === '/capture/backfill') {
        // captureBackfill is only wired when the capture block armed — which requires a working summarizer
        // (capture feeds it). If it's null, name the real reason instead of blaming "no sources".
        if (!captureBackfill) return Response.json({
          ingested: 0, events: 0, sources: captureSourceIds,
          detail: !summarize
            ? 'cross-AI capture is OFF because the summarizer is not running — run `captain-memo doctor`. Capture feeds the summarizer pipeline, so it stays off until the summarizer works.'
            : 'no cross-AI capture sources active on this host',
        });
        const r = await captureBackfill();
        return Response.json({ ...r, sources: captureSourceIds });
      }

      if (req.method === 'POST' && url.pathname === '/pending_embed/retry') {
        if (!pendingEmbed) return Response.json({ error: 'pending_embed_disabled' }, { status: 503 });
        const parsed = PendingEmbedRetrySchema.safeParse(await req.json());
        if (!parsed.success) {
          return Response.json({ error: 'invalid_request', details: parsed.error.format() }, { status: 400 });
        }
        const due = pendingEmbed.listDue(parsed.data.max);
        return Response.json({
          due_count: due.length,
          total_pending: pendingEmbed.totalCount(),
        });
      }

      return new Response('Not Found', { status: 404 });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return Response.json({ error: message }, { status: 500 });
    }
  };

  const stopResources = async () => {
    if (tickTimer) clearInterval(tickTimer);
    if (reprobeTimer) clearInterval(reprobeTimer);
    if (captureTimer) clearInterval(captureTimer);
    if (retentionTimer) clearInterval(retentionTimer);
    if (retentionFirstSweep) clearTimeout(retentionFirstSweep);
    if (orphanSweepTimer) clearInterval(orphanSweepTimer);
    if (orphanFirstSweep) clearTimeout(orphanFirstSweep);
    if (pluginHealTimer) clearInterval(pluginHealTimer);
    if (pluginHealFirst) clearTimeout(pluginHealFirst);
    orphanSweepStopping = true;
    ivfStopping = true;
    forgetStopping = true;
    if (forgetRetry) { clearTimeout(forgetRetry); forgetRetry = null; }
    if (tideSweepTimer) clearInterval(tideSweepTimer);
    if (ivfSweepTimer) clearTimeout(ivfSweepTimer);
    clearInterval(ivfFillTimer);
    if (qmDedupTimer) clearInterval(qmDedupTimer);
    if (qmSupersedeTimer) clearInterval(qmSupersedeTimer);
    clearInterval(resumeTimer);
    if (semanticTimer) clearInterval(semanticTimer);
    if (themeTimer) clearInterval(themeTimer);
    if (forcedTimer) clearInterval(forcedTimer);
    if (promotionTimer) clearInterval(promotionTimer);
    if (pendingTickTimer) clearInterval(pendingTickTimer);
    embedderProbe?.stop();
    // clearInterval cancels the SCHEDULE, not work already IN FLIGHT. Every background slice below is
    // async (they even yieldToLoop), so one that started before stop() keeps running and then writes its
    // result / audit row into a store we are about to close — "RangeError: Cannot use a closed database",
    // thrown from a timer callback, i.e. an UNHANDLED rejection with no test to attribute it to. Under
    // `bun test` that surfaced as a phantom failure attached to whichever test happened to be running,
    // migrating between files run-to-run. Drain every in-flight job BEFORE the handles go.
    // allSettled, not all: a slice that rejects has already logged + recorded its own errored audit row —
    // here we only care that it is DONE, and one failing slice must not skip the drain of the others.
    await Promise.allSettled([
      processBatchPromise, tideSweepPromise, ivfSweepPromise, captureGate.pending(), qmDedupPromise, qmSupersedePromise, promotionPromise,
      orphanSweepPromise, forgetRunning,
    ].filter((p): p is Promise<unknown> => p != null));
    if (ivfCompactTimer) clearTimeout(ivfCompactTimer);   // after the drain: a sweep slice settling in it schedules one
    await Promise.allSettled(watchers.map((watcher) => watcher.close()));
    if (obsQueue) obsQueue.close();
    if (obsStore) obsStore.close();
    if (captureState) captureState.close();
    if (pendingEmbed) pendingEmbed.close();
    vector.close();
    meta.close();
  };

  if (opts.noServe) {
    // Engine-thread mode: no port bound; the engine serves `handler` over the channel.
    return {
      port: opts.port,
      handler,
      ...(obsStore ? { store: obsStore, bumpRetrieval: relayedBump } : {}),
      embedUsage: () => embedder.usage(),
      stop: stopResources,
    };
  }

  // The inject-latency window for THIS listener, i.e. the standalone worker (#955). The threaded worker keeps its own on main
  // (threaded-main.ts) and engine threads never get here (noServe returns above), so each inject is recorded once. Without it a
  // default install's /stats had no inject_latency and doctor's hook-latency line stayed silent, healthy or timing out.
  // COST (measured 2026-11-23, bun 1.4.2, load ~11-14 on 24 cores, 3 runs): per inject, record() on a full 200-sample window
  // 0.8-1.4 us, the request clone 3-9 us, the response clone 14-31 us, the two JSON.parse 13-54 us: under 0.1 ms on a call that
  // embeds and searches (ms). Per /stats, merging the key into a 7.8 kB body 0.06-0.25 ms.
  const injectLatency = new InjectLatencyRing();
  const serveWithLatency = async (req: Request): Promise<Response> => {
    const path = new URL(req.url).pathname;
    if (req.method === 'POST' && path === '/inject/context') {
      const reqBody = await req.clone().text().catch(() => null);
      const start = Date.now();
      const res = await handler(req);
      recordInjectOutcome(injectLatency, reqBody, await res.clone().text().catch(() => null), Date.now() - start, res.status >= 500);
      return res;
    }
    if (req.method === 'GET' && path === '/stats') {
      const res = await handler(req);
      if (!res.ok) return res;
      const body = await res.text();
      try {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        parsed['inject_latency'] = injectLatency.stats();
        return Response.json(parsed, { status: res.status });
      } catch { return new Response(body, { status: res.status, headers: res.headers }); }
    }
    return handler(req);
  };

  // Worker auth (#229) at the listener only: engine threads call `handler` with serialized requests and no token.
  const authGate = bootWorkerAuthGate();
  const server = Bun.serve({
    port: opts.port,
    // Loopback ONLY — the worker API must never be reachable off-box.
    hostname: '127.0.0.1',
    fetch: async (req) => authGate.check(req) ?? withAuthReport(req, await serveWithLatency(req), authGate),
  });
  const resolvedPort = server.port ?? opts.port;

  // Optional local device-pairing gateway (GitHub #6) — an authenticated HTTP-MCP listener,
  // started only when at least one device is paired. Localhost-only; the operator's own
  // reverse proxy is responsible for public exposure + TLS. One MCP session (server+transport)
  // per client connection, keyed by the transport-assigned mcp-session-id — mirrors
  // the federation gateway's server, the proven reference for this exact pattern.
  // See docs/superpowers/specs/2026-07-05-local-device-pairing-design.md.
  let gatewayServer: ReturnType<typeof Bun.serve> | undefined;
  type GatewaySession = { server: Server; transport: WebStandardStreamableHTTPServerTransport; deviceId: string };
  const gatewaySessions = new Map<string, GatewaySession>();
  const gatewayCfg = loadGatewayConfig(opts.gatewayConfigPath);
  if (gatewayCfg.devices.length > 0) {
    const gatewayPort = process.env.CAPTAIN_MEMO_GATEWAY_PORT
      ? Number(process.env.CAPTAIN_MEMO_GATEWAY_PORT)
      : resolvedPort + 1;
    try {
      gatewayServer = Bun.serve({
        port: gatewayPort,
        hostname: '127.0.0.1',
        async fetch(req) {
          const sid = req.headers.get('mcp-session-id');
          if (sid) {
            const existing = gatewaySessions.get(sid);
            if (!existing) return new Response('unknown session', { status: 404 });
            // The session id is NOT a credential — re-check the bearer of the owning device on every request.
            const g = guardGatewaySession(existing.deviceId, req.headers.get('authorization'), loadGatewayConfig(opts.gatewayConfigPath));
            if (!g.ok) return Response.json(g.body, { status: g.status });
            return existing.transport.handleRequest(req);
          }

          const device = verifyBearer(req.headers.get('authorization'), loadGatewayConfig(opts.gatewayConfigPath));
          if (!device) return Response.json({ error: 'unauthorized' }, { status: 401 });

          const mcpServer = new Server({ name: 'captain-memo-gateway', version: VERSION }, { capabilities: { tools: {} } });
          mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
          mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
            return dispatchTool(request.params.name, request.params.arguments, {
              workerBase: `http://127.0.0.1:${resolvedPort}`,
              sessionId: `gw-${device.id}`,
              cwd: () => '/',
            });
          });
          let session: GatewaySession;
          const transport = new WebStandardStreamableHTTPServerTransport({
            sessionIdGenerator: () => crypto.randomUUID(),
            enableJsonResponse: true,
            maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES,
            onsessioninitialized: (newSid) => { gatewaySessions.set(newSid, session); },
            onsessionclosed: (closedSid) => { gatewaySessions.delete(closedSid); },
          });
          session = { server: mcpServer, transport, deviceId: device.id };
          await mcpServer.connect(transport);
          return transport.handleRequest(req);
        },
      });
      console.log(`[gateway] listening on 127.0.0.1:${gatewayServer.port} (${gatewayCfg.devices.length} device(s) paired)`);
    } catch (err) {
      console.warn(`[gateway] failed to start (port ${gatewayPort} in use?) — continuing without it:`, err);
      gatewayServer = undefined;
    }
  }

  // A boot that succeeds but is slow leaves no other trace (the stalled Windows CI boots of #105), so name it.
  const bootS = Math.round(Date.now() / 1000 - workerStartedAtEpoch);
  if (bootS > 10) console.error(`[worker] slow boot: ready after ~${bootS} s`);

  return {
    port: resolvedPort,
    handler,
    ...(obsStore ? { store: obsStore, bumpRetrieval: relayedBump } : {}),
    stop: async () => {
      for (const s of gatewaySessions.values()) {
        try { await s.server.close(); } catch { /* best-effort */ }
      }
      gatewayServer?.stop(true);
      server.stop(true);
      await stopResources();
    },
  };
}

/** Build WorkerOptions from process.env. Shared by the inline path (runWorkerCli) and
 *  the engine thread (engine.ts) so both boot identically. The caller adds `noServe`. */
/** Cheap "can this provider actually run here?" probe + construction, per provider.
 *
 *  Returns the built summarizer, or `{ skip }` with a human reason the boot log prints. The probes
 *  are deliberately STRUCTURAL (token present and unexpired, binary on PATH, endpoint/key set)
 *  rather than a live model call: a real call against codex or agy spawns a subprocess and costs
 *  seconds plus tokens at EVERY worker start, and the common case — a healthy first entry — must
 *  cost one cheap check, not N expensive ones. The trade is honest and stated: a provider whose
 *  binary exists but is logged OUT still gets selected and fails at first use, where doctor's
 *  summarizer check reports it. Structural probes catch the common misconfiguration (a provider
 *  named in the chain but never set up on this box) without making every boot pay for the rare one. */
async function buildSummarizerFor(
  pv: SummarizerProvider,
  model: string,
  fallbackModels: string[],
  anthropicKey: string | undefined,
): Promise<
  | { summarize: (events: import('../shared/types.ts').RawObservationEvent[]) => Promise<SummarizerResult>;
      transport: import('./summarizer.ts').SummarizerTransport; note: string }
  | { skip: string }
> {
  const wrap = (s: Summarizer, note: string) => ({
    summarize: (events: import('../shared/types.ts').RawObservationEvent[]) => s.summarize(events),
    transport: s.getTransport(),
    note,
  });
  // Bun.which, not `which`: Windows has no `which`, so the old spawn threw and every CLI provider was
  // "not on PATH" there. The resolved path is handed to the transport so it spawns exactly that file.
  const { cliOnPath } = await import('../shared/cli-on-path.ts');

  if (pv === 'claude-oauth') {
    const { createClaudeOauthTransport, readClaudeOauthToken } = await import('./summarizer-claude-oauth.ts');
    const probe = readClaudeOauthToken();
    if (!probe) return { skip: 'no OAuth token at ~/.claude/.credentials.json (run `claude login`)' };
    const expiresIn = Math.floor((probe.expiresAt - Date.now()) / 60_000);
    if (expiresIn <= 0) return { skip: 'OAuth token has expired (run `claude login`)' };
    // An env-supplied token carries expiresAt = MAX_SAFE_INTEGER (it has no expiry we can see), which
    // rendered as "expires in ~150090216061 min". Say what is actually true instead.
    const expiryNote = probe.expiresAt === Number.MAX_SAFE_INTEGER
      ? 'token from env (no expiry known)'
      : `token expires in ~${expiresIn} min`;
    return wrap(
      new Summarizer({ apiKey: '', model, fallbackModels, transport: createClaudeOauthTransport() }),
      `direct api.anthropic.com, no API key, no subprocess; model ${model}; ${expiryNote}`,
    );
  }
  if (pv === 'claude-code') {
    const claudeBin = cliOnPath('claude');
    if (!claudeBin) return { skip: '`claude` not on PATH' };
    const { createClaudeCodeTransport } = await import('./summarizer-claude-code.ts');
    return wrap(
      new Summarizer({ apiKey: '', model, fallbackModels, transport: createClaudeCodeTransport({ bin: claudeBin }) }),
      `Max/Pro plan auth via 'claude -p'; model ${model}`,
    );
  }
  if (pv === 'codex') {
    const codexBin = cliOnPath('codex');
    if (!codexBin) return { skip: '`codex` not on PATH (npm i -g @openai/codex, then `codex login`)' };
    const { createCodexTransport } = await import('./summarizer-codex.ts');
    return wrap(
      new Summarizer({ apiKey: '', model, fallbackModels, transport: createCodexTransport({ bin: codexBin }) }),
      `ChatGPT Plus/Pro auth via 'codex exec', model ${model}; ~6-7s/call — agent boot, not inference`,
    );
  }
  if (pv === 'agy') {
    const agyBin = cliOnPath('agy');
    if (!agyBin) return { skip: '`agy` not on PATH (install Antigravity CLI, then run `agy` once to log in)' };
    const { createAgyTransport } = await import('./summarizer-agy.ts');
    return wrap(
      new Summarizer({ apiKey: '', model, fallbackModels, transport: createAgyTransport({ bin: agyBin }) }),
      `Google account via Antigravity CLI, model ${model}; ~3.4-5.5s/call, isolated $HOME`,
    );
  }
  if (pv === 'openai-compatible') {
    const endpoint = process.env[ENV_OPENAI_ENDPOINT];
    if (!endpoint) return { skip: `${ENV_OPENAI_ENDPOINT} is not set (e.g. http://localhost:11434/v1/chat/completions)` };
    const apiKey = process.env[ENV_OPENAI_API_KEY];
    const { createOpenAITransport } = await import('./summarizer-openai.ts');
    return wrap(
      new Summarizer({
        apiKey: '', model, fallbackModels,
        transport: createOpenAITransport({ endpoint, ...(apiKey !== undefined && { apiKey }) }),
      }),
      `${endpoint}${apiKey ? ' [auth]' : ' [no auth]'}; model ${model}`,
    );
  }
  if (!anthropicKey) return { skip: `${ENV_ANTHROPIC_API_KEY} is not set` };
  return wrap(
    new Summarizer({ apiKey: anthropicKey, model, fallbackModels }),
    `Anthropic API key; model ${model}`,
  );
}

export async function buildWorkerOptionsFromEnv(): Promise<WorkerOptions> {
  const port = Number(process.env.CAPTAIN_MEMO_WORKER_PORT ?? DEFAULT_WORKER_PORT);
  const projectId = process.env.CAPTAIN_MEMO_PROJECT_ID ?? 'default';
  const embedderEndpoint = process.env.CAPTAIN_MEMO_EMBEDDER_ENDPOINT ?? DEFAULT_VOYAGE_ENDPOINT;
  const embedderModel = process.env.CAPTAIN_MEMO_EMBEDDER_MODEL ?? 'voyageai/voyage-4-nano';
  const embedderApiKey = process.env.CAPTAIN_MEMO_EMBEDDER_API_KEY;
  // 'aelita' speaks the {texts, input_type} + x-aelita-token shape used by
  // Aelita's internal embedder VM; 'openai' (default) speaks the standard
  // {input, model, input_type} + Bearer-auth shape used by Voyage hosted,
  // OpenAI, OpenRouter, Ollama, etc. Anything else falls back to 'openai'.
  const embedderApiFormatRaw = (process.env.CAPTAIN_MEMO_EMBEDDER_API_FORMAT ?? 'openai').toLowerCase();
  const embedderApiFormat: 'openai' | 'aelita' = embedderApiFormatRaw === 'aelita' ? 'aelita' : 'openai';
  // Override knob for users running an embedder we don't know about. When
  // unset, startWorker falls back to embedderMaxTokens(model) — a per-model
  // table that defaults to a conservative 512 for unknown models.
  const embedderMaxInputTokensRaw = process.env.CAPTAIN_MEMO_EMBEDDER_MAX_TOKENS;
  const embedderMaxInputTokens = embedderMaxInputTokensRaw
    ? Number(embedderMaxInputTokensRaw)
    : undefined;
  const embeddingDimension = Number(process.env.CAPTAIN_MEMO_EMBEDDING_DIM ?? 2048);
  // Honor the install wizard's keyword-only mode — without this read, a user
  // who picked "skip embedder" still gets every chunk silently zero-vectored.
  const skipEmbed = process.env.CAPTAIN_MEMO_SKIP_EMBED === '1';
  const vectorDbPath = join(VECTOR_DB_DIR, 'embeddings.db');

  const watchMemory = process.env.CAPTAIN_MEMO_WATCH_MEMORY;
  // Skill discovery is zero-config: missing means `auto`. An explicitly empty
  // value is the opt-out and stays empty through resolveSkillWatchSetting().
  const watchSkills = resolveSkillWatchSetting(process.env.CAPTAIN_MEMO_WATCH_SKILLS);
  const watchCapabilities = resolveCapabilityWatchSetting(process.env.CAPTAIN_MEMO_WATCH_CAPABILITIES);

  const watchSources: Array<{ paths: string[]; channel: 'memory' | 'skill' | 'capability' }> = [];
  if (watchMemory) {
    // `auto` expands to every OTHER AI assistant's memory location that actually
    // exists here (Codex, Gemini, Cursor, Copilot, AGENTS.md, …) — see
    // shared/ai-memory-sources.ts. It composes: `auto,/my/notes/*.md` is a union,
    // so a hand-written glob is still available and never has to be replaced.
    const watchPaths = [...new Set(
      watchMemory.split(',').map(s => s.trim()).filter(Boolean)
        .flatMap(p => p === 'auto' ? discoverMemoryGlobs() : [p]),
    )];
    watchSources.push({ paths: watchPaths, channel: 'memory' });
    if (watchMemory.split(',').some(s => s.trim() === 'auto')) {
      console.error(`[worker] watch memory: auto-detected ${watchPaths.length} memory source(s) — ${watchPaths.join(', ')}`);
    }
  }
  if (watchSkills) {
    const paths = [...new Set(
      watchSkills.split(',').map(s => s.trim()).filter(Boolean)
        .flatMap(p => p === 'auto' ? discoverSkillGlobs() : [p]),
    )];
    if (paths.length > 0) watchSources.push({ paths, channel: 'skill' });
    if (watchSkills.split(',').some(s => s.trim() === 'auto')) {
      console.error(`[worker] watch skills: auto-detected ${paths.length} skill source(s) — ${paths.join(', ')}`);
    }
  }
  if (watchCapabilities) {
    const paths = [...new Set(
      watchCapabilities.split(',').map(s => s.trim()).filter(Boolean)
        .flatMap(p => p === 'auto' ? discoverCapabilityGlobs() : [p]),
    )];
    if (paths.length > 0) watchSources.push({ paths, channel: 'capability' });
    if (watchCapabilities.split(',').some(s => s.trim() === 'auto')) {
      console.error(`[worker] watch capabilities: auto-detected ${paths.length} plugin/extension source(s) — ${paths.join(', ')}`);
    }
  }

  const anthropicKey = process.env[ENV_ANTHROPIC_API_KEY];
  const hookBudgetTokens = Number(process.env[ENV_HOOK_BUDGET_TOKENS] ?? DEFAULT_HOOK_BUDGET_TOKENS);
  const observationBatchSize = Number(process.env[ENV_OBSERVATION_BATCH_SIZE] ?? DEFAULT_OBSERVATION_BATCH_SIZE);
  const observationTickMs = Number(process.env[ENV_OBSERVATION_TICK_MS] ?? DEFAULT_OBSERVATION_TICK_MS);

  // Summarizer provider toggle:
  //   - 'claude-oauth' (default): direct HTTPS with Claude Code's OAuth token.
  //     No key, no subprocess, ~700 ms/call. Needs a Max/Pro plan.
  //   - 'anthropic':      direct SDK call, requires ANTHROPIC_API_KEY (paid).
  //   - 'claude-code':    shells out to `claude -p`; Max/Pro plan, ~1-2 s.
  //   - 'openai-compatible': any /v1/chat/completions (Ollama, OpenAI, …).
  //   - 'codex':          shells out to `codex exec`; ChatGPT Plus/Pro, no key,
  //     ~6-7 s. The only zero-key path for someone with no Anthropic plan.
  //   - 'agy':            shells out to `agy -p`; Google account, no key.
  // An unrecognized value (e.g. a customer who tried to set "codex,agy") FAILS LOUD with the
  // valid list rather than silently working — see shared/summarizer-provider.ts.
  const { providers: summarizerProviders, warning: providerWarning, off: summarizerOff } =
    resolveSummarizerProviders(process.env[ENV_SUMMARIZER_PROVIDER]);
  if (providerWarning) console.error(`[worker] ${ENV_SUMMARIZER_PROVIDER}: ${providerWarning}`);
  // Head of the chain — what the pinned model binds to. With 'none' the chain is empty and nothing runs; the default
  // only fills the model fields below.
  const provider = summarizerProviders[0] ?? DEFAULT_SUMMARIZER_PROVIDER;

  // Model defaults are provider-shaped: DEFAULT_SUMMARIZER_MODEL is a Claude slug,
  // and handing a Claude slug to `codex exec` is an instant 400. Resolve the
  // default AFTER the provider is known. An explicit CAPTAIN_MEMO_SUMMARIZER_MODEL
  // always wins — the user may be on a plan with a different allowed model set.
  // claude-code is the CLI, not the API: it takes the 'haiku' alias (always the current release)
  // and can be handed no model at all. The API providers must name a full id — aliases 404 there.
  // A Record, not a ternary chain: a provider added to SummarizerProvider and forgotten here is a
  // TYPE ERROR, not a silent fall-through to the trailing arm. That fall-through is not theoretical
  // — it is how claude-code shipped pointing at a Claude API slug with dated API fallbacks, when the
  // CLI it actually drives takes aliases (fixed 0.41.2). The union has six members and will grow.
  const DEFAULT_MODEL_BY_PROVIDER: Record<SummarizerProvider, string> = {
    'codex': DEFAULT_CODEX_MODEL,
    'agy': DEFAULT_AGY_MODEL,
    'claude-code': DEFAULT_CLAUDE_CODE_MODEL,
    'claude-oauth': DEFAULT_SUMMARIZER_MODEL,
    'anthropic': DEFAULT_SUMMARIZER_MODEL,
    'openai-compatible': DEFAULT_SUMMARIZER_MODEL,
  };
  const DEFAULT_FALLBACKS_BY_PROVIDER: Record<SummarizerProvider, string[]> = {
    'codex': DEFAULT_CODEX_FALLBACKS,
    'agy': DEFAULT_AGY_FALLBACKS,
    'claude-code': DEFAULT_CLAUDE_CODE_FALLBACKS,
    'claude-oauth': DEFAULT_SUMMARIZER_FALLBACKS,
    'anthropic': DEFAULT_SUMMARIZER_FALLBACKS,
    'openai-compatible': DEFAULT_SUMMARIZER_FALLBACKS,
  };
  const defaultModelFor = (pv: SummarizerProvider): string => DEFAULT_MODEL_BY_PROVIDER[pv];
  const defaultFallbacksFor = (pv: SummarizerProvider): string[] => DEFAULT_FALLBACKS_BY_PROVIDER[pv];
  const providerDefaultModel = defaultModelFor(provider);
  const providerDefaultFallbacks = defaultFallbacksFor(provider);
  const summarizerModel = process.env[ENV_SUMMARIZER_MODEL] ?? providerDefaultModel;
  const summarizerFallbacksRaw = process.env[ENV_SUMMARIZER_FALLBACKS];
  // NOTE: agy model names contain commas? No — but they DO contain spaces and parens
  // ('Gemini 3.5 Flash (Low)'). Comma stays a safe separator; don't switch to spaces.
  const summarizerFallbacks = summarizerFallbacksRaw
    ? summarizerFallbacksRaw.split(',').map(s => s.trim()).filter(Boolean)
    : providerDefaultFallbacks;

  // PROBE the chain and pick the FIRST provider that can actually run.
  //
  // The probes are deliberately STRUCTURAL and entries AFTER the first success are never probed, so
  // a healthy first entry costs one cheap check — see buildSummarizerFor's header.
  //
  // ONE walk, used twice: at boot with no exclusions, and again at RUNTIME (via rebuildSummarizer
  // below) with the providers that have since been demoted. Passing the walk rather than a second
  // transport is what keeps the model-per-provider and credential logic here, in the one place that
  // resolved the chain, instead of leaking it into the worker.
  const walkChain = async (
    exclude: SummarizerProvider[],
  ): Promise<{
    built: {
      summarize: (events: import('../shared/types.ts').RawObservationEvent[]) => Promise<SummarizerResult>;
      transport: import('./summarizer.ts').SummarizerTransport;
      provider: SummarizerProvider;
      note: string;
    } | null;
    skips: Array<{ provider: string; reason: string }>;
  }> => {
    const skips: Array<{ provider: string; reason: string }> = [];
    for (const candidate of summarizerProviders) {
      if (exclude.includes(candidate)) continue;
      // The pinned model belongs to the provider the customer pinned it FOR. Handing a Claude slug
      // to `codex exec` is an instant 400 (see the provider-shaped defaults above), so the override
      // binds to the head of the chain only; every later provider uses its own defaults. NOTE: head
      // means "what the customer wrote first", not "first one we are still allowed to try" — a
      // demoted head must not hand its pinned model to its successor.
      const isHead = candidate === summarizerProviders[0];
      const mdl = isHead ? summarizerModel : defaultModelFor(candidate);
      const fbs = isHead ? summarizerFallbacks : defaultFallbacksFor(candidate);

      const built = await buildSummarizerFor(candidate, mdl, fbs, anthropicKey);
      if ('skip' in built) {
        skips.push({ provider: candidate, reason: built.skip });
        console.error(`[worker] summarizer provider ${candidate} SKIPPED — ${built.skip}`);
        continue;
      }
      return { built: { ...built, provider: candidate }, skips };
    }
    return { built: null, skips };
  };

  const boot = await walkChain([]);
  const summarize = boot.built?.summarize;
  const summarizerTransport = boot.built?.transport;
  const activeProvider = boot.built?.provider;
  const providerSkips = boot.skips;
  if (boot.built) console.error(`[worker] summarizer provider = ${boot.built.provider} — ${boot.built.note}`);

  if (!summarizerTransport && summarizerOff) {
    // The installer's "skip" (#1752): off on purpose. One line, and no claude-oauth default behind the user's back.
    console.error(`[worker] summarizer off (${ENV_SUMMARIZER_PROVIDER}=none): session events are not kept and nothing is sent to a summarizer provider.`);
  } else if (!summarizerTransport) {
    console.error(
      `[worker] observation summarizer disabled — no provider in "${summarizerProviders.join(', ')}" could start.\n` +
      (providerSkips.length
        ? providerSkips.map(s => `         - ${s.provider}: ${s.reason}`).join('\n') + '\n'
        : '') +
      `         Set ${ENV_SUMMARIZER_PROVIDER} to one or more of:\n` +
      `         - claude-oauth       (Claude Max/Pro, no key, fastest)\n` +
      `         - claude-code        (Max/Pro plan, no key)\n` +
      `         - codex              (ChatGPT Plus/Pro, no key — run \`codex login\`)\n` +
      `         - agy                (Google account, no key — run \`agy\` once to log in)\n` +
      `         - openai-compatible  + ${ENV_OPENAI_ENDPOINT} (Ollama / LM Studio / OpenAI / etc.)\n` +
      `         - ${ENV_ANTHROPIC_API_KEY}=sk-...        (direct Anthropic API)\n` +
      `         A comma-separated list is an ordered preference, e.g. "claude-oauth,codex,agy".`
    );
  }

  return {
    port,
    projectId,
    ...(activeProvider !== undefined && { summarizerProvider: activeProvider }),
    ...(providerSkips.length > 0 && { summarizerSkips: providerSkips }),
    metaDbPath: META_DB_PATH,
    embedderEndpoint,
    embedderModel,
    ...(embedderApiKey !== undefined && { embedderApiKey }),
    embedderApiFormat,
    ...(embedderMaxInputTokens !== undefined && { embedderMaxInputTokens }),
    vectorDbPath,
    embeddingDimension,
    skipEmbed,
    ...(watchSources.length > 0 && { watchSources }),
    observationQueueDbPath: QUEUE_DB_PATH,
    observationsDbPath: OBSERVATIONS_DB_PATH,
    pendingEmbedDbPath: PENDING_EMBED_DB_PATH,
    hookBudgetTokens,
    observationBatchSize,
    observationTickMs,
    ...(summarize !== undefined && { summarize }),
    ...(summarizerTransport !== undefined && { summarizerTransport }),
    // Always wired. It was wired only when boot produced a summarizer ("nothing to fail over from"), which left a
    // worker that boots without one, or loses its last one at runtime, with no way to walk the chain again: the
    // re-probe in startWorker needs it. demoteProvider still needs a known current provider, so failover is unchanged.
    rebuildSummarizer: async (exclude: SummarizerProvider[]) => {
      const r = await walkChain(exclude);
      return r.built ? { ...r.built, skips: r.skips } : null;
    },
  };
}

/** Once the port is open: append the captain-memo tool approvals a release added to Codex's config.toml (cross-ai.ts
 *  refreshCodexToolApprovals: append-only, only where captain-memo is already registered, never throws; opt out with
 *  CAPTAIN_MEMO_CODEX_APPROVALS=0). It goes by the worker's OWN process.env, so a CODEX_HOME outside ~/.codex has to be in
 *  worker.env (or the unit) for it to be followed; `doctor` and `connect` read it from the shell. The boot is the one place
 *  every update route ends: the auto-update, `captain-memo restart`, and the SessionStart hook's restart of a worker older
 *  than its plugin.
 *  Cost, measured here with the 23 tools and a config that registers the server but approves none: ~4 ms to append all the
 *  blocks, ~1 ms to read the file and find nothing missing; once per boot, off the request path. The dynamic import of
 *  cross-ai.ts was 55-70 ms in a bare bun process (an upper bound: the worker has loaded part of its imports already, which
 *  I did not measure). */
async function refreshCodexApprovals(): Promise<void> {
  try {
    const { refreshCodexToolApprovals } = await import('../cli/cross-ai.ts');
    refreshCodexToolApprovals(homedir(), process.env, (line) => console.log(`[worker] ${line}`));
  } catch (e) { console.warn('[worker] codex approvals: ' + (e as Error).message); }
}

// Exported so a `bin/captain-memo-worker` shim can call this explicitly.
// Avoid gating on `import.meta.main` alone: when this file is imported
// (rather than invoked directly), `import.meta.main` is false and the
// startup body would silently no-op.
export async function runWorkerCli(): Promise<void> {
  // Seed process.env from worker.env BEFORE reading any config below. On Linux the
  // systemd unit already injected these via EnvironmentFile (loadWorkerEnv then
  // no-ops, since it never overwrites a set var); on Windows the Scheduled Task
  // launches `bun` with no env injection, so this is the ONLY place secrets load.
  loadWorkerEnv();
  // BEFORE any Database is opened: setCustomSQLite is process-global and Bun ignores it
  // once a connection exists. macOS needs it or vec0 cannot load at all.
  ensureExtensionCapableSqlite();

  // Windows has no journal: a Scheduled-Task-launched worker runs detached, so its
  // console output would vanish. Tee stdout/stderr to LOGS_DIR/worker.log so doctor
  // and the user can diagnose. No-op on Linux (systemd journals stdout). Best-effort.
  if (process.platform === 'win32') {
    try {
      const { createWriteStream, mkdirSync: mkdir } = await import('fs');
      const { LOGS_DIR } = await import('../shared/paths.ts');
      mkdir(LOGS_DIR, { recursive: true });
      const logStream = createWriteStream(join(LOGS_DIR, 'worker.log'), { flags: 'a' });
      const tee = (orig: (...a: unknown[]) => void) => (...args: unknown[]) => {
        try { logStream.write(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ') + '\n'); } catch { /* ignore */ }
        orig(...args);
      };
      console.log = tee(console.log.bind(console)) as typeof console.log;
      console.error = tee(console.error.bind(console)) as typeof console.error;
    } catch { /* logging is best-effort; never block startup */ }
    // An update does not touch the Scheduled Task: a task that still starts us through VBScript is moved over here.
    const { scheduleLauncherSwitch } = await import('../services/service-manager/windows-launcher.ts');
    const health = `http://127.0.0.1:${Number(process.env.CAPTAIN_MEMO_WORKER_PORT ?? DEFAULT_WORKER_PORT)}/health`;
    scheduleLauncherSwitch(join(import.meta.dir, '../..'), async () => {
      try { return ((await (await fetch(health, { signal: AbortSignal.timeout(5_000) })).json()) as { healthy?: boolean }).healthy === true; } catch { return false; }
    });
  }

  const { mkdirSync } = await import('fs');
  const { dirname } = await import('path');
  const { DATA_DIR } = await import('../shared/paths.ts');

  // Ensure data directories exist on first run — every store opens a SQLite
  // file inside DATA_DIR, and bun:sqlite won't create missing parent dirs.
  mkdirSync(DATA_DIR, { recursive: true });
  mkdirSync(VECTOR_DB_DIR, { recursive: true });
  mkdirSync(dirname(META_DB_PATH), { recursive: true });
  // DATA_DIR holds the secret-bearing meta DB → owner-only traversal (0700). Best-effort; never blocks
  // boot. (The meta DB file itself is additionally chmod'd 0600 in startWorker.)
  chmodSecret(DATA_DIR, 0o700);
  // #1628: a running `captain-memo vacuum` owns every store. Wait it out (polling, logged once) instead of opening one:
  // Restart=always and every self-heal can start us mid-vacuum, and opening a store then crash-loops on "database is locked".
  await (await import('../shared/vacuum-lock.ts')).waitWhileVacuumRuns((l) => console.error(`[worker] ${l}`));

  // "I am coming up" — from here until the port is open this worker is unreachable but ALIVE, and a
  // hook that finds no HTTP must wait rather than hard-kill it mid-boot (see shared/worker-transition.ts).
  // Say so if it fails: silently, this reinstates the original bug (a session opening during the boot
  // reclaims the port from under us) with nothing in the log to explain why.
  if (!markTransition({ phase: 'booting' })) {
    console.error('[worker] could not write the transition breadcrumb — a session starting now may reclaim the port mid-boot');
  }

  const port = Number(process.env.CAPTAIN_MEMO_WORKER_PORT ?? DEFAULT_WORKER_PORT);
  if (process.env.CAPTAIN_MEMO_WORKER_THREADED === '1') {
    const { startThreadedWorker } = await import('./threaded-main.ts');
    // startThreadedWorker logs its own "listening … (threaded: …)" line on success, or a
    // single-threaded-fallback line if the engine can't come up — so the message always
    // reflects the path that actually bound the port.
    const handle = await startThreadedWorker(port);
    clearTransition();                 // listening — no longer in transition
    void refreshCodexApprovals();
    const shutdown = async () => { await handle.stop(); process.exit(0); };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  const opts = await buildWorkerOptionsFromEnv();
  const handle = await startWorker(opts);
  clearTransition();                   // listening — no longer in transition
  void refreshCodexApprovals();
  console.log(`[worker] listening on http://127.0.0.1:${handle.port}`);

  const shutdown = async () => {
    await handle.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// Direct invocation (`bun src/worker/index.ts` from systemd unit). Keep the
// guard for convenience but the function is exported above for wrappers.
if (import.meta.main) {
  runWorkerCli().catch((err) => {
    console.error('[worker] startup failed:', err);
    process.exit(1);
  });
}
