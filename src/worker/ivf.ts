// src/worker/ivf.ts — pure IVF (inverted-file) clustering math for the ANN vector
// index (Track A2). No I/O, no deps beyond shared vector-math. Mirrors tide.ts's
// shape (config + pure functions); consumed by vector-store.ts (storage) and
// ivf-sweep.ts (the bounded background sweep that keeps clusters current).
import { cosine, centroid } from '../shared/vector-math.ts';

export interface IvfConfig {
  /** Master switch. Default OFF — new, unvalidated-in-production code; opt in
   *  with CAPTAIN_MEMO_IVF_ENABLED=1 once verified on your own corpus. */
  enabled: boolean;
  /** Below this many vectors in a collection, skip clustering entirely — brute
   *  force stays, and it's already fast at this scale. */
  minCorpusSize: number;
  /** Target vectors per cluster (sqlite-vec's own partition-key guidance is
   *  "~100s of vectors per partition value"). K is derived from corpus size
   *  divided by this, not hardcoded. */
  targetPerCluster: number;
  /** Clusters probed per query — the recall/speed knob. */
  probeClusters: number;
  /** Clusters probed once the index is dense (probeClustersFor). Absent: probeClusters whatever the fill. */
  denseProbeClusters?: number;
  /** Sweep bounds: vectors processed per slice, ms between slices. Mirrors
   *  Tide's sweep shape exactly. */
  /** Rows per sweep slice.
   *
   *  Tuned against BOTH costs, not just throughput — measuring rows/second alone is what led to
   *  256 and took the worker down twice. One slice is ONE transaction, so the batch size is also
   *  how long the exclusive write lock is held, and every RPC queues behind it. Measured on the
   *  real 143k-vector store:
   *
   *    batch |  ms/row | lock held | full build
   *        1 |   16.07 |     16 ms |  38.5 min   never blocks, but slow
   *       32 |    4.55 |    146 ms |  10.9 min
   *       64 |    3.01 |    192 ms |   7.2 min   <- best of both
   *      128 |    4.39 |    562 ms |  10.5 min
   *      256 |   33.46 |   8567 ms |  80.1 min   blocks everything; vec0 goes superlinear
   *
   *  Past ~64 the vec0 partition rewrite degrades sharply, so the large batch is worse on BOTH
   *  axes — it is not even a throughput-for-latency trade. */
  sweepBatch: number;
  /** Cadence once the index has CONVERGED — every vector assigned, nothing left to do but
   *  rebalance. Slow on purpose: the sweep never terminates, so this runs forever. */
  sweepIntervalMs: number;
  /** Cadence while the index is still BEING BUILT — legacy rows to migrate or vectors to
   *  assign. Fast on purpose; see the default for the arithmetic. */
  buildIntervalMs: number;
  /** Mini-batch centroid update learning-rate floor — a centroid's per-batch
   *  update weight never drops below this even after many hits, so it keeps
   *  adapting instead of freezing solid once a cluster has seen a lot of data. */
  minLearningRate: number;
  /** Split any cluster holding more than this many times targetPerCluster vectors (see the sweep's split). 0 never splits.
   *  The count of clusters is otherwise chosen once, at the bootstrap. */
  regrowRatio: number;
}

