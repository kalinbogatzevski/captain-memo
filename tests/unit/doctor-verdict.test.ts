import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { embedderSpendCheck, embedderBudgetCheck, nonMarkdownMemoryCheck, schemaDrift, migrationVerdict, workerVerdict, embedderVerdict, embedCoverageCheck, ivfHealthCheck, sidecarHealthVerdict, injectLatencyVerdict, INJECT_MIN_SAMPLES, captureSourceVerdict, captureSourcesDetail, summarizerVerdict } from '../../src/cli/commands/doctor.ts';

// ---------------------------------------------------------------------------
// schemaDrift — does the live DB actually HAVE what the migrations promise?
//
// doctor judged migration health by counting rows in schema_versions. That
// count is a claim, not evidence: a migration that aborted partway was still
// recorded as applied, so doctor reported "20/20 applied ✓" while the column it
// was supposed to add did not exist and every query touching it threw.
// ---------------------------------------------------------------------------

function canonical(): Database {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE observations (id INTEGER PRIMARY KEY, title TEXT, from_auto INTEGER)');
  db.exec('CREATE TABLE pending_embed (id INTEGER PRIMARY KEY, last_error TEXT)');
  return db;
}

test('schemaDrift is empty when the live DB matches the canonical schema', () => {
  expect(schemaDrift(canonical(), canonical())).toEqual([]);
});

test('schemaDrift names a column the live DB is missing', () => {
  const live = new Database(':memory:');
  live.exec('CREATE TABLE observations (id INTEGER PRIMARY KEY, title TEXT, from_auto INTEGER)');
  live.exec('CREATE TABLE pending_embed (id INTEGER PRIMARY KEY)');   // last_error never got added
  expect(schemaDrift(live, canonical())).toEqual(['pending_embed.last_error']);
});

test('schemaDrift names a table the live DB is missing entirely', () => {
  const live = new Database(':memory:');
  live.exec('CREATE TABLE observations (id INTEGER PRIMARY KEY, title TEXT, from_auto INTEGER)');
  expect(schemaDrift(live, canonical())).toEqual(['pending_embed (table missing)']);
});

test('schemaDrift ignores extra tables and columns the live DB has on top', () => {
  const live = canonical();
  live.exec('CREATE TABLE something_local (id INTEGER PRIMARY KEY)');
  live.exec('ALTER TABLE observations ADD COLUMN experimental TEXT');
  expect(schemaDrift(live, canonical())).toEqual([]);
});

// ---------------------------------------------------------------------------
// migrationVerdict — the migration report has to reach the PASS/WARN/FAIL list.
// It was printed as loose text OUTSIDE `checks`, so a captain with pending
// migrations (or drift) still ended on "All systems go" and exit 0.
// ---------------------------------------------------------------------------

test('migrationVerdict PASSes when every migration is applied and nothing has drifted', () => {
  const c = migrationVerdict([{ label: 'observations.db', applied: 20, total: 20, drift: [] }]);
  expect(c.status).toBe('PASS');
});

test('migrationVerdict FAILs on schema drift and names the missing column', () => {
  const c = migrationVerdict([{ label: 'queue.db', applied: 3, total: 3, drift: ['pending_embed.last_error'] }]);
  expect(c.status).toBe('FAIL');
  expect(c.detail).toContain('pending_embed.last_error');
  expect(c.remedy).toBeTruthy();
});

test('migrationVerdict WARNs when migrations are merely pending', () => {
  const c = migrationVerdict([{ label: 'observations.db', applied: 18, total: 20, drift: [] }]);
  expect(c.status).toBe('WARN');
  expect(c.detail).toContain('2');
  expect(c.remedy).toBeTruthy();
});

// ---------------------------------------------------------------------------
// workerVerdict — /health green + /stats 500 is a BROKEN worker, not a nag.
// Shipping a column without a migration put every existing captain here: the
// cockpit said "captain unreachable", doctor said one remedy-less WARN and
// exited 0, and two operators had to notice before anyone looked.
// ---------------------------------------------------------------------------

test('workerVerdict FAILs with a remedy when /health is green but /stats errors', () => {
  const c = workerVerdict({ healthy: true, statsOk: false, statsError: 'no such column: last_error' });
  expect(c.status).toBe('FAIL');
  expect(c.detail).toContain('no such column: last_error');
  expect(c.remedy).toBeTruthy();
});

