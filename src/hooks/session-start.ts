import { join } from 'path';
import { homedir } from 'os';
import { readStdinJson, writeStdout, workerFetch, logHookError, workerFailureMessage, isMainModule } from './shared.ts';
import { homeworkDueFirst, homeworkDueParts, homeworkStartLines, type HomeworkItem } from '../worker/homework.ts';
import { LOCAL_ARTICLES } from './local-articles.ts';
import { claudeAccountsNote, hostClaudeAccountEnv } from '../shared/claude-account-pick.ts';
import { DEFAULT_HOOK_TIMEOUT_MS, ENV_HOOK_TIMEOUT_MS, DEFAULT_WORKER_PORT, DATA_DIR } from '../shared/paths.ts';
import { VERSION } from '../shared/version.ts';
import { consumeUpgrade, formatUpgradeBanner, formatAutoUpdateBanner, formatAutoUpdateBlockedBanner, formatRollbackBanner, writeMarker, compareSemver } from '../shared/self-update.ts';
import { staleWindowsShimNotice } from '../shared/windows-shim.ts';
import { newsLines, milestoneLine, type NewsItem } from '../shared/whats-new.ts';
import { runAutoUpdatePass, startPromptUpdate, takeUnshownOutcome, type AutoUpdateOutcome } from './auto-update.ts';
import { ensureWorkerHealthy } from '../shared/worker-health.ts';
import { readTransition, markSessionDegraded, type WorkerTransition } from '../shared/worker-transition.ts';
import { restartWorker } from '../shared/worker-control.ts';
import { confirmWorkerAlive, probeWorkerState } from '../shared/worker-health-probe.ts';
import { acquireHealLock, releaseHealLock } from '../shared/worker-heal-lock.ts';
import { readVacuumLock, VACUUM_PAUSED_LINE } from '../shared/vacuum-lock.ts';
import { workerInstalled, SETUP_HINT } from '../shared/install-state.ts';

interface SessionStartPayload {
  session_id?: string;
  cwd?: string;
  source?: 'startup' | 'resume' | 'compact' | string;
}

interface StatsResponse {
  total_chunks: number;
  by_channel: Record<string, number>;
  observations: { total: number; queue_pending: number; queue_processing: number };
  // The worker's summarizer state. Optional: an older worker omits it and the banner then says nothing about it.
  summarizer?: { provider?: string; enabled: boolean; demoted?: Array<{ provider: string; reason: string }>; last_error?: string | null };
  indexing: {
    status: 'idle' | 'indexing' | 'ready' | 'error';
    total: number;
    done: number;
    errors: number;
    percent: number;
  };
  project_id: string;
  embedder: { model: string; endpoint: string };
  disk?: { bytes: number; path: string };
  version?: string;
  edition?: string;   // 'federation' | 'oss' — shown as a banner suffix; absent ⇒ no suffix (older worker)
  greeting?: string;  // the worker's CAPTAIN_MEMO_GREETING (worker.env, which the hook itself never reads); absent ⇒ none
}

function fmtNum(n: number): string {
  return n.toLocaleString('en-US');
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = bytes / 1024;
  let i = 0;
  while (size >= 1024 && i < units.length - 1) { size /= 1024; i++; }
  return `${size.toFixed(size >= 100 ? 0 : 1)} ${units[i]}`;
}

/** CAPTAIN_MEMO_GREETING as the banner prints it: one line, control characters (newline, tab, ESC, the C1 range) turned
 *  to a space, at most 80 characters (code points, so an emoji is never cut in half). Empty ⇒ no greeting line. */
export function sanitizeGreeting(raw: unknown): string {
  return typeof raw === 'string' ? [...raw.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim()].slice(0, 80).join('').trim() : '';
}