export const DEFAULT_IVF_CONFIG: IvfConfig = {
  // ON by default as of the measured build. A flat scan is exact but linear: 1166 ms p50 on a
  // 143,720-vector store, and every store grows. Waiting for users to discover an env var means
  // the ones who never read the docs get the slowest search, which is backwards.
  //
  // Safe to default because it degrades to a no-op rather than to wrong answers: nothing happens
  // below minCorpusSize, every query also probes the not-yet-assigned partition unconditionally
  // so a partial index hides nothing, and below ~16 clusters the probe reads the whole corpus
  // anyway (recall 1.0). The approximation only bites once a store is genuinely large, which is
  // exactly where the 25x is worth 0.938 recall.
  enabled: true,
  minCorpusSize: 3000,
  targetPerCluster: 300,
  // Measured on the live 143,726-vector / 477-centroid index, 50 probes spread across the
  // corpus, recall@10 against an exhaustive scan as ground truth:
  //
  //   probe   p50      recall@10
  //       1   6.2 ms       0.384
  //       4  15.3 ms       0.748
  //       8  27.2 ms       0.858   <- previous default: silently lost 14% of true neighbours
  //      16  47.5 ms       0.938
  //      32  95.2 ms       0.978
  //
  // 16 costs +20 ms inside a 397-782 ms end-to-end search (the probe is a small fraction; query
  // embedding, FTS and ranking dominate), so the extra latency is under 4% of what a caller
  // feels while recall gains 8 points. Recall is the reason this index exists — a fast search
  // that drops a relevant memory has failed at the only job it has.
  //
  // How full the chunks are moves the cost more than the probe count does: a query scans whole chunks, holes included.
  // Measured on a copy of the dev store (450,057 vectors, 471 clusters, 2026-12-05), p50 / p95, recall@10 against the exact scan:
  //
  //   fill               probe 16           probe 24
  //   50.9% (as found)   637 / 1045 ms      920 / 1233 ms
  //   79.0% (compacted)  386 /  505 ms      593 /  747 ms
  //   recall@10          0.978              0.988
  //
  // So a dense index (DENSE_INDEX_FILL) probes 24: more recall, still faster than 16 on the sparse index. A sparse one stays at 16:
  // 24 there is too close to the 1.5 s the memory hook waits (1,233 ms p95).
  probeClusters: 16,
  denseProbeClusters: 24,
  sweepBatch: 64,
  // Two cadences, because the sweep has two phases with opposite needs and one interval cannot
  // serve both. Measured: a batch-64 slice costs ~376 ms (167 getUnclusteredChunks + 17
  // countVectors + 192 reassign at the 3.01 ms/row above).
  //
  //   interval | writer duty | time to build 143,720 vectors
  //      60 s  |       0.6%  |  37.4 HOURS   <- one interval for both phases meant this
  //       2 s  |      18.8%  |  75 min
  //       1 s  |      37.6%  |  37 min       rejected: over the 25% writer-duty budget
  //
  // 60 s while building is why anyone would reach for CAPTAIN_MEMO_IVF_SWEEP_MS at all, and
  // lowering that knob is how a converged index ends up rebalancing every 2 s forever, pinning
  // a core. Splitting the phases removes the reason to touch it.
  sweepIntervalMs: 60_000,
  buildIntervalMs: 2_000,
  minLearningRate: 0.01,
  // Shipped OFF 2026-11-23: on a busy box (load 7-15) search ran 0.5-1.1 s while splitting, against the 1.5 s the memory
  // hook waits. Re-measured idle on 2026-12-09 (below) and turned on. A cluster past 3 x 300 = 900 vectors is split
  // (see the sweep's splitSlice). A split moves one cluster's rows straight to
  // seeds drawn from its own members, so search never scans a parked partition flat; the rebuild this replaced sent every row
  // back to unclustered and made each search 4.8-9.3 s for ~11 h at 279k, against the 1.5 s the memory hook waits.
  // MEASURED on a copy of the dev store (2026-11-23: 400,797 vectors, 477 clusters, 232 of them past 900 holding 341,958 rows,
  // box at load 7-15), 160 split slices of 64 rows: slice 198 ms p50 / 561 p95 / 1,029 max, the write transaction 67 ms p50 /
  // 327 p95 / 458 max (~3% of writer time at the 2 s gap); search during the split 507-641 ms p50, 873 ms p95, 1,141 max,
  // against 515-897 ms p50 warm with no split running; recall@10 of probe-16 against probing every cluster 0.987 on the
  // partly split copy, 0.953 before (30 random probes each). The whole store: ~5,300 slices, roughly 3-4 h, K 477 -> ~1,385.
  // ON at 3 since 0.63.1 (owner, 2026-12-10, #1394). MEASURED 2026-12-09 on a copy of the same store, box idle 80-98%:
  // first build of all 400,803 vectors 6,265 slices (5.0 h at the worker's cadence), then the split 668 slices, +24 min
  // (+8%), K 1,336 -> 1,433, clusters past 900 39 -> 0, recall@10 probe 16 0.97 -> 0.97; the grown copy (469 clusters,
  // 232 past 900) 5,732 slices (3.5 h), search p50 483 -> 154 ms warm, never above the unsplit p50 while splitting.
  // A split slice writes the same 64-row batch as an assignment: write 43 ms p50 / 156 p95 (one 2.26 s outlier in 668).
  regrowRatio: 3,
};