test('workerVerdict PASSes when both probes answer', () => {
  const c = workerVerdict({ healthy: true, statsOk: true, chunks: 42, observations: 7, project: 'p' });
  expect(c.status).toBe('PASS');
});

// ---------------------------------------------------------------------------
// embedderVerdict — a hosted endpoint was PASSed on sight, never probed. The
// default install IS a hosted endpoint, so the one backend everybody runs was
// the one doctor never checked; a 429-throttled queue reported "all good".
// ---------------------------------------------------------------------------

test('embedderVerdict WARNs and names the cause when the hosted queue is rate-limited', () => {
  const c = embedderVerdict('https://api.voyageai.com/v1/embeddings',
    { embed_pending: 19, embed_error: '429 Too Many Requests', embed_error_class: 'rate_limited' });
  expect(c.status).toBe('WARN');
  expect(c.detail).toContain('19');
  expect(c.remedy).toBeTruthy();
});

test('embedderVerdict FAILs on an auth error — retrying never fixes a bad key', () => {
  const c = embedderVerdict('https://api.voyageai.com/v1/embeddings',
    { embed_pending: 4, embed_error: '401 unauthorized', embed_error_class: 'auth' });
  expect(c.status).toBe('FAIL');
  expect(c.remedy).toBeTruthy();
});

test('embedderVerdict PASSes a hosted endpoint whose queue is draining clean', () => {
  const c = embedderVerdict('https://api.voyageai.com/v1/embeddings', { embed_pending: 0 });
  expect(c.status).toBe('PASS');
});

test('embedderVerdict reports parked chunks, and says nothing needs doing', () => {
  const c = embedderVerdict('https://api.voyageai.com/v1/embeddings',
    { embed_pending: 2, embed_parked: 2, embed_error: 'Embedder HTTP 400: input rejected', embed_error_class: 'other' });
  expect(c.status).toBe('WARN');
  expect(c.detail).toContain('2 chunk(s) parked');
  expect(c.remedy).toContain('once a day');
});

test('embedderVerdict: a bad key outranks parked chunks', () => {
  const c = embedderVerdict('https://api.voyageai.com/v1/embeddings',
    { embed_pending: 5, embed_parked: 1, embed_error: '401 unauthorized', embed_error_class: 'auth' });
  expect(c.status).toBe('FAIL');
});

test('embedderVerdict cannot confirm a hosted endpoint when the worker did not answer', () => {
  const c = embedderVerdict('https://api.voyageai.com/v1/embeddings', null);
  expect(c.status).toBe('WARN');
  expect(c.detail).toContain('unverified');
});

// ---------------------------------------------------------------------------
// captureSourceVerdict — an active capture source (its session directory exists
// on this host, so the tool is installed and being used) that has ingested
// ZERO sessions means the corpus is quietly not growing. Today nothing reports
// this combination; it is the exact shape of a skipped-rollout bug and a
// mispointed transcripts dir alike.
//
// FINDING 2 (final whole-branch review): a brand-new `connect codex` + `doctor` on
// ANY fresh install lands in exactly this state, because the driver seeds a
// per-source cutoff on its first tick and deliberately skips every pre-existing
// session older than it (driver.ts). That is capture working AS DESIGNED, not a
// failure — so this used to FAIL doctor (and non-zero-exit it) on the branch's own
// onboarding path. CHANGED from FAIL to WARN, and the remedy now leads with
// `captain-memo capture backfill` — the actual fix for pre-existing sessions —
// instead of pointing straight at worker.log as if something were broken.
// ---------------------------------------------------------------------------

test('captureSourcesDetail: each source shows the directory the worker watches; an older worker (no dirs) gets the plain list', () => {
  expect(captureSourcesDetail(['codex', 'gemini'], { codex: '/srv/codex-alt/sessions', gemini: '/h/.gemini/tmp' }))
    .toBe('codex (/srv/codex-alt/sessions), gemini (/h/.gemini/tmp)');
  expect(captureSourcesDetail(['codex', 'gemini'], { codex: '/srv/codex-alt/sessions' })).toBe('codex (/srv/codex-alt/sessions), gemini');
  expect(captureSourcesDetail(['codex', 'gemini'])).toBe('codex, gemini');
});

test('captureSourceVerdict: active source with zero ingested sessions WARNs (benign on a fresh install)', () => {
  const checks = captureSourceVerdict(['codex'], { codex: 0 }, { codex: 3 });

  expect(checks).toHaveLength(1);
  expect(checks[0]!.status).toBe('WARN');
  expect(checks[0]!.detail).toContain('codex');
  expect(checks[0]!.remedy).toBeDefined();
});

