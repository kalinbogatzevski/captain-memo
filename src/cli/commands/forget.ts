// `captain-memo forget <doc_id|path>` — the other half of `remember`; and, for what the capture hooks recorded,
// `forget --last <N>m|<N>h` / `--today` (a time window) and `forget observation:<doc_id>` (one search hit).
//
// Deleting the .md by hand de-indexes it only while the worker is running and the folder is watched. A file
// removed while the worker was stopped, or from a folder created after the worker started, keeps its document,
// chunks and vectors in the index and keeps answering searches, with no file behind it. This is the supported
// way to remove one in every case, and it takes the index down first and the file second.
//
// DESTRUCTIVE and not undoable — there is no tombstone and no trash. So it CONFIRMS by default and
// prints exactly what it is about to remove; --yes is for scripts that already know.
//
// A window or an observation removes what Captain Memo recorded: the observations, the themes built from them and the queued
// turns that still hold raw text. The AI tools' own session transcript files are NOT touched (they are not ours to delete).

import { createInterface } from 'readline';
import { workerPost } from '../client.ts';
import { forgetWindowError, type ForgetCounts } from '../../worker/forget-window.ts';

export interface ForgetArgs {
  target: string;          // doc_id (`memory:reference_foo`, or `observation:...` for one observation) or an absolute path; '' for a window
  byPath: boolean;         // target is a path, not a doc_id
  window?: { since: number; until: number };   // --last / --today: epoch seconds, the event time of what to forget
  dryRun: boolean;
  yes: boolean;
}

class ForgetArgError extends Error {}

interface ForgetResult {
  ok?: boolean;
  dry_run?: boolean;
  path?: string;
  chunks?: number;
  file_exists?: boolean;
  file_removed?: boolean;
  warning?: string;
}

type ObservationForgetResult = ForgetCounts & { ok?: boolean; dry_run?: boolean; scope?: 'window' | 'observation' };

/** "30m", "2h": minutes or hours, as seconds. */
function parseSpan(v: string | undefined): number {
  const m = /^(\d{1,5})([mh])$/.exec(v ?? '');
  if (!m || Number(m[1]) === 0) throw new ForgetArgError(`--last needs a span like 30m or 2h (got "${v ?? ''}")`);
  return Number(m[1]) * (m[2] === 'h' ? 3600 : 60);
}

/** Pure flag parser — no I/O, so it unit-tests in isolation (cf. parseRememberArgs). */
export function parseForgetArgs(args: string[], nowMs: number = Date.now()): ForgetArgs {
  let target: string | undefined;
  let spanSec: number | undefined;
  let today = false;
  let byPath = false;
  let dryRun = false;
  let yes = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    switch (arg) {
      case '--dry-run': dryRun = true; break;
      case '--yes': case '-y': yes = true; break;
      case '--path': byPath = true; break;
      case '--today': today = true; break;
      case '--last': spanSec = parseSpan(args[++i]); break;
      default:
        if (arg.startsWith('-')) throw new ForgetArgError(`unknown flag: ${arg}`);
        if (target !== undefined) {
          throw new ForgetArgError(`only one target at a time (got "${target}" and "${arg}")`);
        }
        target = arg;
    }
  }

  if (spanSec !== undefined || today) {
    if (spanSec !== undefined && today) throw new ForgetArgError('--last and --today are two windows: pick one');
    if (target !== undefined || byPath) throw new ForgetArgError('a time window and a doc_id or path are two different things: pick one');
    const nowSec = Math.floor(nowMs / 1000);
    // Local midnight, as the machine's own clock reads it.
    const midnight = new Date(nowMs); midnight.setHours(0, 0, 0, 0);
    const since = today ? Math.floor(midnight.getTime() / 1000) : nowSec - spanSec!;
    const bad = forgetWindowError(since, nowSec, nowSec);
    if (bad) throw new ForgetArgError(bad);
    return { target: '', byPath: false, window: { since, until: nowSec }, dryRun, yes };
  }
  if (target === undefined) throw new ForgetArgError('a doc_id or path, or --last <N>m|<N>h, or --today is required');
  // An absolute path passed without --path is a slip worth catching: it would be looked up as a
  // doc_id, miss, and report "not found" about a file that plainly exists.
  if (!byPath && (target.startsWith('/') || /^[A-Za-z]:[\\/]/.test(target))) byPath = true;
  return { target, byPath, dryRun, yes };
}

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>((resolve) => rl.question(question, resolve));
    return answer.trim().toLowerCase() === 'y';
  } finally { rl.close(); }
}

