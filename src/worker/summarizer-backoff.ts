// src/worker/summarizer-backoff.ts — pure helpers for the obs-batch summarizer's
// "the API is overloaded/down, delay our queries" behaviour. Kept side-effect-free
// so the policy is unit-testable without a worker, a clock, or the network.
//
// Three failure kinds drive three different responses in processBatch:
//   permanent  — auth / bad-request / model-not-found (4xx≠408/429). Never succeeds
//                on retry → dead-letter immediately (don't loop, don't back off).
//   overloaded — API is overloaded / down / unreachable (408, 429, 5xx, network,
//                timeout). A TRANSIENT condition → requeue WITHOUT counting a retry
//                (so a long outage can't dead-letter observations) AND back off the
//                whole obs-batch loop so we stop hammering a struggling API.
//   retryable  — a per-item problem (e.g. a 2xx whose body failed our JSON/schema
//                parse). Retry a bounded number of times, then dead-letter so one
//                bad item can't wedge the queue head forever.

export type SummarizeFailureKind = 'permanent' | 'overloaded' | 'retryable';

/** Statusless failures that mean "this provider cannot work here": no/expired credential, or the
 *  CLI it shells out to is missing. Shared by the classifier and isAuthShapedFailure so the two
 *  can never drift apart. */
// `authenticat` (not `authentication`): the `claude` CLI words an expired login as "Failed to
// authenticate: this login reached its time limit and cannot be renewed". Under the longer word that
// read as 'retryable', so a lapsed login was retried every tick with no backoff and no failover:
// 73,000 failed `claude -p` runs in 24 days on one workstation (2026-12-01 to 2026-12-24).
const AUTH_SHAPED_RE =
  /no oauth token|not logged in|invalid api key|invalid x-api-key|authenticat|unauthorized|executable not found|enoent|command not found/;

/**
 * Classify a summarize() failure. `status` (the HTTP status the transport attached
 * to the error) is authoritative when present; the message is only consulted for
 * statusless errors (network/timeout, subprocess, schema-parse).
 */
export function classifySummarizeFailure(message: string, status?: number): SummarizeFailureKind {
  if (typeof status === 'number' && Number.isFinite(status)) {
    if (status === 408 || status === 429 || (status >= 500 && status <= 599)) return 'overloaded';
    if (status >= 400 && status < 500) return 'permanent'; // 401/403/400/404/422…
    return 'retryable';
  }
  const m = message.toLowerCase();
  // The Summarizer's own complaints about a reply it did get (bad JSON, wrong shape) quote that reply, and a summary ABOUT
  // a login error or a timeout must not retire a working provider.
  if (m.startsWith('summarizer: ')) return 'retryable';
  // Statusless API-health failures: the request never reached a server cleanly.
  if (/timed out|timeout|unable to connect|econnrefused|etimedout|enotfound|econnreset|fetch failed|socket hang|network|aborted/.test(m)) {
    return 'overloaded';
  }
  // Statusless permanent: auth / missing token / missing subprocess.
  if (AUTH_SHAPED_RE.test(m)) {
    return 'permanent';
  }
  // Everything else (notably "failed to parse JSON" / "failed schema validation").
  return 'retryable';
}

/**
 * Within `permanent`, is this the PROVIDER that is broken rather than the request?
 *
 * Only meaningful for a failure already classified 'permanent' — the caller (provider failover)
 * uses it to choose between "retire this provider now" (auth-shaped: 401/403, no token, binary
 * missing — every future call fails the same way) and "one bad request, keep the provider" (400 /
 * 404 / 422 — retiring on those would burn a working provider over one malformed batch).
 *
 * Status stays AUTHORITATIVE exactly as in classifySummarizeFailure: a 400 whose JSON body happens
 * to contain the word "authentication" is a bad request, not an auth failure, and must not demote.
 * The message is consulted ONLY when there is no status (subprocess providers have none).
 */
export function isAuthShapedFailure(message: string, status?: number): boolean {
  if (typeof status === 'number' && Number.isFinite(status)) return status === 401 || status === 403;
  return AUTH_SHAPED_RE.test(message.toLowerCase());
}

/** Consecutive batches in which NOTHING summarized before the loop starts pausing. Two is still
 *  one unlucky item being retried; three in a row with not one success is the provider. */
export const STALL_AFTER_FAILED_BATCHES = 3;

/**
 * Cooldown for a run of batches that failed outright as 'retryable', or 0 while the run is short.
 *
 * The net under the classifier. `permanent` and `overloaded` are recognised by status or by WORDING,
 * and wording is a guess about text someone else writes: the `claude` CLI said "Failed to
 * authenticate" where the list had "authentication", so a lapsed login read as 'retryable' and was
 * retried every 5 s tick for 24 days. This rule needs no wording. A provider that cannot work fails
 * every batch whatever it calls the reason, so the count alone is the signal.
 *
 * It only PACES. Rows keep walking the markFailed ladder exactly as before, so a genuinely bad item
 * still dead-letters and the queue cannot wedge behind it; a broken provider now costs one attempt
 * per cooldown (up to 10 min) instead of one per tick.
 */
export function stallBackoffMs(failedBatchStreak: number, opts: BackoffOpts = {}): number {
  if (failedBatchStreak < STALL_AFTER_FAILED_BATCHES) return 0;
  return computeBackoffMs(failedBatchStreak - STALL_AFTER_FAILED_BATCHES + 1, 0, opts);
}

export interface BackoffOpts {
  /** First backoff step (the exponential base). Default 15 s. */
  baseMs?: number;
  /** Upper bound on a single backoff. Default 10 min. */
  capMs?: number;
  /** Injectable [0,1) source for full-jitter (tests pass a constant). Default Math.random. */
  jitter?: () => number;
}

/**
 * Exponential backoff with FULL jitter for the obs-batch summarizer cooldown.
 * `streak` is the count of consecutive overloaded cycles (1 on the first failure).
 * Returns the cooldown in ms; honors a server `Retry-After` (retryAfterMs) when it
 * is longer. Full jitter (random in [exp/2, exp]) avoids multiple workers/sessions
 * retrying in lockstep against an already-struggling API.
 */
export function computeBackoffMs(streak: number, retryAfterMs = 0, opts: BackoffOpts = {}): number {
  const baseMs = opts.baseMs ?? 15_000;
  const capMs = opts.capMs ?? 600_000;
  const jitter = opts.jitter ?? Math.random;
  const n = Math.max(1, Math.floor(streak));
  const exp = Math.min(baseMs * 2 ** (n - 1), capMs);
  const jittered = exp / 2 + jitter() * (exp / 2); // [exp/2, exp]
  return Math.max(Math.round(jittered), Math.round(Math.max(0, retryAfterMs)));
}