/** A build slice is followed by at least this many slice-times of quiet, so the writer is busy at most 1/(1+3) = 25% of the
 *  time (the owner's budget) however slow the box or large the index makes a slice. buildIntervalMs alone could not hold it:
 *  its 2 s was sized for a 376 ms slice (18.8%), which counted neither the nearest-centroid ranking nor the centroid rewrite.
 *  MEASURED on a copy of the dev store (279,227 vectors, 931 centroids, 2026-10-14, nice 19, box at load 8-13), 20 real assign
 *  slices with the touched-only centroid write: 1.6 s p50, 3.6 p95 (mean 1.75 s; 2.4 s before that write, on a busier box), so
 *  at a fixed 2 s gap the writer was busy 47% (45% at p50; 54% in the earlier run), and with this spacing the gap is 5.2 s and
 *  it is 25%. A slice under ~670 ms keeps the plain build interval, so a small index builds as fast as before. */
export const BUILD_SPACING = 3;

/** Milliseconds until the next sweep slice: the slow cadence once converged, and while building the build interval or
 *  BUILD_SPACING times the slice that just ran, whichever is longer. */
export function nextSweepDelayMs(building: boolean, sliceMs: number, cfg: IvfConfig): number {
  return building ? Math.max(cfg.buildIntervalMs, BUILD_SPACING * sliceMs) : cfg.sweepIntervalMs;
}

/** Build an IvfConfig from a plain env record. Unparseable values fall back to
 *  the default (never NaN) — mirrors tide.ts's loadTideConfig exactly. */
export function loadIvfConfig(env: Record<string, string | undefined>): IvfConfig {
  const num = (v: string | undefined, d: number): number => {
    const n = Number(v);
    return v !== undefined && v !== '' && Number.isFinite(n) ? n : d;
  };
  const D = DEFAULT_IVF_CONFIG;
  return {
    // !== '0' so only an explicit opt-OUT disables it; matches how the QM options read.
    enabled: env.CAPTAIN_MEMO_IVF_ENABLED !== '0',
    minCorpusSize: num(env.CAPTAIN_MEMO_IVF_MIN_CORPUS, D.minCorpusSize),
    targetPerCluster: num(env.CAPTAIN_MEMO_IVF_TARGET_PER_CLUSTER, D.targetPerCluster),
    probeClusters: num(env.CAPTAIN_MEMO_IVF_PROBE_CLUSTERS, D.probeClusters),
    // An explicit probe count is used at every fill.
    denseProbeClusters: num(env.CAPTAIN_MEMO_IVF_PROBE_CLUSTERS, D.denseProbeClusters ?? D.probeClusters),
    sweepBatch: num(env.CAPTAIN_MEMO_IVF_SWEEP_BATCH, D.sweepBatch),
    sweepIntervalMs: num(env.CAPTAIN_MEMO_IVF_SWEEP_MS, D.sweepIntervalMs),
    buildIntervalMs: num(env.CAPTAIN_MEMO_IVF_BUILD_MS, D.buildIntervalMs),
    minLearningRate: num(env.CAPTAIN_MEMO_IVF_MIN_LEARNING_RATE, D.minLearningRate),
    regrowRatio: num(env.CAPTAIN_MEMO_IVF_REGROW_RATIO, D.regrowRatio),
  };
}