function formatBanner(stats: StatsResponse, homework: HomeworkItem[] = []): string {
  const ver = stats.version ? ` v${stats.version}` : '';
  // Build edition suffix — only for a worker that reports it (older workers omit it ⇒ no suffix).
  const ed = stats.edition === 'federation' ? ' (Federation)' : stats.edition === 'oss' ? ' (OSS)' : '';
  // OPT-IN greeting, first line of the banner. The AI tool's own environment wins (the hooks read only that); else the
  // worker's, which is how it comes from worker.env. Unset ⇒ no line and the banner is exactly what it was.
  const greeting = sanitizeGreeting(process.env.CAPTAIN_MEMO_GREETING ?? stats.greeting);
  const lines: string[] = [
    '',
    '',
    ...(greeting ? [greeting] : []),
    `⚓ Captain Memo${ver}${ed}`,
    '─'.repeat(60),
  ];

  const byCh = Object.entries(stats.by_channel)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${fmtNum(v)}`)
    .join(', ');
  const corpusLine = byCh
    ? `${fmtNum(stats.total_chunks)} chunks (${byCh})`
    : `${fmtNum(stats.total_chunks)} chunks`;

  const host = stats.embedder.endpoint.replace(/^https?:\/\//, '').split('/')[0] ?? '?';

  lines.push(`  Project    ${stats.project_id}`);
  lines.push(`  Corpus     ${corpusLine}`);
  if (stats.disk) {
    lines.push(`  Disk       ${fmtBytes(stats.disk.bytes)}  (${stats.disk.path})`);
  }
  lines.push(`  Embedder   ${stats.embedder.model} @ ${host}`);
  lines.push(`  Retrieval  silent envelope on each prompt (top-5)`);
  // HOMEWORK: what earlier sessions parked for later (`idea: …` / todo_add). One line per item, at most three,
  // so a new session knows what is waiting without being told to start on it. Items that are due lead.
  if (homework.length > 0) {
    const now = Date.now();
    const shown = homeworkDueFirst(homework, now).slice(0, 3).map((h) => { const [mark, due] = homeworkDueParts(h, now); return `${mark}#${h.id} ${h.text.split('\n')[0]!.slice(0, 70)}${due}${h.claimed_by ? ` (claimed by ${h.claimed_by})` : ''}`; });
    lines.push(`  Homework   ${homework.length} open — todo_list() for all, todo_claim(id) before starting one`);
    for (const s of shown) lines.push(`             ${s}`);
    if (homework.length > 3) lines.push(`             … ${homework.length - 3} more`);
  }

  // Conditional lines — only show when there's something to flag
  const idx = stats.indexing;
  if (idx.status === 'indexing') {
    lines.push(`  Indexing   ${fmtNum(idx.done)}/${fmtNum(idx.total)} (${idx.percent}%)`);
  } else if (idx.status === 'error') {
    lines.push(`  Indexing   error — ${idx.errors} files failed`);
  }
  // A dead summarizer stops observation capture outright and, when the whole provider chain is gone, only a
  // restart brings it back. This banner is the one surface an operator sees unprompted every session; during a
  // 19.5 h outage (revoked OAuth token, reported 2026-10-13) it printed a healthy banner and "(drains every 5s)"
  // over a queue that could not drain. Guard on `=== false` so a worker that does not report it changes nothing.
  // provider 'none' is the installer's "skip" (#1752): off by choice, so no alarm and no login advice.
  const summarizerOff = stats.summarizer?.enabled === false && stats.summarizer.provider === 'none';
  const summarizerDown = stats.summarizer?.enabled === false && !summarizerOff;
  if (summarizerDown) {
    const why = (stats.summarizer?.last_error ?? stats.summarizer?.demoted?.at(-1)?.reason ?? 'no usable provider').replace(/\s+/g, ' ').slice(0, 110);
    lines.push(`  Summarizer DOWN — no observations are being captured`);
    lines.push(`             ${why}`);
    lines.push(`             fix the provider's login (e.g. \`claude login\`), then \`captain-memo restart\``);
  }
  const o = stats.observations;
  if (o.queue_pending > 0 || o.queue_processing > 0) {
    const drain = summarizerDown ? 'stalled — summarizer down' : summarizerOff ? 'not summarized — summarizer off' : 'drains every 5s';
    lines.push(`  Obs queue  pending=${o.queue_pending} processing=${o.queue_processing} (${drain})`);
  }

  lines.push('');
  return lines.join('\n');
}

