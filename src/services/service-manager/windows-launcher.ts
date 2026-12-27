// src/services/service-manager/windows-launcher.ts: how the worker's Scheduled Task starts bun without a console window.
//
// Until 1.0.3 the task ran scripts/hidden-launch.vbs. Windows without VBScript (Windows Sandbox today, Windows 11 by
// default from 2027) cannot run it: the worker never starts, and the only trace is the task's result 1. The task now runs
// hidden-launch.js through the same wscript.exe. An update does not touch the task, so the worker moves its own task over once
// it has been healthy for a while (switchWorkerLauncher).
import { copyFileSync, mkdirSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { windowsCliShimPath } from '../../shared/windows-shim.ts';
import { buildArgumentString, psSingleQuote, runPowerShell } from './windows-scheduled-task.ts';

export const WORKER_TASK = 'captain-memo-worker';

/** The copy the task runs. Outside the checkout, so that a checkout going back to a release without the file cannot leave
 *  the task pointing at nothing. `uninstall` removes the whole folder. */
export const windowsLauncherPath = (): string => join(dirname(windowsCliShimPath()), 'hidden-launch.js');

const oldArgs = (repoRoot: string): string[] => ['//nologo', '//B', join(repoRoot, 'scripts', 'hidden-launch.vbs')];
const newArgs = (launcher: string): string[] => ['//nologo', '//B', '//E:JScript', launcher];

/** The worker task's action. */
export const workerTaskExec = (launcher: string, bunPath: string): string[] => ['wscript.exe', ...newArgs(launcher), bunPath, 'src/worker/index.ts'];

/** Put the launcher at `dest` (written only when it differs) and return the path. Throws when it cannot. */
export function installLauncher(repoRoot: string, dest: string = windowsLauncherPath()): string {
  const src = join(repoRoot, 'scripts', 'hidden-launch.js');
  let same = false;
  try { same = readFileSync(dest).equals(readFileSync(src)); } catch { /* not there yet */ }
  if (!same) { mkdirSync(dirname(dest), { recursive: true }); copyFileSync(src, dest); }
  return dest;
}

/** What the worker task starts through: `js` = the new launcher; `vbs` = the old one, exactly as install wrote it, so it can be
 *  switched; `vbs-kept` = the old one in a task that is elevated or was changed by hand; `other` = anything else; `none` = no
 *  such task, or not readable; `switched` = it was `vbs` and is `js` now. */
export type LauncherState = 'js' | 'vbs' | 'vbs-kept' | 'other' | 'none' | 'switched';

/** PowerShell that prints the LauncherState of `task`, and with `doSwitch` moves a `vbs` task to `launcher`. Only the start of
 *  the action's argument string is replaced, through the Task Scheduler's COM interface: everything else in the task stays,
 *  and no path goes through a console code page (`schtasks /Query /XML` damages non-ASCII ones). The checkout's own path is
 *  part of what must match, so a worker started from a second checkout never touches this task. */
export function buildLauncherCommand(task: string, repoRoot: string, launcher: string, doSwitch: boolean): string {
  const prefix = (args: string[]): string => psSingleQuote(buildArgumentString(['', ...args]) + ' ');
  return [
    `$ErrorActionPreference='Stop'`,
    `$old=${prefix(oldArgs(repoRoot))}; $new=${prefix(newArgs(launcher))}; $ic=[StringComparison]::OrdinalIgnoreCase`,
    `try { $s=New-Object -ComObject Schedule.Service; $s.Connect(); $f=$s.GetFolder('\\'); $d=$f.GetTask(${psSingleQuote(task)}).Definition } catch { 'none'; exit 0 }`,
    `if ($d.Actions.Count -ne 1 -or $d.Actions.Item(1).Type -ne 0) { 'other'; exit 0 }`,
    `$a=$d.Actions.Item(1); $arg=[string]$a.Arguments`,
    `if ($arg.StartsWith($new,$ic)) { 'js'; exit 0 }`,
    `if ($arg.IndexOf('hidden-launch.vbs',$ic) -lt 0) { 'other'; exit 0 }`,
    // LogonType 3 = interactive token, RunLevel 0 = no elevation: the per-user task that install writes.
    `if (-not $arg.StartsWith($old,$ic) -or $a.Path -ne 'wscript.exe' -or $d.Principal.LogonType -ne 3 -or $d.Principal.RunLevel -ne 0) { 'vbs-kept'; exit 0 }`,
    ...(doSwitch ? [
      `$a.Arguments=$new+$arg.Substring($old.Length)`,
      `$null=$f.RegisterTaskDefinition(${psSingleQuote(task)},$d,4,$null,$null,3)`,   // 4 = update an existing task
      `'switched'`,
    ] : [`'vbs'`]),
  ].join('\n');
}

type RunPs = typeof runPowerShell;

async function launcherState(cmd: string, run: RunPs): Promise<LauncherState> {
  const r = await run(cmd);
  const out = r.stdout.trim();
  if (r.exitCode !== 0 || !out) throw new Error(`worker task: PowerShell exit ${r.exitCode}: ${(r.stderr.trim() || out || 'no output').slice(0, 300)}`);
  return out as LauncherState;
}

export const readWorkerLauncher = (repoRoot: string, run: RunPs = runPowerShell): Promise<LauncherState> =>
  launcherState(buildLauncherCommand(WORKER_TASK, repoRoot, windowsLauncherPath(), false), run);

/** Does the launcher work on THIS machine: does it start a program and pass its exit code on? */
async function launcherWorks(launcher: string): Promise<boolean> {
  const p = Bun.spawn(['wscript.exe', ...newArgs(launcher), 'cmd.exe', '/c', 'exit', '7'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', env: { ...process.env }, windowsHide: true, timeout: 30_000 });
  return (await p.exited) === 7;
}

/** Move this checkout's worker task from the VBScript launcher to the new one. The running worker is not touched: the next
 *  start uses the new launcher. The launcher is tried first, so a machine that blocks JScript keeps the task it has. */
export async function switchWorkerLauncher(repoRoot: string, deps: { run?: RunPs; install?: (r: string) => string; works?: (l: string) => Promise<boolean> } = {}): Promise<LauncherState> {
  const run = deps.run ?? runPowerShell;
  const before = await readWorkerLauncher(repoRoot, run);
  if (before !== 'vbs') return before;
  const launcher = (deps.install ?? installLauncher)(repoRoot);
  if (!await (deps.works ?? launcherWorks)(launcher)) throw new Error('hidden-launch.js does not run on this machine; the task keeps its VBScript launcher');
  return launcherState(buildLauncherCommand(WORKER_TASK, repoRoot, launcher, true), run);
}

/** In the running worker: after 10 healthy minutes, move its task over (one PowerShell call, then done; a worker that is not
 *  healthy yet is asked again 10 minutes later). Nothing here may disturb the worker: every failure is one log line. */
export function scheduleLauncherSwitch(repoRoot: string, healthy: () => Promise<boolean>, deps: { change?: typeof switchWorkerLauncher; everyMs?: number } = {}): ReturnType<typeof setInterval> {
  let busy = false;
  const timer = setInterval(() => { void (async () => {
    if (busy) return;
    busy = true;
    try {
      if (!await healthy()) return;
      clearInterval(timer);
      const r = await (deps.change ?? switchWorkerLauncher)(repoRoot);
      if (r === 'switched') console.log('[worker] launcher: the task now starts the worker without VBScript (from the next start)');
      else if (r === 'vbs-kept') console.error('[worker] launcher: the task still needs VBScript and was changed by hand or runs elevated, so it is left alone; see `captain-memo doctor`');
    } catch (e) { console.error('[worker] launcher: not switched: ' + (e as Error).message); }
    finally { busy = false; }
  })(); }, deps.everyMs ?? 10 * 60_000);
  timer.unref?.();
  return timer;
}

/** The worker task's state and last result, or null when they cannot be read. */
export async function readWorkerTaskResult(run: RunPs = runPowerShell): Promise<{ state: string; result: number } | null> {
  try {
    const r = await run(`$ErrorActionPreference='Stop'; "$((Get-ScheduledTask -TaskName ${WORKER_TASK}).State) $((Get-ScheduledTaskInfo -TaskName ${WORKER_TASK}).LastTaskResult)"`);
    const m = /^(\w+) (\d+)$/.exec(r.stdout.trim());
    return r.exitCode === 0 && m ? { state: m[1]!, result: Number(m[2]) } : null;
  } catch { return null; }
}

/** After install started the task: wait until the worker answers, or until its task has ENDED. Nothing answers and the task is
 *  not running at three looks in a row = it did not start (one look can fall between two states). A worker that is up but still
 *  indexing, or a task that cannot be read, is never called a failure. */
export async function waitForWorker(d: {
  probe: () => Promise<'healthy' | 'starting' | 'down'>; task?: typeof readWorkerTaskResult; sleep?: (ms: number) => Promise<void>; now?: () => number; timeoutMs?: number;
}): Promise<{ kind: 'healthy' } | { kind: 'starting' } | { kind: 'no-answer' } | { kind: 'ended'; result: number }> {
  const now = d.now ?? Date.now;
  const end = now() + (d.timeoutMs ?? 60_000);
  for (let ended = 0; ;) {
    const p = await d.probe();
    if (p === 'healthy') return { kind: p };
    const t = p === 'down' ? await (d.task ?? readWorkerTaskResult)() : null;
    ended = t && (t.state === 'Ready' || t.state === 'Disabled') ? ended + 1 : 0;
    if (t && ended >= 3) return { kind: 'ended', result: t.result };
    if (now() >= end) return { kind: p === 'starting' ? 'starting' : 'no-answer' };
    await (d.sleep ?? Bun.sleep)(1_000);
  }
}
