// tests/unit/ivf.test.ts
import { test, expect } from 'bun:test';
import {
  DEFAULT_IVF_CONFIG, loadIvfConfig, targetClusterCount, probeClustersFor, DENSE_INDEX_FILL,
  nearestCentroid, nearestCentroids, miniBatchUpdate, nearestInBatch, seedCentroids, defaultSample, RANK_GROUP,
  type Centroid,
} from '../../src/worker/ivf.ts';

test('loadIvfConfig — defaults when env is empty', () => {
  const cfg = loadIvfConfig({});
  expect(cfg).toEqual(DEFAULT_IVF_CONFIG);
});

test('probeClustersFor — 24 once the index is dense, 16 below it or before the fill is known; an explicit count wins', () => {
  expect(probeClustersFor(DEFAULT_IVF_CONFIG, null)).toBe(16);                     // not read yet: never slower than before
  expect(probeClustersFor(DEFAULT_IVF_CONFIG, 0.509)).toBe(16);                    // the dev store as found
  expect(probeClustersFor(DEFAULT_IVF_CONFIG, DENSE_INDEX_FILL)).toBe(24);
  expect(probeClustersFor(DEFAULT_IVF_CONFIG, 0.79)).toBe(24);                     // compacted
  const pinned = loadIvfConfig({ CAPTAIN_MEMO_IVF_PROBE_CLUSTERS: '7' });
  expect([probeClustersFor(pinned, null), probeClustersFor(pinned, 0.9)]).toEqual([7, 7]);
  const { denseProbeClusters: _, ...flat } = DEFAULT_IVF_CONFIG;
  expect(probeClustersFor(flat, 0.9)).toBe(16);                                     // no dense width: the plain one
});

test('loadIvfConfig — on unless explicitly switched off with 0', () => {
  expect(loadIvfConfig({}).enabled).toBe(true);                                   // default
  expect(loadIvfConfig({ CAPTAIN_MEMO_IVF_ENABLED: '0' }).enabled).toBe(false);   // only opt-out
  expect(loadIvfConfig({ CAPTAIN_MEMO_IVF_ENABLED: '1' }).enabled).toBe(true);
  // A typo must not silently disable the index — that would be a 25x slowdown nobody asked for,
  // and it is the failure mode `=== '1'` had: every value except the exact string '1' meant off.
  expect(loadIvfConfig({ CAPTAIN_MEMO_IVF_ENABLED: 'true' }).enabled).toBe(true);
  expect(loadIvfConfig({ CAPTAIN_MEMO_IVF_ENABLED: '' }).enabled).toBe(true);
});

test('loadIvfConfig — numeric overrides parse, unparseable values fall back to default', () => {
  // 7, not the default — an override test that happens to assert the default value passes even
  // when the override is ignored entirely, and proves nothing.
  const cfg = loadIvfConfig({ CAPTAIN_MEMO_IVF_PROBE_CLUSTERS: '7', CAPTAIN_MEMO_IVF_SWEEP_BATCH: 'not-a-number' });
  expect(cfg.probeClusters).toBe(7);
  expect(cfg.probeClusters).not.toBe(DEFAULT_IVF_CONFIG.probeClusters);
  expect(cfg.sweepBatch).toBe(DEFAULT_IVF_CONFIG.sweepBatch);
});

test('targetClusterCount — corpus size divided by targetPerCluster, floored at 1', () => {
  const cfg = { ...DEFAULT_IVF_CONFIG, targetPerCluster: 300 };
  expect(targetClusterCount(90_000, cfg)).toBe(300);
  expect(targetClusterCount(0, cfg)).toBe(1);
  expect(targetClusterCount(50, cfg)).toBe(1);
});

const C = (clusterId: number, vector: number[], hitCount = 1): Centroid => ({ clusterId, vector, hitCount });

test('nearestCentroid — picks the highest-cosine-similarity centroid', () => {
  const centroids = [C(0, [1, 0, 0, 0]), C(1, [0, 1, 0, 0]), C(2, [0, 0, 1, 0])];
  const result = nearestCentroid([0.9, 0.1, 0, 0], centroids);
  expect(result?.clusterId).toBe(0);
});