test('captureSourceVerdict: the zero-ingested remedy leads with `capture backfill`, not worker.log', () => {
  const checks = captureSourceVerdict(['codex'], { codex: 0 }, { codex: 3 });
  const remedy = checks[0]!.remedy!;

  expect(remedy.indexOf('captain-memo capture backfill')).toBeGreaterThanOrEqual(0);
  // "backfill" must come before "worker.log" — it's the first thing to try, not a footnote.
  expect(remedy.indexOf('captain-memo capture backfill')).toBeLessThan(remedy.indexOf('worker.log'));
});

test('captureSourceVerdict: the zero-ingested detail does not assert breakage', () => {
  const checks = captureSourceVerdict(['codex'], { codex: 0 }, { codex: 3 });
  // Must not claim capture IS broken — only that nothing has landed yet.
  expect(checks[0]!.detail).not.toMatch(/NOTHING has been ingested — capture is finding no transcripts/);
});

test('captureSourceVerdict: active source that has ingested sessions PASSes', () => {
  const checks = captureSourceVerdict(['codex'], { codex: 42 }, { codex: 0 });

  expect(checks).toHaveLength(1);
  expect(checks[0]!.status).toBe('PASS');
  expect(checks[0]!.detail).toContain('42');
});

test('captureSourceVerdict: no active sources yields no findings', () => {
  expect(captureSourceVerdict([], {}, {})).toHaveLength(0);
});

test('captureSourceVerdict: a source missing from the ingested map counts as zero and WARNs', () => {
  const checks = captureSourceVerdict(['agy'], {}, { agy: 2 });

  expect(checks).toHaveLength(1);
  expect(checks[0]!.status).toBe('WARN');
});

// ---------------------------------------------------------------------------
// `events_ingested` was added by ALTER TABLE ... NOT NULL DEFAULT 0 (b6903b9), so
// every row written before it reads back as "produced nothing" — and that is exactly
// what ingestedSessions() counts. Live on this captain: agy and gemini sat at 0 while
// the corpus held 246 and 15 of their observations, and the printed remedy could never
// clear it (capture backfill skips unchanged markers, so those rows never recount).
// observations.by_origin is the direct, migration-proof answer.
// ---------------------------------------------------------------------------

test('captureSourceVerdict: zero ingested but observations in the corpus PASSes (pre-migration rows)', () => {
  const checks = captureSourceVerdict(['agy'], { agy: 0 }, { agy: 1 }, { agy: 246 });

  expect(checks).toHaveLength(1);
  expect(checks[0]!.status).toBe('PASS');
  expect(checks[0]!.detail).toContain('246');
});

test('captureSourceVerdict: zero ingested AND zero observations still WARNs', () => {
  const checks = captureSourceVerdict(['agy'], { agy: 0 }, { agy: 1 }, { agy: 0 });

  expect(checks).toHaveLength(1);
  expect(checks[0]!.status).toBe('WARN');
});

test('captureSourceVerdict: an older worker with no by_origin field behaves as before', () => {
  const checks = captureSourceVerdict(['agy'], { agy: 0 }, { agy: 1 }, undefined);

  expect(checks).toHaveLength(1);
  expect(checks[0]!.status).toBe('WARN');
});

// Fix round 1: an older worker whose /stats predates this feature has NO `ingested` field at
// all — that is "unknown", not "zero". Treating it as zero FAILed every active source on sight,
// which is exactly what the live check hit against a not-yet-restarted worker. Field present but
// EMPTY (the test above) is real information (the worker enumerated it) and must still FAIL;
// field ABSENT is not, and must produce no findings at all.
test('captureSourceVerdict: ingested field entirely absent (older worker) yields no findings', () => {
  expect(captureSourceVerdict(['codex', 'agy'], undefined, { codex: 5 })).toHaveLength(0);
});

// The predicate fix: "the session directory exists" is NOT "the tool is in use".
// One abandoned rollout from months ago made a source permanently "active", so doctor
// nagged forever about a tool the machine does not run. The honest signal is whether
// there are sessions NEWER than the source's capture cutoff that produced nothing.
test('captureSourceVerdict: stale sessions older than the cutoff yield NO finding', () => {
  const checks = captureSourceVerdict(['codex'], { codex: 0 }, { codex: 0 });

  expect(checks).toHaveLength(0);
});