/** live / slots at or above which an index counts as dense, for its probe width (see DEFAULT_IVF_CONFIG.probeClusters). Compaction
 *  (VectorStore.compactSlice) took the dev store's copy from 0.509 to 0.790. MEASURED at the switch point on another copy drained to
 *  it (2026-12-05, 250 queries, k 25, single thread, warm, load 2-8), p50 / p95 / max ms: fill 0.700 probe 16 441 / 578 / 693,
 *  probe 24 659 / 816 / 963; fill 0.752 probe 24 599 / 747 / 855; the undrained 0.509 right after, probe 16 596 / 818 / 962 and
 *  probe 24 891 / 1152 / 1465 (63 queries over 1 s). So 24 at 0.70 costs what 16 costs today, with none over 1 s. */
export const DENSE_INDEX_FILL = 0.7;

/** Clusters to probe at this fill (VectorStore.refreshFill; null before the first read): denseProbeClusters once dense. */
export function probeClustersFor(cfg: IvfConfig, fill: number | null): number {
  return fill !== null && fill >= DENSE_INDEX_FILL ? cfg.denseProbeClusters ?? cfg.probeClusters : cfg.probeClusters;
}

/** How many clusters a collection of this size should have. Never less than 1. */
export function targetClusterCount(vectorCount: number, cfg: IvfConfig): number {
  return Math.max(1, Math.round(vectorCount / cfg.targetPerCluster));
}

/** `cluster_id` of a chunk no query has placed yet: every query probes it, the sweep drains it. */
export const UNCLUSTERED_CLUSTER = -1;

/** `cluster_id` of a vector with no direction (see hasDirection). It belongs to no centroid, no query probes it and the
 *  finders skip it; re-embedding the chunk writes a fresh row at UNCLUSTERED_CLUSTER. */
export const PARKED_CLUSTER = -2;

/** Every component is exactly 0. Stops at the first non-zero one, so a healthy vector costs one comparison: the sweep runs
 *  this over every centroid on every slice. Over 477 x 1024 on the dev store: 0.07 ms p50, 1.55 ms max, where hasDirection
 *  (every component, finite check) was 20 ms p50, 65 ms max. */
export function isZeroVector(v: ArrayLike<number>): boolean {
  for (let i = 0; i < v.length; i++) if (v[i] !== 0) return false;
  return true;
}

/** A vector that points somewhere: every component finite, at least one non-zero. An embed failure stored all-zero
 *  vectors until 0.48.0 (0.73.0 on the federation line). A zero vector scores 0 against every centroid, so as a seed it
 *  is a centroid nothing can ever outscore (an outside user's store: 10 of 11 seeds, every vector in the 11th), and as a
 *  batch member it wins the first centroid and drags it toward the origin. */
export function hasDirection(v: ArrayLike<number>): boolean {
  let nonZero = false;
  for (let i = 0; i < v.length; i++) {
    const x = v[i]!;
    if (!Number.isFinite(x)) return false;
    if (x !== 0) nonZero = true;
  }
  return nonZero;
}

/** The groups the dedup finder walks, as observation ids: chunk ids grouped by cluster (VectorStore.clusterMembership) mapped
 *  through `obsByChunk`, because a row's meaning is spread over its chunks and any of them may carry the cluster. A group of
 *  fewer than two observations is dropped.
 *
 *  Two partitions are not clusters. Parked vectors have no direction, so every pair among them is cosine 0. Unclustered ones
 *  are rows no centroid has placed yet; the finder walks EVERY pair of a group (84M pairs took 28.5 s), and that partition is
 *  the whole corpus at the start of a build and again at the end of a rebuild's reset phase, so as one group it is N^2/2
 *  pairs on the engine thread, hourly. Once the collection has centroids (`indexed`) those rows are left out until the
 *  sweep places them. Without centroids (below minCorpusSize, or IVF switched off) the unclustered partition is the only
 *  grouping there is and is kept. */