// Shown instead of falling silent when /stats can't be reached. The original
// v0.2.3 outage was confusing precisely because a missing banner could mean
// EITHER "worker down" OR "hook broken" — this names which it is, and points at
// the log. Memory resumes automatically once the worker answers again.
function formatDegradedBanner(detail: string): string {
  return [
    '',
    '',
    '⚓ Captain Memo — worker unreachable',
    '─'.repeat(60),
    `  Memory is paused this session (${detail}).`,
    '  Search and observation capture resume automatically once the worker is back.',
    '  Details: ~/.captain-memo/logs/hook.log',
    '',
  ].join('\n');
}

// Shown when nothing answers AND there is no install on this machine (#1752): a plugin installed from the directory,
// which ships no worker. "Unreachable" would send the user hunting for a worker that never existed.
export function formatNotInstalledBanner(): string {
  return ['', '', '⚓ Captain Memo — not installed', '─'.repeat(60), `  ${SETUP_HINT}`, ''].join('\n');
}

// Shown when the worker is unreachable but LEFT A NOTE saying why: it is restarting itself onto a
// new version, or it is still opening its port. Both end on their own in seconds, so this must not
// read like the degraded banner — nothing is broken, and closing Claude (what people did before this
// existed) only makes the wait longer.
function formatTransitionBanner(t: WorkerTransition, willAnnounce: boolean, now: number = Date.now()): string {
  const secs = Math.max(1, Math.round((now - t.ts) / 1000));
  const versions = t.from && t.to ? ` (v${t.from} → v${t.to})` : t.to ? ` (→ v${t.to})` : '';
  return [
    '',
    '',
    t.phase === 'updating' ? `⚓ Captain Memo — updating${versions}` : '⚓ Captain Memo — worker still starting up',
    '─'.repeat(60),
    t.phase === 'updating'
      ? `  The worker restarted itself onto the new version ${secs}s ago and is coming back up.`
      : `  The worker started ${secs}s ago and hasn't opened its port yet (a cold start takes a few seconds).`,
    // Only promise the follow-up when the flag that drives it actually landed — the Stop hook has
    // nothing to announce from if the write failed (read-only home, ENOSPC), and a banner that
    // promises a notice nobody will send is the same one-shot lie in a friendlier voice.
    willAnnounce
      ? '  Memory resumes by itself — no need to restart Claude. This session says so when it is back.'
      : '  Memory resumes by itself — no need to restart Claude.',
    '',
  ].join('\n');
}

/** The local articles plus, with more than one Claude account logged in on this machine, how to pick one for a session you
 *  start (#1646). One readdir of home plus a few small files; best-effort. */
function localArticles(): string {
  let note = '';
  try { const h = hostClaudeAccountEnv(); note = claudeAccountsNote(h.env, h.entries, Date.now()); } catch { /* best-effort */ }
  return [LOCAL_ARTICLES, note].filter(Boolean).join('\n\n');
}

/** Codex / Gemini SessionStart (startup, resume, clear; Codex also compact): the local articles plus the open homework
 *  as additionalContext, which is what Claude Code's banner carries for itself. One bounded worker read for the
 *  homework (a worker that is down or slow costs 1.5 s at most and adds nothing); none of main()'s self-heal,
 *  auto-update or skill refresh, which are Claude Code's. */
export async function nativeMain(): Promise<void> {
  try { await readStdinJson(); } catch { /* payload unused; a bad one must not cost the articles */ }
  let homework = '';
  try {
    const hw = await workerFetch<{ items: HomeworkItem[] }>('/homework/list?status=open', { method: 'GET', timeoutMs: 1_500 });
    if (hw.ok && hw.body) homework = homeworkStartLines(hw.body.items);
  } catch { /* best-effort: a malformed body must not cost the articles either */ }
  writeStdout(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: [localArticles(), homework].filter(Boolean).join('\n\n') } }));
}

// Shown when the worker is confirmed ALIVE via /health but the heavier /stats snapshot
// was slow/unavailable this session. Memory is fully working — only the diagnostics
// snapshot didn't load — so this must NOT read as "unreachable".
function formatBusyBanner(): string {
  return [
    '',
    '',
    '⚓ Captain Memo — active (stats snapshot slow to load)',
    '─'.repeat(60),
    '  Memory is live — the worker answered its health check; only the stats snapshot',
    '  was slow this session. Search and observation capture work normally.',
    '',
  ].join('\n');
}