test('captureSourceVerdict: recent sessions with nothing ingested still WARNs', () => {
  const checks = captureSourceVerdict(['codex'], { codex: 0 }, { codex: 3 });

  expect(checks).toHaveLength(1);
  expect(checks[0]!.status).toBe('WARN');
  expect(checks[0]!.remedy).toContain('capture backfill');
});

test('captureSourceVerdict: an absent recent map yields no findings (never assert from no data)', () => {
  expect(captureSourceVerdict(['codex'], { codex: 0 }, undefined)).toHaveLength(0);
});

// ---------------------------------------------------------------------------
// injectLatencyVerdict — spec §4.2. The hook FAILS OPEN, so a missed deadline is
// invisible; 865 such failures accumulated over ten weeks before anyone noticed.

test('injectLatencyVerdict — says NOTHING on an older worker or too few samples', () => {
  // "Absent" and "broken" are different. Asserting a problem from no data is the exact failure
  // the federation key check already made once (PASS while zero peers were attested).
  expect(injectLatencyVerdict(undefined, 2000)).toBeNull();
  expect(injectLatencyVerdict(null, 2000)).toBeNull();
  expect(injectLatencyVerdict({ n: INJECT_MIN_SAMPLES - 1, p50_ms: 9999, over_deadline_n: 99 }, 2000)).toBeNull();
});

test('injectLatencyVerdict — PASS with real headroom', () => {
  const v = injectLatencyVerdict({ n: 100, p50_ms: 700, p95_ms: 1200, over_deadline_n: 2 }, 2000);
  expect(v?.status).toBe('PASS');
  expect(v?.detail).toContain('700ms');
});

test('injectLatencyVerdict — WARN when the median is within 20% of the deadline', () => {
  const v = injectLatencyVerdict({ n: 100, p50_ms: 1600, p95_ms: 1900, over_deadline_n: 5 }, 2000);
  expect(v?.status).toBe('WARN');
  expect(v?.detail).toMatch(/within 20%/);
});