export function observationGroups(
  membership: ReadonlyMap<number, readonly string[]>,
  obsByChunk: ReadonlyMap<string, number>,
  indexed: boolean,
): number[][] {
  const out: number[][] = [];
  for (const [clusterId, chunkIds] of membership) {
    if (clusterId === PARKED_CLUSTER) continue;
    if (clusterId === UNCLUSTERED_CLUSTER && indexed) continue;
    const ids = new Set<number>();
    for (const cid of chunkIds) {
      const id = obsByChunk.get(cid);
      if (id !== undefined) ids.add(id);
    }
    if (ids.size > 1) out.push([...ids]);
  }
  return out;
}

export interface Centroid {
  clusterId: number;
  vector: number[];
  /** Running count of vectors ever assigned to this centroid — drives the
   *  decaying mini-batch learning rate (standard mini-batch k-means: weight
   *  new-batch-mean by batchSize / totalHitCount, floored so it never fully
   *  freezes even after a lot of history). */
  hitCount: number;
}

/** Nearest centroid to `vector` by cosine similarity (highest similarity wins).
 *  Returns null only when `centroids` is empty. */
/** The centroids as one contiguous block of unit vectors, built once per centroid array (callers never mutate one:
 *  getCentroids caches it, miniBatchUpdate returns a new array). Ranking is then a dot product over half the bytes of
 *  477 separate number[] and no norms: on the dev host, where anything past ~0.5 MB streams from memory at ~22 ns a
 *  float, a nearest-centroid search over 477 x 1024 went from 18.8 ms to ~10 ms, and add(), every search probe and
 *  the sweep's 64-item rebalance each pay it. */
interface PackedCentroids { dim: number; unit: Float32Array }
const PACKED = new WeakMap<readonly Centroid[], PackedCentroids | null>();

function packed(centroids: readonly Centroid[]): PackedCentroids | null {
  let p = PACKED.get(centroids);
  if (p !== undefined) return p;
  const dim = centroids[0]?.vector.length ?? 0;
  p = dim > 0 && centroids.every(c => c.vector.length === dim) ? { dim, unit: new Float32Array(centroids.length * dim) } : null;
  if (p) {
    centroids.forEach((c, k) => {
      let n = 0;
      for (let j = 0; j < dim; j++) n += c.vector[j]! * c.vector[j]!;
      const inv = n > 0 ? 1 / Math.sqrt(n) : 0;   // a zero centroid scores 0, as cosine() does
      for (let j = 0; j < dim; j++) p!.unit[k * dim + j] = c.vector[j]! * inv;
    });
  }
  PACKED.set(centroids, p);
  return p;
}

/** Each centroid's similarity rank score for `vector` (cosine up to a positive factor), or null to use cosine(). */
function packedScores(vector: number[] | Float32Array, centroids: readonly Centroid[]): Float64Array | null {
  const p = packed(centroids);
  if (!p || vector.length !== p.dim) return null;   // a length mismatch keeps cosine()'s answer of 0 for every centroid
  const { dim, unit } = p;
  const out = new Float64Array(centroids.length);
  for (let k = 0, o = 0; k < centroids.length; k++, o += dim) {
    let s0 = 0, s1 = 0, s2 = 0, s3 = 0, j = 0;
    for (; j + 3 < dim; j += 4) {
      s0 += vector[j]! * unit[o + j]!; s1 += vector[j + 1]! * unit[o + j + 1]!;
      s2 += vector[j + 2]! * unit[o + j + 2]!; s3 += vector[j + 3]! * unit[o + j + 3]!;
    }
    for (; j < dim; j++) s0 += vector[j]! * unit[o + j]!;
    out[k] = s0 + s1 + s2 + s3;
  }
  return out;
}