test('nearestCentroid — returns null for an empty centroid list', () => {
  expect(nearestCentroid([1, 0, 0, 0], [])).toBeNull();
});

test('nearestCentroids — returns the M nearest, sorted nearest-first', () => {
  const centroids = [C(0, [1, 0, 0, 0]), C(1, [0, 1, 0, 0]), C(2, [0.9, 0.1, 0, 0]), C(3, [0, 0, 0, 1])];
  const top2 = nearestCentroids([1, 0, 0, 0], centroids, 2);
  expect(top2.map(c => c.clusterId)).toEqual([0, 2]);
});

test('miniBatchUpdate — assigns each item to its nearest centroid and nudges that centroid toward the batch mean', () => {
  const centroids = [C(0, [1, 0, 0, 0], 10), C(1, [0, 1, 0, 0], 10)];
  const batch = [
    { id: 'a', vector: [0.8, 0, 0, 0] },
    { id: 'b', vector: [0.6, 0, 0, 0] },
  ];
  const cfg = { ...DEFAULT_IVF_CONFIG, minLearningRate: 0.01 };
  const { centroids: next, assignments } = miniBatchUpdate(batch, centroids, cfg);
  expect(assignments).toEqual([{ id: 'a', clusterId: 0 }, { id: 'b', clusterId: 0 }]);
  // cluster 0's centroid moved toward the batch mean [0.7, 0, 0, 0] — first component grew, still < 1
  const c0 = next.find(c => c.clusterId === 0)!;
  expect(c0.vector[0]).toBeGreaterThan(1 * (1 - 2 / (10 + 2))); // moved, not frozen
  expect(c0.hitCount).toBe(12);
  // cluster 1 untouched — no batch items assigned to it
  const c1 = next.find(c => c.clusterId === 1)!;
  expect(c1.vector).toEqual([0, 1, 0, 0]);
  expect(c1.hitCount).toBe(10);
});

test('miniBatchUpdate — an empty batch changes nothing', () => {
  const centroids = [C(0, [1, 0, 0, 0], 5)];
  const { centroids: next, assignments } = miniBatchUpdate([], centroids, DEFAULT_IVF_CONFIG);
  expect(assignments).toEqual([]);
  expect(next).toEqual(centroids);
});

test('seedCentroids — samples `sample`-chosen vectors as initial centroids, tagged with the given cluster ids', () => {
  const vectors = [
    { id: 'v0', vector: [1, 0, 0, 0] },
    { id: 'v1', vector: [0, 1, 0, 0] },
    { id: 'v2', vector: [0, 0, 1, 0] },
  ];
  const deterministicSample = (_n: number, k: number): number[] => Array.from({ length: k }, (_, i) => i);
  const centroids = seedCentroids(vectors, [100, 101], deterministicSample);
  expect(centroids).toEqual([
    { clusterId: 100, vector: [1, 0, 0, 0], hitCount: 1 },
    { clusterId: 101, vector: [0, 1, 0, 0], hitCount: 1 },
  ]);
});

test('defaultSample — returns k distinct indices in [0, n)', () => {
  const indices = defaultSample(50, 10);
  expect(indices.length).toBe(10);
  expect(new Set(indices).size).toBe(10);
  for (const i of indices) expect(i).toBeGreaterThanOrEqual(0);
  for (const i of indices) expect(i).toBeLessThan(50);
});

test('defaultSample — k >= n returns all indices, no duplicates, no throw', () => {
  const indices = defaultSample(3, 10);
  expect(new Set(indices)).toEqual(new Set([0, 1, 2]));
});

test('miniBatchUpdate — nearest computed ahead (nearestInBatch, with yields) gives the identical update', async () => {
  const cs: Centroid[] = Array.from({ length: 9 }, (_, k) => ({
    clusterId: 100 + k, hitCount: 1 + k, vector: Array.from({ length: 16 }, (_, j) => Math.sin(k * 1.7 + j)),
  }));
  const batch = Array.from({ length: 30 }, (_, i) => ({ id: `v${i}`, vector: Array.from({ length: 16 }, (_, j) => Math.cos(i * 0.9 + j)) }));
  let yields = 0;
  const pre = await nearestInBatch(batch, cs, async () => { yields++; });
  expect(yields).toBe(Math.ceil(batch.length / RANK_GROUP));   // one yield per group of rows
  expect(miniBatchUpdate(batch, cs, DEFAULT_IVF_CONFIG, pre)).toEqual(miniBatchUpdate(batch, cs, DEFAULT_IVF_CONFIG));
});