// #737: a search slower than the hook's timeout (a first build, a repair, an IVF rebuild) times the injection out with no sign.
// The median AT the deadline already counts (over_deadline is elapsed >= deadline); one ms under it is still the headroom wording.
test('injectLatencyVerdict — a median at or above the deadline says the injection is timing out, not "within 20%"', () => {
  for (const p50 of [1500, 1800, 6000]) {
    const v = injectLatencyVerdict({ n: 100, p50_ms: p50, p95_ms: 9000, over_deadline_n: 70, deadline_ms: 1500 }, 1500);
    expect(v?.status).toBe('WARN');
    expect(v?.detail).toMatch(/median is above the hook's timeout: memory injection is timing out/);
    expect(v?.detail).not.toMatch(/within 20%/);
    expect(v?.remedy).toMatch(/index build, a repair or an IVF rebuild/);
    expect(v?.remedy).toMatch(/do NOT raise the timeout/);
  }
  const under = injectLatencyVerdict({ n: 100, p50_ms: 1499, p95_ms: 1700, over_deadline_n: 10, deadline_ms: 1500 }, 1500);
  expect(under?.detail).toMatch(/within 20%/);
  expect(under?.detail).not.toMatch(/timing out/);
});

test('injectLatencyVerdict — WARN on a bimodal shape the median hides', () => {
  // p50 1200 of 2000 looks survivable; 30% of calls are still missing. This clause is why the
  // median alone is not enough.
  const v = injectLatencyVerdict({ n: 100, p50_ms: 1200, p95_ms: 8000, over_deadline_n: 30 }, 2000);
  expect(v?.status).toBe('WARN');
  expect(v?.detail).toMatch(/30% of injects miss/);
});

test('injectLatencyVerdict — the remedy never says "raise the timeout"', () => {
  // Raising it converts a visible failure into a slower prompt, which is how this went unnoticed.
  const v = injectLatencyVerdict({ n: 100, p50_ms: 1900, p95_ms: 2100, over_deadline_n: 40 }, 2000);
  expect(v?.remedy).toMatch(/do NOT raise the timeout/);
  expect(v?.remedy).toMatch(/profile the local search/);
});

// ---------------------------------------------------------------------------
// over_deadline_n is counted against the HOOK's deadline_ms, and the hook resolves
// CAPTAIN_MEMO_HOOK_TIMEOUT_MS from its own process env (Claude Code's) — a key the
// worker never reads. Doctor's worker.env lookup was therefore a different number:
// 2000 there against the 10000 the hook was actually sending, so the line read
// "0/26 over the 2000ms deadline" for a count taken against 10s, and the
// 80%-headroom clause was scored against a deadline that was not in force.
// ---------------------------------------------------------------------------

test('injectLatencyVerdict: prefers the deadline the worker observed over the caller fallback', () => {
  // p50 1454 is 73% of the real 10000 (fine) but 727% of the stale 2000 (would WARN).
  const check = injectLatencyVerdict(
    { n: 28, p50_ms: 1454, p95_ms: 2229, over_deadline_n: 0, deadline_ms: 10_000 },
    2000,
  );
  expect(check!.status).toBe('PASS');
  expect(check!.detail).toContain('10000ms deadline');
  expect(check!.detail).not.toContain('2000ms deadline');
});

test('injectLatencyVerdict: falls back to the passed deadline when the worker reports none', () => {
  const check = injectLatencyVerdict(
    { n: 28, p50_ms: 1900, p95_ms: 1950, over_deadline_n: 0, deadline_ms: null },
    2000,
  );
  expect(check!.status).toBe('WARN');          // 1900 >= 0.8 * 2000
  expect(check!.detail).toContain('2000ms deadline');
});

test('injectLatencyVerdict: the observed deadline still WARNs when the median really is tight', () => {
  const check = injectLatencyVerdict(
    { n: 28, p50_ms: 8500, p95_ms: 9900, over_deadline_n: 0, deadline_ms: 10_000 },
    2000,
  );
  expect(check!.status).toBe('WARN');          // 8500 >= 0.8 * 10000
});


// ---------------------------------------------------------------------------
// summarizerVerdict — the line that must not lie about which provider is serving.
//
// Runtime failover added two states doctor had never had to render, and the pre-existing
// wording got both wrong: a chain exhausted at hour 30 was reported as "the worker built no
// summarizer" (a boot-time diagnosis for a runtime death), and a worker healthy on its FALLBACK
// rendered as a plain green PASS — exactly the state an operator needs told.
// ---------------------------------------------------------------------------

const AT = 1_786_000_000;

test('clean boot pick → PASS, no noise', () => {
  const c = summarizerVerdict({ provider: 'claude-oauth', enabled: true, cooling_down: false });
  expect(c.status).toBe('PASS');
  expect(c.detail).toContain('claude-oauth running');
  expect(c.remedy).toBeUndefined();
});

test('healthy but FAILED OVER → WARN naming the provider, the reason and the time', () => {
  const c = summarizerVerdict({
    provider: 'agy', enabled: true, cooling_down: false,
    demoted: [{ provider: 'claude-oauth', reason: 'HTTP 401: unauthorized', at_epoch: AT }],
  });
  expect(c.status).toBe('WARN');               // never green: it is serving the fallback
  expect(c.detail).toContain('agy running');
  expect(c.detail).toContain('FAILED OVER');
  expect(c.detail).toContain('claude-oauth');
  expect(c.detail).toContain('401');
  expect(c.detail).toContain(new Date(AT * 1000).toLocaleString());
  expect(c.remedy).toContain('captain-memo restart');
});

test('chain exhausted at RUNTIME → FAIL that says so, not the boot-time message', () => {
  const c = summarizerVerdict({
    provider: 'agy', enabled: false,
    demoted: [
      { provider: 'claude-oauth', reason: 'HTTP 401', at_epoch: AT },
      { provider: 'agy', reason: 'HTTP 403', at_epoch: AT + 60 },
    ],
  });
  expect(c.status).toBe('FAIL');
  expect(c.detail).toContain('exhausted at runtime');
  expect(c.detail).not.toContain('built no summarizer');   // the false diagnosis
  expect(c.detail).toContain('claude-oauth');
  expect(c.detail).toContain('agy');
});

test('never built (no demotions) keeps the original boot-time credentials message', () => {
  const c = summarizerVerdict({ provider: 'claude-oauth', enabled: false });
  expect(c.status).toBe('FAIL');
  expect(c.detail).toContain('built no summarizer');
  expect(c.detail).toContain('claude login');
});

test('cooling down AFTER a failover says the SUCCESSOR is the one failing', () => {
  const c = summarizerVerdict({
    provider: 'agy', enabled: true, cooling_down: true,
    demoted: [{ provider: 'claude-oauth', reason: 'HTTP 401', at_epoch: AT }],
  });
  expect(c.status).toBe('FAIL');
  expect(c.detail).toContain('SUCCESSOR');
});

test('boot skips still WARN, and demotions + skips coexist', () => {
  const skipped = summarizerVerdict({
    provider: 'claude-oauth', enabled: true, cooling_down: false,
    skipped: [{ provider: 'codex', reason: '`codex` not on PATH' }],
  });
  expect(skipped.status).toBe('WARN');
  expect(skipped.detail).toContain('skipped');

  const both = summarizerVerdict({
    provider: 'anthropic', enabled: true, cooling_down: false,
    skipped: [{ provider: 'codex', reason: 'not on PATH' }],
    demoted: [{ provider: 'claude-oauth', reason: 'HTTP 401', at_epoch: AT }],
  });
  expect(both.detail).toContain('FAILED OVER');
  expect(both.detail).toContain('PREFERRED provider(s) skipped');
});

// The reason must survive even when the worker never answers in JSON. One workstation printed the bare
// ":39888 healthy but /stats failed" — no cause — under a remedy about DB migrations that were fully
// applied. It was a worker still finishing boot, and the next run passed. A doctor that cannot tell
// "still starting" from "broken" sends the reader to the wrong fix, which is worse than saying nothing.
test('workerVerdict names HOW /stats failed, not just that it did', () => {
  const timedOut = workerVerdict({ healthy: true, statsOk: false, statsError: 'no answer within 3000ms' });
  expect(timedOut.status).toBe('FAIL');
  expect(timedOut.detail).toContain('no answer within 3000ms');

  const http500 = workerVerdict({ healthy: true, statsOk: false, statsError: 'HTTP 500 — writer thread down' });
  expect(http500.detail).toContain('HTTP 500');
  expect(http500.detail).toContain('writer thread down');

  // The bare form is what we are moving AWAY from: still a FAIL, but it must stay legible when a
  // caller genuinely has no reason to give.
  const bare = workerVerdict({ healthy: true, statsOk: false });
  expect(bare.status).toBe('FAIL');
  expect(bare.detail).toContain('/stats failed');
});

// The chain walk records WHY each provider was passed over, and this branch printed none of it —
// so that workstation's "no usable credentials" could not be told apart from "the token expired while
// the laptop was off", which is the one that a restart alone fixes.
test('summarizerVerdict prints WHICH provider was skipped and why', () => {
  const c = summarizerVerdict({
    provider: 'claude-oauth', enabled: false,
    skipped: [
      { provider: 'claude-oauth', reason: 'OAuth token has expired (run `claude login`)' },
      { provider: 'codex', reason: 'not installed' },
    ],
  });
  expect(c.status).toBe('FAIL');
  expect(c.detail).toContain('OAuth token has expired');
  expect(c.detail).toContain('codex (not installed)');
});

test('summarizerVerdict stays readable when the walk recorded nothing', () => {
  const c = summarizerVerdict({ provider: 'claude-oauth', enabled: false });
  expect(c.status).toBe('FAIL');
  expect(c.detail).toContain('no usable credentials');
  expect(c.detail).not.toContain('Chain walk');
});

// ---------------------------------------------------------------------------
// sidecarHealthVerdict — a local sidecar whose model cannot load (transformers 5.x vs voyage-4-nano's code) used
// to crash-loop and show up as "not running". It now stays up and says so in /health; doctor must name it.
test('sidecarHealthVerdict PASSes a sidecar that loaded its model', () => {
  const c = sidecarHealthVerdict({ healthy: true, model: 'voyageai/voyage-4-nano', dim: 2048 });
  expect(c).toMatchObject({ name: 'embedder service', status: 'PASS' });
  expect(c.detail).toContain('voyageai/voyage-4-nano');
});

test('sidecarHealthVerdict FAILs plainly when the model did not load, naming the model and the error', () => {
  const c = sidecarHealthVerdict({ healthy: false, model: 'voyageai/voyage-4-nano',
    error: "AttributeError: 'NoneType' object has no attribute '__name__'" });
  expect(c).toMatchObject({ name: 'embedder model', status: 'FAIL' });
  expect(c.detail).toContain('could not load voyageai/voyage-4-nano');
  expect(c.detail).toContain("AttributeError: 'NoneType' object has no attribute '__name__'");
  expect(c.remedy).toContain('captain-memo install');
});

test('sidecarHealthVerdict keeps a runaway traceback to one short line', () => {
  const c = sidecarHealthVerdict({ healthy: false, model: 'm', error: `Boom\n${'x'.repeat(2000)}` });
  expect(c.detail).not.toContain('\n');
  expect(c.detail.length).toBeLessThan(300);
});

// ---- embedder spend pause and leftover non-markdown files (2026-10-08) ----
test('doctor says nothing about spend while embedding runs, and names the pause and its way out when it does not', () => {
  expect(embedderSpendCheck({ paused_until_epoch: null, window_wasted_tokens: 0 })).toBeNull();
  expect(embedderSpendCheck(undefined)).toBeNull();
  const c = embedderSpendCheck({ paused_until_epoch: Math.floor(Date.now() / 1000) + 600, window_wasted_tokens: 650_000 })!;
  expect(c.status).toBe('WARN');
  expect(c.detail).toContain('650,000');
  expect(c.remedy).toContain('CAPTAIN_MEMO_EMBEDDER_TIMEOUT_MS');
});

// ---- the interactive embed budget (2026-10-22, #960) ----
test('doctor always shows the budget once the worker reports one: the hour, the limit, and whether it tripped', () => {
  expect(embedderBudgetCheck(undefined)).toBeNull();                       // a worker older than the budget
  expect(embedderBudgetCheck({})).toBeNull();
  const ok = embedderBudgetCheck({ interactive_budget: { limit_tokens: 500_000, window_tokens: 12_345, paused_until_epoch: null, trips: 0 } })!;
  expect(ok.status).toBe('PASS');
  expect(ok.detail).toContain('12,345');
  expect(ok.detail).toContain('500,000');
  expect(ok.detail).toContain('not tripped');
  const off = embedderBudgetCheck({ interactive_budget: { limit_tokens: 0, window_tokens: 7, paused_until_epoch: null, trips: 0 } })!;
  expect(off.status).toBe('PASS');
  expect(off.detail).toContain('off');
  const tripped = embedderBudgetCheck({ interactive_budget: { limit_tokens: 500_000, window_tokens: 640_000, paused_until_epoch: Math.floor(Date.now() / 1000) + 900, trips: 1 } })!;
  expect(tripped.status).toBe('WARN');
  expect(tripped.detail).toContain('TRIPPED');
  expect(tripped.detail).toContain('640,000');
  expect(tripped.detail).toContain('degradation_flags');
  expect(tripped.remedy).toContain('CAPTAIN_MEMO_EMBEDDER_INTERACTIVE_BUDGET_TOKENS');
  // the waste check is untouched by it: it still says nothing while only the budget has tripped
  expect(embedderSpendCheck({ paused_until_epoch: null, window_wasted_tokens: 0 })).toBeNull();
});

test('doctor says why the budget is off, and warns when the pause is over but the hour still holds the spend', () => {
  const b = { limit_tokens: 500_000, window_tokens: 640_000, paused_until_epoch: null, trips: 1 };
  const local = embedderBudgetCheck({ interactive_budget: { ...b, limit_tokens: 0, off_reason: 'local-endpoint' } })!;
  expect(local.status).toBe('PASS');
  expect(local.detail).toContain('local endpoint');
  expect(local.detail).not.toContain('=0');
  const owner = embedderBudgetCheck({ interactive_budget: { ...b, limit_tokens: 0 } })!;
  expect(owner.status).toBe('PASS');
  expect(owner.detail).toContain('=0');
  expect(owner.detail).not.toContain('local endpoint');
  const over = embedderBudgetCheck({ interactive_budget: { ...b, over_limit: true } })!;
  expect(over.status).toBe('WARN');
  expect(over.detail).toContain('OVER the limit');
  expect(over.detail).toContain('640,000');
  expect(over.detail).toContain('500,000');
  expect(over.detail).toContain('next search there is refused');
  expect(over.detail).not.toContain('not tripped');
  expect(over.remedy).toContain('CAPTAIN_MEMO_EMBEDDER_INTERACTIVE_BUDGET_TOKENS');
  // a running pause is reported as tripped, not as over the limit
  expect(embedderBudgetCheck({ interactive_budget: { ...b, over_limit: true, paused_until_epoch: Math.floor(Date.now() / 1000) + 900 } })!.detail).toContain('TRIPPED');
});

test('doctor warns about non-markdown files indexed as memory and names the command', () => {
  expect(nonMarkdownMemoryCheck([])).toBeNull();
  const c = nonMarkdownMemoryCheck(['/home/x/.codex/auth.json', '/home/x/.codex/logs_2.sqlite'])!;
  expect(c.status).toBe('WARN');
  expect(c.detail).toContain('2 file(s)');
  expect(c.remedy).toContain('captain-memo maintenance --apply');
});

// ---------------------------------------------------------------------------
// embedCoverageCheck — 2026-08-03 an outside user's `reindex --redim` ended "indexed 115, errors 20394": 115 of
// 20,540 chunks had a vector, the retry queue was empty and no error was current, so embedderVerdict said "queue
// clear" and doctor said "All systems healthy". The gap was only visible as ivf.vectors vs total_chunks in /stats.
// ---------------------------------------------------------------------------

test('embedCoverageCheck FAILs when most of the corpus has no vector (the 115-of-20,540 case)', () => {
  const c = embedCoverageCheck({ total_chunks: 20540, vectors: 115, indexing: 'ready' });
  expect(c?.status).toBe('FAIL');
  expect(c?.detail).toContain('20,425 of 20,540');
  // A plain reindex re-embeds a chunk with no vector (reindex-vectorless.test.ts), so it is the remedy; --force is only
  // named as the heavier option, never as the way past a "skip".
  expect(c?.remedy).toContain('captain-memo reindex ');
  expect(c?.remedy).not.toContain('errored once');
  expect(embedCoverageCheck({ total_chunks: 1000, vectors: 900, indexing: 'ready' })?.remedy).not.toContain('--force');
});

test('embedCoverageCheck WARNs on a gap past 2% and stays silent below it', () => {
  expect(embedCoverageCheck({ total_chunks: 1000, vectors: 900, indexing: 'ready' })?.status).toBe('WARN');
  expect(embedCoverageCheck({ total_chunks: 1000, vectors: 985, indexing: 'ready' })).toBeNull();   // 1.5%: ingest in flight
  expect(embedCoverageCheck({ total_chunks: 40048, vectors: 40048, indexing: 'ready' })).toBeNull();
});

test('embedCoverageCheck says nothing during the first index, on a tiny corpus, or without the numbers', () => {
  expect(embedCoverageCheck({ total_chunks: 5000, vectors: 10, indexing: 'indexing' })).toBeNull();
  expect(embedCoverageCheck({ total_chunks: 20, vectors: 0, indexing: 'ready' })).toBeNull();
  expect(embedCoverageCheck({ total_chunks: 5000, indexing: 'ready' })).toBeNull();   // an older worker without ivf.vectors
  expect(embedCoverageCheck(null)).toBeNull();
});

test('embedCoverageCheck: vectors above total (a stale index) never reads as a gap', () => {
  expect(embedCoverageCheck({ total_chunks: 100, vectors: 130, indexing: 'ready' })).toBeNull();
});

// ivfHealthCheck — 2026-10-14 an outside user's index had 10 of 11 centroids all-zero: every vector in one cluster, every
// dedup pass walking all 848M pairs, while ivf.assigned == ivf.vectors read as a healthy 100%.
test('ivfHealthCheck WARNs when any centroid is all-zero, and says the worker repairs it itself', () => {
  const c = ivfHealthCheck({ centroids: 11, zeroCentroids: 10 });
  expect(c?.status).toBe('WARN');
  expect(c?.detail).toContain('10 of 11');
  expect(c?.remedy).toContain('captain-memo restart');
});

test('ivfHealthCheck is silent on a healthy index, an older worker that does not report it, and a missing ivf block', () => {
  expect(ivfHealthCheck({ centroids: 477, zeroCentroids: 0 })).toBeNull();
  expect(ivfHealthCheck({ centroids: 477 })).toBeNull();
  expect(ivfHealthCheck(undefined)).toBeNull();
  expect(ivfHealthCheck(null)).toBeNull();
});

// #1752: CAPTAIN_MEMO_SUMMARIZER_PROVIDER=none (the installer's "skip") is a choice: INFO, never a FAIL with login advice.
test('summarizer off on purpose (provider none) → INFO, not FAIL', () => {
  const c = summarizerVerdict({ provider: 'none', enabled: false, cooling_down: false });
  expect(c.status).toBe('INFO');
  expect(c.detail).toContain('CAPTAIN_MEMO_SUMMARIZER_PROVIDER=none');
  expect(c.detail).not.toContain('claude login');
});