export async function main(): Promise<void> {
  // Only session_id is read (to flag a session that was told memory is down, so the Stop hook can
  // say when it comes back). A parse failure is non-fatal but worth a log line so a payload-shape
  // change is visible; the banner itself needs no input.
  let payload: SessionStartPayload = {};
  try { payload = await readStdinJson<SessionStartPayload>(); } catch (err) { logHookError('SessionStart', err); }

  // SessionStart isn't on a hot path — it fires once per session, not per
  // prompt. Use a generous timeout so the banner appears even when the
  // worker is heavily contended. Override via CAPTAIN_MEMO_SESSION_START_TIMEOUT_MS.
  const timeoutMs = Number(
    process.env.CAPTAIN_MEMO_SESSION_START_TIMEOUT_MS
    ?? process.env[ENV_HOOK_TIMEOUT_MS]
    ?? 10_000,
  );

  async function probeStats() {
    return workerFetch<StatsResponse>('/stats', { method: 'GET', timeoutMs });
  }

  let stats = await probeStats();

  // Poll /stats until the worker answers healthy (updating `stats` on success) or the budget elapses.
  // Used to refresh `stats` after an auto-update restart (the pass itself judges the restart by the new worker process's
  // identity, not by /stats) and to wait out a worker transition. Mirrors the self-heal waitHealthy.
  async function waitWorkerHealthy(budgetMs = 15_000): Promise<boolean> {
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
      const r = await workerFetch<StatsResponse>('/stats', { method: 'GET', timeoutMs: 1500 });
      if (r.ok) { stats = r; return true; }
      await new Promise((res) => setTimeout(res, 500));
    }
    return false;
  }

  // OPT-IN autonomous self-update (CAPTAIN_MEMO_AUTO_UPDATE=1). GIT-CLONE installs only — a
  // marketplace install already self-updates via Claude Code, and runAutoUpdate no-ops on a
  // non-git dir. Runs BEFORE self-heal so the worker restarts onto the freshly pulled code.
  // Fast-forward to the newest STABLE tag only, never over a dirty tree (see worker/self-updater.ts).
  // Throttled to one `git fetch` per interval (1 h plus jitter, longer after failed fetches: see the
  // stamp below) so it doesn't hit the network every session. Fully
  // fail-open: any error is logged, never thrown, and the session continues on the current version.
  let autoUpdateNotice = '';
  let updatedThisSession = false;
  if (process.env.CAPTAIN_MEMO_AUTO_UPDATE === '1') {
    // One pass, shared with the UserPromptSubmit hook (hooks/auto-update.ts): same stamp, same lock, same gates.
    // Linux/macOS (#951): like the prompt hook's, the pass runs as the detached UpdateApply child. An apply (`bun install`
    // alone may take 300 s) cannot finish inside this hook's 60 s timeout, and a hook that reaches it is killed with its
    // whole tree. The next SessionStart announces the child's update (version marker), a block or a rollback through
    // takeUnshownOutcome. win32 keeps the in-line pass (startPromptUpdate says why).
    const detach = process.platform !== 'win32';
    if (detach) await startPromptUpdate({ event: 'SessionStart' });
    const out: AutoUpdateOutcome = detach ? { kind: 'none' } : await runAutoUpdatePass({ event: 'SessionStart', afterBoot: waitWorkerHealthy });
    // What the PROMPT hook found and could not announce (it used the slot, so this pass is not due): this pass's own result wins.
    const unshown = takeUnshownOutcome();
    if (out.kind === 'updated') {
      updatedThisSession = true;   // suppress the self-heal restart below (VERSION is now frozen-stale)
      if (out.res.to) writeMarker(DATA_DIR, out.res.to);
      autoUpdateNotice = formatAutoUpdateBanner(out.res.from, out.res.to ?? '?', out.res.installFailed, out.res.to ? await fetchNews(out.res.from, out.res.to) : []);
    } else if (out.kind === 'rolled-back') {
      stats = await probeStats();
      updatedThisSession = true;
      autoUpdateNotice = formatRollbackBanner(out.res.from, out.res.to ?? '?', out.rolled);
    } else if (out.kind === 'blocked') {
      // Expected, not an error, but it repeats at every check, so say it in the banner: logged only (by the pass), the
      // checkout never updated and nobody knew.
      autoUpdateNotice = formatAutoUpdateBlockedBanner(out.res.from, out.res.code, out.res.reason);
    } else if (unshown) {
      autoUpdateNotice = unshown.kind === 'blocked'
        ? formatAutoUpdateBlockedBanner(unshown.res.from, unshown.res.code, unshown.res.reason)
        : formatRollbackBanner(unshown.res.from, unshown.res.to ?? '?', unshown.rolled);
    }
  }

  // Self-heal: recover a dead OR ZOMBIE worker (process alive, HTTP server dead),
  // or restart a stale one (running code older than the installed VERSION), then
  // re-probe. Recovery force-reclaims (hard-kills the port owner) before starting,
  // because a bare start no-ops against a zombie on Windows (IgnoreNew). Routed
  // through the OS service manager (it owns the process — nothing is orphaned when
  // this short-lived hook exits).
  // We block here, because SessionStart fires once per session and a live worker
  // on entry is worth the wait. Fully fail-open: any error → degraded banner
  // below, never a thrown hook. Opt out with CAPTAIN_MEMO_DISABLE_SELF_HEAL=1.
  const selfHealOff = process.env.CAPTAIN_MEMO_DISABLE_SELF_HEAL === '1';
  let running = stats.ok && !!stats.body;
  // A slow /stats is NOT a dead worker. /stats is heavy diagnostics (SQL aggregation + audit-log digest over a large
  // corpus) and can take ~1s; the liveness signal is the instant main-thread /health. Before self-healing on a
  // failed/slow /stats, ask whether the worker is alive: if it is, its engine is merely busy and it must NEVER be
  // restarted, which surfaced to the user as "unreachable" flapping. probeWorkerState, not a strict healthy:true
  // read: /health answers 503 while the writer thread is stalled (heartbeat older than 5 s) and a busy worker is
  // alive; a strict read judged it down and restarted it, whose cold start stalls the writer again (field
  // 2026-10-13: restarts at 10:45:03 and 10:53:29).
  let aliveViaHealth = false;
  if (!running) {
    const port = Number(process.env.CAPTAIN_MEMO_WORKER_PORT ?? DEFAULT_WORKER_PORT);
    if (await confirmWorkerAlive(() => probeWorkerState(port))) { running = true; aliveViaHealth = true; }
  }
  // A worker that is BOOTING, or deliberately restarting onto a new version, is NOT a dead worker —
  // it left a breadcrumb before going quiet. Reclaiming on top of that hard-kills a worker seconds
  // from healthy and, on win32, races the updater's own detached relauncher for the port: that is how
  // "⚓ worker unreachable (worker timed out)" was manufactured for a captain that was merely updating.
  // So wait it out INSTEAD of healing — never both, stacking the two waits would push this hook past
  // its own 60s registered timeout (10s /stats + 20s wait is the worst path as it stands) — then
  // re-judge on the refreshed stats.
  const transition = running ? null : readTransition();
  if (transition) {
    await waitWorkerHealthy(Number(process.env.CAPTAIN_MEMO_SESSION_START_TRANSITION_WAIT_MS ?? 20_000));
    running = stats.ok && !!stats.body;
  }
  // Still down, and we know why → hands off (and say so in the banner instead of "unreachable").
  const inTransition = running ? null : transition;
  // `stale` compares the worker's version to VERSION — the hook's frozen constant. After an
  // auto-update this session, the worker is NEWER than VERSION (which was loaded pre-pull), so the
  // stale check would false-fire and bounce the just-restarted worker a second time. Suppress it.
  // `!transition` for the same reason one step removed: a worker that came back DURING our wait
  // came back on whatever version the transition installed, and this hook's VERSION is frozen from
  // before it. Bouncing it there stacks a restart + 15s health wait onto the 30s already spent and
  // can overrun the hook's 60s budget — which kills the banner outright, the exact "no banner, looks
  // broken" state this feature exists to remove. A genuinely stale worker is picked up next session.
  // Directional: stale ONLY when the hook's compiled VERSION is genuinely NEWER than the running worker (a real
  // plugin update). A hook VERSION OLDER than the worker is the committed-dist-lag case (plugin/dist is not rebuilt on
  // every bump, so a bundled hook's baked VERSION trails the live worker): the worker is already ahead, so a restart
  // is a needless bounce. The old `!==` made every such session restart a current worker. compareSemver(a,b) > 0 ⇔ a > b.
  // A live `captain-memo vacuum` owns the stores: the worker is down on purpose, starting it would only race the vacuum (#1628).
  const vacuum = running || inTransition ? null : readVacuumLock();
  const stale = !updatedThisSession && !transition && running && !!stats.body && stats.body.version !== undefined && compareSemver(VERSION, stats.body.version) > 0;
  // A plugin from Claude Code's directory updates itself, but the worker clone /captain-memo:setup made stays on its release
  // tag (#1752): restarting it starts the same old version again, up to 15 s every session. Say so instead of restarting.
  const driftNotice = stale && (await import('../cli/plugin-cache-refresh.ts')).captainMemoFromOtherMarketplace() !== null
    ? `⚓ Captain Memo — worker v${stats.body!.version} is older than plugin v${VERSION}. Type /captain-memo:setup to update the worker.`
    : '';
  // No worker answered and nothing is installed here (#1752): there is no service to start, so no self-heal either.
  const notInstalled = !running && !inTransition && !workerInstalled();
  if (!selfHealOff && !inTransition && !notInstalled && (!running || (stale && !driftNotice))) {
    try {
      const { getServiceManager } = await import('../services/service-manager/index.ts');
      const sm = getServiceManager();
      const WORKER = 'captain-memo-worker';
      const port = Number(process.env.CAPTAIN_MEMO_WORKER_PORT ?? DEFAULT_WORKER_PORT);
      const outcome = await ensureWorkerHealthy({
        diskVersion: VERSION,
        probeVersion: async () => (running ? (stats.body!.version ?? null) : null),
        acquireLock: () => acquireHealLock(),
        releaseLock: () => releaseHealLock(),
        vacuumRunning: () => vacuum !== null,
        // Unreachable can mean DEAD (no process) OR a ZOMBIE (process alive, HTTP
        // dead). A bare start() no-ops on a zombie (Windows IgnoreNew while the
        // corpse holds the task "Running"), so reclaim-then-start: force-kill
        // whatever holds the port first. No graceful — a broken worker won't
        // answer /shutdown anyway.
        start: () => restartWorker(sm, WORKER, { port }),
        // Stale (alive + serving, wrong version): graceful drain, then replace.
        restart: () => restartWorker(sm, WORKER, { port, graceful: true }),
        waitHealthy: async () => {
          // The wscript hidden launcher (0.2.20) pushed worker startup to ~10s (the
          // wscript->bun hop + DB open + initial index), so an 8s budget gave up on
          // a worker that was merely slow to boot and triggered a needless reclaim.
          // 15s clears the real startup latency with margin. Override if needed.
          const deadline = Date.now() + Number(process.env.CAPTAIN_MEMO_SESSION_START_WAIT_HEALTHY_MS ?? 15_000);
          while (Date.now() < deadline) {
            const r = await workerFetch<StatsResponse>('/stats', { method: 'GET', timeoutMs: 1500 });
            if (r.ok) { stats = r; return true; }
            await new Promise((res) => setTimeout(res, 500));
          }
          return false;
        },
      });
      if (outcome.action === 'skipped' && outcome.reason === 'lock-held') {
        // Another session is healing — give it a moment, then re-probe for the banner.
        await new Promise((res) => setTimeout(res, 1500));
        stats = await probeStats();
      } else if (outcome.action === 'failed') {
        logHookError('SessionStart', new Error(`self-heal ${outcome.reason} failed: ${outcome.error}`));
      } else if ((outcome.action === 'started' || outcome.action === 'restarted') && !outcome.healthy) {
        // The supervisor accepted the start/restart, but the worker never answered
        // within the deadline (crash-loop on boot: bad env, port in use, corrupt DB).
        // Without this, that's indistinguishable in the log from "never tried".
        logHookError('SessionStart', new Error(
          `self-heal ${outcome.action} the worker but it did not become healthy within 8s (reason: ${outcome.reason})`,
        ));
      }
    } catch (err) {
      logHookError('SessionStart', err);
    }
  }

  // Re-snapshot the plugin CACHE copy when the checkout has moved past it. A clone advances by git —
  // a plain `git pull`, or the opt-in updater above fast-forwarding to a release tag — and neither
  // re-copies the plugin into Claude Code's cache, which is what the next Claude Desktop snapshot is
  // built from. Measured 2026-08-29: checkout 0.49.0, cache copy 0.20.0 from July, Desktop snapshot
  // 0.20.0. Deliberately NOT inside the auto-update success branch above: gating it there would make
  // it conditional on an env var, an interval, a lock, a clean ff AND a healthy restart, so the
  // commonest way a clone moves — a human `git pull` — would never trigger it. Watching the RESULT
  // (cache version ≠ VERSION) catches every path. Gated on drift, so the normal path is one manifest
  // read and no spawn; locked so concurrent session starts do not all re-register at once.
  try {
    const { refreshPluginCacheIfStale, CACHE_REFRESH_LOCK } = await import('../cli/plugin-cache-refresh.ts');
    const lock = join(DATA_DIR, CACHE_REFRESH_LOCK);
    if (acquireHealLock(lock)) {
      try {
        const r = refreshPluginCacheIfStale(VERSION);
        if (r.refreshed) logHookError('SessionStart', new Error(`plugin cache re-snapshotted from v${r.from} to v${VERSION}`));
        else if (r.skipped && r.skipped !== 'cache is in step') {
          logHookError('SessionStart', new Error(`plugin cache is stale and was not refreshed: ${r.skipped}`));
        }
      } finally { releaseHealLock(lock); }
    }
  } catch (err) { logHookError('SessionStart', err); }

  // Re-copy the portable captain-memo skill into the cross-AI destinations that ALREADY have one. Claude
  // reads its skills from the plugin this hook runs from (checkout or cache), so they are never stale;
  // codex/gemini/cursor/… hold a SNAPSHOT taken when `connect` last ran, and nothing else ever rewrote it.
  // Runs after self-heal and any rollback, so the copy can never describe code that was rolled back.
  // Refresh-only, never create (skill-refresh.ts), from either install layout (resolveMemoSkillSource).
  try {
    const { refreshMemoSkills, resolveMemoSkillSource } = await import('../cli/skill-refresh.ts');
    const memoSource = resolveMemoSkillSource();
    if (memoSource) refreshMemoSkills(memoSource, homedir());
  } catch (err) { logHookError('SessionStart', err); }

  // Self-upgrade notice: if the plugin VERSION advanced since the last
  // session (Claude Code auto-fetched a newer marketplace version, or a re-install landed),
  // announce it once. The existing self-heal above already restarted the now-stale worker;
  // this just surfaces it. consumeUpgrade persists the new marker and returns null when
  // there's nothing to say. Best-effort — never throws, never touches config/worker.env.
  const upgrade = consumeUpgrade(DATA_DIR, VERSION);
  // Not with a drift notice: this one says the worker restarts onto the new version, and there it does not.
  const upgradeNotice = upgrade && !driftNotice ? formatUpgradeBanner(upgrade.from, upgrade.to, await fetchNews(upgrade.from, upgrade.to)) : '';
  // autoUpdateNotice (this session's active pull) takes precedence; consumeUpgrade covers the
  // marketplace-refresh path. Only one normally fires — the auto-update path advances the marker so
  // it doesn't double-announce — but combine defensively in case both have something to say.
  // On the session an update announces itself (this hook's own pull above, or the first session whose VERSION passed the marker,
  // whichever route moved it), also say so if the Windows `captain-memo` PATH shim is the stale pre-0.44.0 copy. Windows-only; one small file read.
  const shimNotice = (autoUpdateNotice || upgrade) ? (staleWindowsShimNotice() ?? '') : '';
  const notices = [autoUpdateNotice, upgradeNotice, driftNotice, shimNotice].filter(Boolean).join('\n\n');
  const withNotice = (banner: string): string => (notices ? `${notices}\n\n${banner}` : banner);

  // Open homework for the banner — best-effort and quick; a worker that answered /stats answers this too.
  const hw = stats.ok && stats.body ? await workerFetch<{ items: HomeworkItem[] }>('/homework/list?status=open', { method: 'GET', timeoutMs: 1500 }) : null;
  const homework = hw?.ok && hw.body ? hw.body.items : [];

  // The work-board Foundation and the local articles go into THIS session's context (local-articles.ts says why).
  // Static text, so it rides on every branch below: a session whose worker is down still gets the rules.
  const articles = { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: localArticles() } };

  if (stats.ok && stats.body) {
    // Claude Code's SessionStart hook protocol expects a JSON envelope on
    // stdout. The `systemMessage` field becomes the visible banner shown
    // to both user and model under "SessionStart:startup says: …". Plain
    // text on stdout is silently discarded.
    writeStdout(JSON.stringify({
      continue: true,
      ...articles,
      systemMessage: withNotice(formatBanner(stats.body, homework)),
    }));
  } else if (aliveViaHealth) {
    // The worker answered its liveness probe (ALIVE) but /stats was slow/unavailable this once: memory is fine, only
    // the stats snapshot didn't load. Say exactly that; never the alarming "unreachable".
    writeStdout(JSON.stringify({
      continue: true,
      ...articles,
      systemMessage: withNotice(formatBusyBanner()),
    }));
  } else if (vacuum) {
    // Not a failure: no error log, no degraded banner. Flag the session so the Stop hook says when memory is back.
    markSessionDegraded(payload.session_id ?? '');
    writeStdout(JSON.stringify({
      continue: true,
      ...articles,
      systemMessage: withNotice(`⚓ Captain Memo — ${VACUUM_PAUSED_LINE} (pid ${vacuum.pid} since ${vacuum.started_at}); it resumes by itself.`),
    }));
  } else if (inTransition) {
    // Unreachable, but the worker told us why before it went quiet: it is updating or still booting.
    // Name that, flag the session so the Stop hook can confirm the recovery, and LOG it — the banner
    // is reassuring by design, so without this line a transition that never completes leaves no trace
    // at all and the next reader of hook.log cannot tell a slow update from a stalled one.
    const willAnnounce = markSessionDegraded(payload.session_id ?? '');
    logHookError('SessionStart', new Error(
      `worker ${inTransition.phase} (breadcrumb ${Math.round((Date.now() - inTransition.ts) / 1000)}s old) — still unreachable after the transition wait; self-heal skipped`));
    writeStdout(JSON.stringify({
      continue: true,
      ...articles,
      systemMessage: withNotice(formatTransitionBanner(inTransition, willAnnounce)),
    }));
  } else if (notInstalled) {
    // Not a failure of anything installed: no hook.log line and no degraded flag (the user restarts Claude after setup).
    writeStdout(JSON.stringify({
      continue: true,
      ...articles,
      systemMessage: withNotice(formatNotInstalledBanner()),
    }));
  } else {
    // Worker unreachable / timed out / errored / empty body: log it AND tell the
    // user, rather than emitting nothing (which reads as "memory broke"). We log
    // unconditionally here (not via logWorkerFailure, which no-ops on ok) so the
    // log line and the banner always stay in lockstep — including the near-dead
    // ok-but-no-body corner. Still fail-open: a systemMessage never blocks the session.
    logHookError('SessionStart', new Error(workerFailureMessage('/stats', stats) ?? 'worker /stats returned no body'));
    markSessionDegraded(payload.session_id ?? '');
    writeStdout(JSON.stringify({
      continue: true,
      ...articles,
      systemMessage: withNotice(formatDegradedBanner(stats.timedOut ? 'worker timed out' : 'worker not reachable')),
    }));
  }
}

if (isMainModule(import.meta)) {
  try {
    await main();
  } catch (err) {
    logHookError('SessionStart', err);
    process.exit(0);
  }
}

/** #129: what changed between two versions, for the one-time upgrade banner: the headlines the worker reads from
 *  its CHANGELOG (GET /whats-new). Best-effort: no lines on any failure, and the banner still says what updated. */
async function fetchNews(from: string, to: string): Promise<string[]> {
  const milestone = milestoneLine(from, to);   // from the two versions alone, so it shows even when the worker cannot answer
  return [...(milestone ? [milestone] : []), ...await fetchHeadlines(from, to)];
}

async function fetchHeadlines(from: string, to: string): Promise<string[]> {
  try {
    const r = await workerFetch<{ items: NewsItem[]; total?: number }>(`/whats-new?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, { method: 'GET', timeoutMs: 1_000 });
    return r.ok && r.body ? newsLines(r.body.items, undefined, r.body.total) : [];
  } catch {
    return [];
  }
}