// Vectors with no direction: an embed failure stored all-zero vectors until 0.48.0 (0.73.0 on the federation line).
import { hasDirection, isZeroVector, PARKED_CLUSTER } from '../../src/worker/ivf.ts';

test('hasDirection — all zeros, NaN and Infinity have none; anything with a finite non-zero component has', () => {
  expect(hasDirection([0, 0, 0])).toBe(false);
  expect(hasDirection(new Float32Array(4))).toBe(false);
  expect(hasDirection([])).toBe(false);
  expect(hasDirection([0, NaN, 1])).toBe(false);
  expect(hasDirection([1, Infinity])).toBe(false);
  expect(hasDirection([0, 0, 1e-9])).toBe(true);
  expect(hasDirection(Float32Array.from([0, -1]))).toBe(true);
});

test('seedCentroids — never seeds from a vector with no direction', () => {
  const vs = [
    { id: 'z1', vector: [0, 0, 0] }, { id: 'a', vector: [1, 0, 0] }, { id: 'z2', vector: [0, 0, 0] }, { id: 'b', vector: [0, 1, 0] },
  ];
  const seeds = seedCentroids(vs, [10, 11, 12, 13], (n, k) => Array.from({ length: Math.min(n, k) }, (_, i) => i));
  expect(seeds.map(s => s.vector)).toEqual([[1, 0, 0], [0, 1, 0]]);   // 2 usable of 4 asked for: fewer seeds, none of them zero
  expect(seeds.map(s => s.clusterId)).toEqual([10, 11]);
});

test('miniBatchUpdate — a vector with no direction is parked: not the first centroid, and no pull on any', () => {
  const cents = [{ clusterId: 0, vector: [1, 0, 0], hitCount: 10 }, { clusterId: 1, vector: [0, 1, 0], hitCount: 10 }];
  const { centroids, assignments } = miniBatchUpdate(
    [{ id: 'z', vector: [0, 0, 0] }, { id: 'a', vector: [0, 1, 0] }], cents, { ...DEFAULT_IVF_CONFIG },
  );
  expect(assignments).toEqual([{ id: 'z', clusterId: PARKED_CLUSTER }, { id: 'a', clusterId: 1 }]);
  expect(centroids[0]).toEqual(cents[0]);   // the zero vector would have won centroid 0 (first of a tie at 0) and dragged it
});

test('isZeroVector — true only when every component is exactly 0', () => {
  expect(isZeroVector(new Float32Array(1024))).toBe(true);
  expect(isZeroVector([0, 0, 1e-9])).toBe(false);
  expect(isZeroVector([NaN])).toBe(false);   // not "zero": the sweep only repairs what is provably dead
});

test('nearestInBatch — ranking RANK_GROUP rows per pass gives nearestCentroid exactly, one yield per group', async () => {
  // A seeded LCG so the vectors (and any tie) are the same on every run.
  let seed = 7;
  const rnd = (): number => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) - 0.5;
  const vec = (d: number): number[] => Array.from({ length: d }, rnd);
  const centroids: Centroid[] = Array.from({ length: 50 }, (_, i) => ({ clusterId: 100 + i, vector: vec(16), hitCount: 1 }));
  centroids.push({ clusterId: 999, vector: [...centroids[3]!.vector], hitCount: 1 });   // an exact tie: the first one wins
  const batch = Array.from({ length: 37 }, (_, i) => ({ vector: i % 2 ? Float32Array.from(vec(16)) : vec(16) }));
  batch.push({ vector: [...centroids[3]!.vector] });
  let yields = 0;
  const got = await nearestInBatch(batch, centroids, async () => { yields++; });
  expect(got).toEqual(batch.map(b => nearestCentroid(b.vector, centroids)));
  expect(got[37]!.clusterId).toBe(103);
  expect(yields).toBe(Math.ceil(batch.length / RANK_GROUP));
});