export function nearestCentroid(
  vector: number[] | Float32Array,
  centroids: readonly Centroid[],
): { clusterId: number; similarity: number } | null {
  const scores = packedScores(vector, centroids);
  if (scores) {
    let bi = -1;
    for (let k = 0; k < scores.length; k++) if (bi < 0 || scores[k]! > scores[bi]!) bi = k;
    if (bi < 0) return null;
    // The exact figure for the winner, so the similarity a caller sees is cosine()'s, as before.
    return { clusterId: centroids[bi]!.clusterId, similarity: cosine(vector, centroids[bi]!.vector) };
  }
  let best: { clusterId: number; similarity: number } | null = null;
  for (const c of centroids) {
    const sim = cosine(vector, c.vector);
    if (!best || sim > best.similarity) best = { clusterId: c.clusterId, similarity: sim };
  }
  return best;
}

/** The M nearest centroids to `vector`, sorted nearest-first. */
export function nearestCentroids(
  vector: number[] | Float32Array,
  centroids: readonly Centroid[],
  m: number,
): Centroid[] {
  const scores = packedScores(vector, centroids);
  return centroids
    .map((c, k) => ({ c, sim: scores ? scores[k]! : cosine(vector, c.vector) }))
    .sort((a, b) => b.sim - a.sim)
    .slice(0, m)
    .map(x => x.c);
}

/** One mini-batch k-means update: assigns each item in the batch to its nearest
 *  centroid, groups assignments by cluster, and nudges each touched centroid
 *  toward that group's mean (via the existing `centroid()` helper) using a
 *  decaying learning rate (batchSize / newHitCount, floored at
 *  cfg.minLearningRate) — the standard mini-batch k-means update. Bounded by
 *  the batch's own size; safe to call once per sweep tick. Centroids with no
 *  items assigned in this batch pass through unchanged. */
export function miniBatchUpdate(
  batch: ReadonlyArray<{ id: string; vector: number[] | Float32Array }>,
  centroids: readonly Centroid[],
  cfg: IvfConfig,
  /** Each item's nearestCentroid against these same centroids, already computed (nearestInBatch), so a caller can
   *  spread that work across event-loop turns. Absent: computed here, in one go. */
  precomputed?: ReadonlyArray<{ clusterId: number } | null>,
  /** The batch is rows that were already placed (the rebalance), not new mass: each pulls its centroid at the learning-rate
   *  floor. The decaying rate would hand a centroid whose hit_count is 1 (add() never raises it; 54 of the dev store's 477)
   *  a pull of hits/(1+hits), 0.5 for the first row it meets, and walk it toward that one row. */
  revisit = false,
): { centroids: Centroid[]; assignments: Array<{ id: string; clusterId: number }> } {
  const assignments: Array<{ id: string; clusterId: number }> = [];
  const byCluster = new Map<number, Array<number[] | Float32Array>>();
  for (const [i, item] of batch.entries()) {
    if (!hasDirection(item.vector)) {
      assignments.push({ id: item.id, clusterId: PARKED_CLUSTER });   // not the first centroid, and no pull on it
      continue;
    }
    const nearest = precomputed ? precomputed[i] : nearestCentroid(item.vector, centroids);
    if (!nearest) continue;
    assignments.push({ id: item.id, clusterId: nearest.clusterId });
    const list = byCluster.get(nearest.clusterId) ?? [];
    list.push(item.vector);
    byCluster.set(nearest.clusterId, list);
  }
  const next = centroids.map(c => {
    const hits = byCluster.get(c.clusterId);
    if (!hits || hits.length === 0) return c;
    const batchMean = centroid(hits)!; // hits.length > 0, so never null
    const hitCount = c.hitCount + hits.length;
    const lr = revisit ? cfg.minLearningRate : Math.max(cfg.minLearningRate, hits.length / hitCount);
    const vector = c.vector.map((x, i) => x + lr * (batchMean[i]! - x));
    return { clusterId: c.clusterId, vector, hitCount };
  });
  return { centroids: next, assignments };
}

/** Rows ranked per pass over the packed centroids by nearestInBatch. Each centroid is read once for the group instead of
 *  once per row, and the yield comes between groups. MEASURED (2026-11-23, 1024 dims, 64 rows, box at load 17-22): per row
 *  1,385 ms at 931 centroids (longest stretch without a yield 49 ms), groups of 8 302 ms (39 ms); at 477 686 -> 170 ms
 *  (17 -> 23 ms); at 1,383 1,988 -> 442 ms (42 -> 57 ms). 16 gains ~25% more and doubles the stretch; 64 is one 200 ms block. */
