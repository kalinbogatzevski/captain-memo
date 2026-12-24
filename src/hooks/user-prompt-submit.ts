import { readStdinJson, writeStdout, workerFetch, logHookError, logWorkerFailure, resolveProjectId, isMainModule, absoluteClaimFiles } from './shared.ts';
import { DEFAULT_HOOK_TIMEOUT_MS, ENV_HOOK_TIMEOUT_MS, DEFAULT_WORKER_PORT } from '../shared/paths.ts';
import type { EnvelopePayload } from '../shared/types.ts';
import { readVacuumLock, VACUUM_PAUSED_LINE } from '../shared/vacuum-lock.ts';
import { parseHomeworkPrompt, homeworkFiledLine, type HomeworkItem } from '../worker/homework.ts';
import { readTransition } from '../shared/worker-transition.ts';
import { workerInstalled } from '../shared/install-state.ts';
import { localStamp } from '../shared/format.ts';

interface UserPromptSubmitPayload {
  prompt?: string;
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
}

export interface UserPromptSubmitOptions {
  /** Native hook hosts retain the submitted prompt and treat hook stdout as
   *  additional context. Claude Code's legacy transform contract expects the
   *  original prompt echoed after the envelope. */
  emitOriginalPrompt?: boolean;
  /** Emit the structured additionalContext contract shared by the supported
   *  native hook hosts instead of Claude's prompt-transform stdout. */
  structuredContextJson?: boolean;
  /** Event name required inside the native CLI's structured hook output. */
  contextEventName?: 'UserPromptSubmit' | 'BeforeAgent';
  /** The native CLI kills this process this many ms after spawning it and drops its stdout. */
  hostTimeoutMs?: number;
}

/** What performance.now() cannot see: the CLI's `$SHELL -lc` spawn (~40 ms), the stdout write and exit.
 *  ponytail: a fixed margin measured on Linux (bun 1.4.2, load 3-9); not measured on Windows. */
const HOST_EXIT_MARGIN_MS = 750;

/** How long homework capture may wait for the worker. 6 s under Claude Code (its default hook timeout for this event is 30 s, see HOOK TIMEOUT below);
 *  under a native CLI, whatever is left of the host's kill budget, so a slow worker still gets the
 *  "did not confirm" line to the model instead of the hook dying with nothing said. */
export function homeworkWaitMs(hostTimeoutMs: number | undefined, elapsedMs: number): number {
  if (hostTimeoutMs === undefined) return 6_000;
  return Math.max(0, Math.min(6_000, hostTimeoutMs - elapsedMs - HOST_EXIT_MARGIN_MS));
}

/** `override: <file> [, <file>...]` as the FIRST line the USER typed: lift the edit/deploy guard on those files for this
 *  session for 30 min. Only a typed prompt counts (a work_set flag or an env var could be set by the model). Relative
 *  paths resolve like work_set's (repo root, else cwd); a remote target `user@host:path` is kept as written. Null when
 *  the prompt is not an override. */