export async function forgetCommand(args: string[]): Promise<number> {
  let parsed: ForgetArgs;
  try {
    parsed = parseForgetArgs(args);
  } catch (err) {
    console.error(`forget: ${err instanceof Error ? err.message : String(err)}`);
    console.error('usage: captain-memo forget <doc_id|path> [--path] [--dry-run] [--yes]');
    console.error('       captain-memo forget --last <N>m|<N>h | --today [--dry-run] [--yes]');
    console.error('       captain-memo forget observation:<doc_id> [--dry-run] [--yes]');
    return 1;
  }

  if (parsed.window || parsed.target.startsWith('observation:')) return forgetObservations(parsed);

  const payload = parsed.byPath ? { path: parsed.target } : { doc_id: parsed.target };

  // Always look before deleting — the preview doubles as the existence check, so a typo reports
  // "not found" without anything having happened.
  let preview: ForgetResult;
  try {
    preview = await workerPost('/forget', { ...payload, dry_run: true }) as ForgetResult;
  } catch (err) {
    console.error(`forget failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  console.log(`  path:   ${preview.path}`);
  console.log(`  chunks: ${preview.chunks}`);
  console.log(`  file:   ${preview.file_exists ? 'present (will be deleted)' : 'already gone'}`);

  if (parsed.dryRun) {
    console.log('Dry run — nothing removed.');
    return 0;
  }

  if (!parsed.yes && !await confirm('Delete this memory permanently? [y/N] ')) {
    console.log('Aborted — nothing removed.');
    return 0;
  }

  let result: ForgetResult;
  try {
    result = await workerPost('/forget', payload) as ForgetResult;
  } catch (err) {
    console.error(`forget failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  if (!result.ok) {
    console.error('forget failed: the worker did not confirm the delete');
    return 1;
  }
  console.log(`Forgotten: ${result.path} (${result.chunks} chunk(s))`);
  if (result.warning) console.warn(`  warning: ${result.warning}`);
  return 0;
}

/** A time window or one observation: what Captain Memo recorded, not a memory file. Same shape as the memory path: look, then confirm, then do. */
async function forgetObservations(parsed: ForgetArgs): Promise<number> {
  const payload = parsed.window ? { since: parsed.window.since, until: parsed.window.until } : { doc_id: parsed.target };
  let preview: ObservationForgetResult;
  try {
    preview = await workerPost('/forget', { ...payload, dry_run: true }) as ObservationForgetResult;
  } catch (err) {
    console.error(`forget failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const show = (r: ForgetCounts, lead: string) => {
    console.log(`${lead} ${r.observations} observation(s), ${r.themes} theme(s) built from them, ${r.queued} queued turn(s)`);
  };
  if (parsed.window) {
    const fmt = (s: number) => new Date(s * 1000).toLocaleString();
    console.log(`  window: ${fmt(parsed.window.since)} to ${fmt(parsed.window.until)}`);
  }
  show(preview, '  would remove:');
  console.log("  The AI tools' own session transcript files are not touched.");

  if (parsed.dryRun) {
    console.log('Dry run — nothing removed.');
    return 0;
  }
  if (preview.observations + preview.themes + preview.queued === 0) {
    console.log('Nothing recorded there — nothing removed.');
    return 0;
  }
  if (!parsed.yes && !await confirm('Delete these permanently? [y/N] ')) {
    console.log('Aborted — nothing removed.');
    return 0;
  }

  let result: ObservationForgetResult;
  try {
    result = await workerPost('/forget', payload) as ObservationForgetResult;
  } catch (err) {
    console.error(`forget failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  if (!result.ok) {
    console.error('forget failed: the worker did not confirm the delete');
    return 1;
  }
  show(result, 'Forgotten:');
  console.log('  Search stops showing them at once; their index entries are cleared in the background.');
  return 0;
}