export const RANK_GROUP = 8;

/** nearestCentroid for each vector of `group`, one pass over the packed centroids for all of them (same scores, same ties). */
function nearestGroup(
  group: ReadonlyArray<{ vector: number[] | Float32Array }>,
  centroids: readonly Centroid[],
): Array<{ clusterId: number; similarity: number } | null> {
  const p = packed(centroids);
  if (!p || group.some(g => g.vector.length !== p.dim)) return group.map(g => nearestCentroid(g.vector, centroids));
  const { dim, unit } = p;
  const best = group.map(() => -1), score = group.map(() => -Infinity);
  for (let k = 0, o = 0; k < centroids.length; k++, o += dim) {
    for (let r = 0; r < group.length; r++) {
      const v = group[r]!.vector;
      let s0 = 0, s1 = 0, s2 = 0, s3 = 0, j = 0;
      for (; j + 3 < dim; j += 4) {
        s0 += v[j]! * unit[o + j]!; s1 += v[j + 1]! * unit[o + j + 1]!;
        s2 += v[j + 2]! * unit[o + j + 2]!; s3 += v[j + 3]! * unit[o + j + 3]!;
      }
      for (; j < dim; j++) s0 += v[j]! * unit[o + j]!;
      const s = s0 + s1 + s2 + s3;
      if (best[r]! < 0 || s > score[r]!) { score[r] = s; best[r] = k; }
    }
  }
  return group.map((g, r) => best[r]! < 0 ? null
    : { clusterId: centroids[best[r]!]!.clusterId, similarity: cosine(g.vector, centroids[best[r]!]!.vector) });
}

/** nearestCentroid for each item, RANK_GROUP at a time with a yield between groups: one row at a time, 64 of them at
 *  ~12 ms each held the writer ~0.8 s every sweep minute on the reference store (477 x 1024). Feed the result to
 *  miniBatchUpdate with the SAME centroids. */
export async function nearestInBatch(
  batch: ReadonlyArray<{ vector: number[] | Float32Array }>,
  centroids: readonly Centroid[],
  yieldToLoop: () => Promise<void>,
): Promise<Array<{ clusterId: number } | null>> {
  const out: Array<{ clusterId: number } | null> = [];
  for (let i = 0; i < batch.length; i += RANK_GROUP) {
    out.push(...nearestGroup(batch.slice(i, i + RANK_GROUP), centroids));
    await yieldToLoop();
  }
  return out;
}

/** Seed initial centroids via the Forgy method: sample k vectors from the
 *  corpus (via the injected `sample`) and use them as-is, vectors with no direction excluded. `clusterIds` supplies
 *  the (already globally-allocated) ids to tag each seed with — this function
 *  never invents cluster ids itself, since allocation must be DB-backed and
 *  collision-free across collections (VectorStore's job, not this pure module's). */
export function seedCentroids(
  vectors: ReadonlyArray<{ id: string; vector: number[] | Float32Array }>,
  clusterIds: readonly number[],
  sample: (n: number, k: number) => number[],
): Centroid[] {
  const usable = vectors.filter(v => hasDirection(v.vector));
  const indices = sample(usable.length, Math.min(clusterIds.length, usable.length));
  return indices.map((idx, i) => ({
    clusterId: clusterIds[i]!,
    vector: Array.from(usable[idx]!.vector),
    hitCount: 1,
  }));
}

/** Real (non-deterministic) sampler: k distinct indices in [0, n), via a
 *  partial Fisher-Yates shuffle. If k >= n, returns all indices in [0, n). */
export function defaultSample(n: number, k: number): number[] {
  const pool = Array.from({ length: n }, (_, i) => i);
  const take = Math.min(k, n);
  for (let i = 0; i < take; i++) {
    const j = i + Math.floor(Math.random() * (n - i));
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return pool.slice(0, take);
}