export function parseOverridePrompt(prompt: string, cwd: string | undefined): string[] | null {
  const m = /^\s*override\s*:\s*(\S[\s\S]*)$/i.exec(String(prompt ?? '').split(/\r?\n/)[0] ?? '');
  if (!m) return null;
  const raw = m[1]!.split(/[\s,]+/).map((f) => f.replace(/^[`'"]+|[`'".]+$/g, '')).filter(Boolean);
  const remote = (f: string): boolean => /^(?:[^@\s:/]+@)?[^@\s:/]{2,}:/.test(f);
  const local = absoluteClaimFiles(raw.filter((f) => !remote(f)), cwd ?? '').filter((f): f is string => typeof f === 'string');
  const files = [...local, ...raw.filter(remote)];
  return files.length ? files : null;
}

/** "now 2026-12-11 20:51 +02:00": this host's local clock, put in front of the model on every prompt (SessionStart fires
 *  once, and a Remote Control session lives for days), so it can pace itself and read due times without a shell call.
 *  Plain Date getters, not Intl. MEASURED 2026-12-11 (bun 1.4.2, Linux, cold process,
 *  Europe/Sofia): the first local-time read loads the tz data, 22-24 ms (Intl: 32-61 ms); later reads 0.05 ms. main() runs it
 *  while the worker answers /inject/context, so the whole hook, 20 alternating runs against a stub worker: answering in 50 ms
 *  p50 222.7 -> 225.5 ms, answering at once 165.2 -> 190.5 ms (a real recall embeds and searches first). No file is read. */
export const clockLine = (d: Date = new Date()): string => `now ${localStamp(d)}`;

export async function main(options: UserPromptSubmitOptions = {}): Promise<void> {
  let payload: UserPromptSubmitPayload = {};
  try {
    payload = await readStdinJson<UserPromptSubmitPayload>();
  } catch (err) {
    logHookError('UserPromptSubmit', err);
    return;
  }
  const prompt = payload.prompt ?? '';
  const timeoutMs = Number(process.env[ENV_HOOK_TIMEOUT_MS] ?? DEFAULT_HOOK_TIMEOUT_MS);

  // HOMEWORK CAPTURE: `idea: …` / `todo: …` / `later: …` typed mid-task is parked on the captain right here, before
  // the model spends a turn on it, and the model is told so in one line. The prompt still goes through (the user
  // may want a word back); recall is skipped — the prompt is not a question about the codebase.
  const homework = parseHomeworkPrompt(prompt);
  if (homework) {
    // Up to 6 s, not the 1.5 s envelope budget: the write queues behind the writer thread. Measured 2026-09-25
    // on a live threaded worker (505 writer RPCs): p50 12 ms, p95 0.9 s, 3.6% over 4.3 s, 2.8% over 6 s, 2.2%
    // stalled to the 10 s writer-RPC timeout. A native CLI kills the hook at 5 s, so there the wait is cut to
    // fit (homeworkWaitMs). A wait that runs out does not cancel the add: the writer still completes it.
    const filed = await workerFetch<{ item: HomeworkItem; open: number }>('/homework/add', { method: 'POST', body: { text: homework, by: payload.session_id ?? 'hook', project: resolveProjectId(payload.cwd) }, timeoutMs: homeworkWaitMs(options.hostTimeoutMs, performance.now()) });
    const line = filed.ok && filed.body ? homeworkFiledLine(filed.body.item) + ` (${filed.body.open} open)`
      : '📝 The worker did not confirm filing this as homework in time — it may still have landed: todo_list() shows; if it is not there, say "noted" and todo_add it yourself.';
    logWorkerFailure('UserPromptSubmit', '/homework/add', filed);
    if (options.structuredContextJson) writeStdout(JSON.stringify({ hookSpecificOutput: { hookEventName: options.contextEventName ?? 'UserPromptSubmit', additionalContext: line } }));
    else { writeStdout(line); writeStdout('\n\n'); }
    if (options.emitOriginalPrompt !== false) writeStdout(prompt);
    return;
  }

  // OVERRIDE (guard 2, 2026-09-30): the user lifts the work-board block on a file. Recorded on the board (the holder sees
  // it there), and the model is told in one line. Recall is skipped, as for homework.
  const overrideFiles = payload.session_id ? parseOverridePrompt(prompt, payload.cwd) : null;
  if (overrideFiles) {
    const r = await workerFetch<{ files: string[]; holders: string[] }>('/worknote/override', { method: 'POST', body: { session_id: payload.session_id, files: overrideFiles }, timeoutMs: 2_000 });
    logWorkerFailure('UserPromptSubmit', '/worknote/override', r);
    const line = r.ok && r.body
      ? `Override recorded for ${r.body.files.join(', ')} (30 min); ${r.body.holders.length ? `holder(s) ${r.body.holders.join(', ')} will see it on the work board` : 'no live holder'}.`
      : 'The worker did not confirm the override, so the work-board block still stands. Tell the user; they can retry.';
    if (options.structuredContextJson) writeStdout(JSON.stringify({ hookSpecificOutput: { hookEventName: options.contextEventName ?? 'UserPromptSubmit', additionalContext: line } }));
    else { writeStdout(line); writeStdout('\n\n'); }
    if (options.emitOriginalPrompt !== false) writeStdout(prompt);
    return;
  }

  // The clock is computed while the worker answers: its first local-time read loads the tz data (see clockLine).
  const pending = workerFetch<EnvelopePayload>('/inject/context', {
    method: 'POST',
    body: {
      prompt,
      top_k: 5,
      session_id: payload.session_id,
      project_id: resolveProjectId(payload.cwd),
      ...(payload.cwd ? { cwd: payload.cwd } : {}),
    },
    timeoutMs,
  });
  const clock = clockLine();
  const result = await pending;

  // A non-OK result means the memory envelope was dropped — log it (the prompt
  // still passes through bare below, so this stays fail-open). logWorkerFailure
  // no-ops on an OK result, so the normal "no hits" case (ok, no envelope) stays
  // quiet without an extra guard.
  logWorkerFailure('UserPromptSubmit', '/inject/context', result);

  // Fire-and-forget revival — but CONFIRM a real outage before the destructive
  // reclaim. A failed /inject/context does NOT mean the worker is dead: that
  // endpoint embeds the prompt to search, so a slow/flaky Voyage roundtrip makes
  // it time out while the worker is perfectly alive (and /health answers instantly
  // when the event loop is turning). Reclaiming on that single failure force-kills
  // a busy worker mid-embed → it restarts → the next prompt lands during startup →
  // reclaim again → thrash (field 2026-06-02: this cascade caused dozens of
  // restarts off one Voyage blip). So re-probe /health a couple of times first and
  // only reclaim if it stays unreachable — the same confirm-then-reclaim discipline
  // the watchdog uses. A live worker answers the first probe in ms, so the common case
  // adds ~nothing; a refused connection is confirmed in about a second; one that takes the
  // connection but stays silent gets up to 10 s, since a blocked event loop looks the same (#14). On Windows restartWorker force-kills the port owner first
  // (IgnoreNew makes a bare start a no-op against a zombie). The heal lock keeps
  // concurrent prompts from stampeding. Opt out with CAPTAIN_MEMO_DISABLE_SELF_HEAL=1.
  // …and never against a worker that is BOOTING or restarting onto a new version: it left a breadcrumb
  // saying the outage is deliberate, and a reclaim there hard-kills a worker seconds from healthy (on
  // win32 racing the updater's own relauncher for the port). Short-circuits after !result.ok, so the
  // normal path never touches the filesystem. The breadcrumb's TTL bounds this: a relaunch that never
  // lands stops shielding the worker within 2 minutes and the usual heal takes over.
  const transition = result.ok ? null : readTransition();
  if (transition) {
    // Log the NON-action too. The /inject/context failure above is already in hook.log; without this
    // line the reader sees repeated failures and no recovery attempt, and goes hunting the heal lock
    // or a broken service manager. TTL-bounded, so this can log a handful of times at most.
    logHookError('UserPromptSubmit', new Error(`worker is ${transition.phase} — skipping the reclaim`));
  }
  // A live `captain-memo vacuum` (#1628): the worker is down on purpose. This reclaim is what restarted it mid-vacuum
  // twice on 5 Dec 2026 (00:29:28 and 00:47:02 local), each into a "database is locked" crash loop. One plain line, no reclaim.
  const vacuum = result.ok || transition ? null : readVacuumLock();
  if (vacuum) logHookError('UserPromptSubmit', new Error(`${VACUUM_PAUSED_LINE} (pid ${vacuum.pid}) — skipping the reclaim`));
  // Nothing installed on this machine (#1752): no service to restart, as in SessionStart.
  if (!result.ok && process.env.CAPTAIN_MEMO_DISABLE_SELF_HEAL !== '1' && !transition && !vacuum && workerInstalled()) {
    try {
      const { acquireHealLock, releaseHealLock } = await import('../shared/worker-heal-lock.ts');
      if (acquireHealLock()) {
        try {
          const { probeWorkerState, confirmWorkerAlive } = await import('../shared/worker-health-probe.ts');
          const port = Number(process.env.CAPTAIN_MEMO_WORKER_PORT ?? DEFAULT_WORKER_PORT);
          // probeWorkerState, not probeHealthOnce: /health now answers 503 while the writer thread is stalled (>5 s
          // heartbeat), which is a busy worker, not a dead one (see its doc comment).
          // A native CLI kills this hook at 5 s, before a silent worker could be told from a zombie: there only a
          // refused connection is acted on, and a zombie is left to the next Claude Code prompt or session start.
          const reachable = options.hostTimeoutMs === undefined
            ? await confirmWorkerAlive(() => probeWorkerState(port))
            : await confirmWorkerAlive(async () => { const s = await probeWorkerState(port, 2500); return s === 'silent' ? 'alive' : s; });
          if (!reachable) {
            const { getServiceManager } = await import('../services/service-manager/index.ts');
            const { restartWorker } = await import('../shared/worker-control.ts');
            await restartWorker(getServiceManager(), 'captain-memo-worker', { port });
          }
        } finally {
          releaseHealLock();
        }
      }
    } catch (err) {
      logHookError('UserPromptSubmit', err);
    }
  }

  // One context, written once (structured mode must emit exactly one JSON object): the clock, then the envelope if any.
  const envelope = result.ok && result.body && result.body.envelope ? result.body.envelope : '';
  const context = envelope ? `${clock}\n${envelope}` : clock;
  if (options.structuredContextJson) {
    writeStdout(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: options.contextEventName ?? 'UserPromptSubmit',
        additionalContext: context,
      },
    }));
  } else {
    writeStdout(context);
    writeStdout('\n\n');
  }
  if (options.emitOriginalPrompt !== false) writeStdout(prompt);

  // OPT-IN git self-update (CAPTAIN_MEMO_AUTO_UPDATE=1). A session kept open for days never reaches SessionStart again,
  // so the check is also made here, after the envelope is out. It shares SessionStart's stamp and lock (hooks/auto-update.ts):
  // one check per interval across both hooks, and the same gates (clean tree, branch checked out, fast-forward only, newest
  // stable tag). Claude Code only: the native hosts kill this hook at 5 s, a check takes longer. A healthy worker only.
  // WHERE IT RUNS (#950): Claude Code's default for a UserPromptSubmit command hook is 30 s, not the 600 s of other events
  // (code.claude.com/docs/en/hooks); a hook that reaches it is cancelled with its output discarded (the memory envelope
  // included), and MEASURED 2026-10-21/22 on Claude Code 2.1.306 (claude -p): its whole descendant tree is killed with it, setsid
  // children too. An apply (merge + `bun install` 300 s + restart + 30 s for the new worker: 367.5 s of caps) cannot run in it. So
  // on Linux/macOS this hook only does the cheap due-check and spawns the pass as a DETACHED child (`UpdateApply`,
  // hooks/update-apply.ts), then exits; MEASURED the same days: a child started with its stdio redirected survives the hook's
  // exit and the end of `claude -p`. win32 keeps the pass in-line as before (startPromptUpdate says why).
  // COST: opted in with nothing due, one stat and one read of the stamp plus loading the module (+14 ms at the median from source,
  // 30 runs, 2026-10-01; +4.5 ms through the bundle, 2026-10-22, 20 runs). A due check adds a lock file, a spawn and an unref: +3.7 ms
  // at the median through the bundle (see startPromptUpdate), and the hook is gone before the child has finished.
  // Not opted in, the gate is one env read and nothing is loaded. The child's own cost is unchanged: a check that finds nothing
  // is `git fetch` plus `git ls-remote` (3.3 s and 3.1 s measured 2026-10-01, load 37), both held to 8 s, so a dead
  // origin costs the child 16 s and then backs off 2 h, 4 h, 6 h.
  if (result.ok && process.env.CAPTAIN_MEMO_AUTO_UPDATE === '1' && options.hostTimeoutMs === undefined) {
    try {
      const { startPromptUpdate } = await import('./auto-update.ts');
      await startPromptUpdate();
    } catch (err) {
      logHookError('UserPromptSubmit', err);
    }
  }
}

if (isMainModule(import.meta)) {
  try {
    await main();
  } catch (err) {
    logHookError('UserPromptSubmit', err);
    process.exit(0);
  }
}
