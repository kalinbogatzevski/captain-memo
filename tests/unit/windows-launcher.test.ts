// The Windows worker's launcher. The Task Scheduler itself exists only on Windows: there the switch is checked by hand on a
// throwaway task; here, the command that is built, the decisions around it, and the wiring.
import { test, expect, afterAll } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildLauncherCommand, installLauncher, scheduleLauncherSwitch, switchWorkerLauncher, waitForWorker, workerTaskExec } from '../../src/services/service-manager/windows-launcher.ts';
import { buildTaskXml } from '../../src/services/service-manager/windows-scheduled-task.ts';
import { launcherCheck } from '../../src/cli/commands/doctor.ts';

const REPO = join(import.meta.dir, '../..');
const root = mkdtempSync(join(tmpdir(), 'cm-launcher-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const answers = (...out: string[]) => { const seen: string[] = []; return { seen, run: async (c: string) => { seen.push(c); return { exitCode: 0, stdout: out.shift() + '\r\n', stderr: '' }; } }; };

test('the task starts bun through wscript and JScript, paths with a space quoted', () => {
  const xml = buildTaskXml({ name: 'w', description: 'x', exec: workerTaskExec('C:\\Users\\Иван П\\bin\\hidden-launch.js', 'C:\\b\\bun.exe'), workingDir: 'C:\\cm', autostart: true, restartOnFailure: true, logDir: 'C:\\l' });
  expect(xml).toContain('<Command>wscript.exe</Command>');
  expect(xml).toContain('<Arguments>//nologo //B //E:JScript &quot;C:\\Users\\Иван П\\bin\\hidden-launch.js&quot; C:\\b\\bun.exe src/worker/index.ts</Arguments>');
});

test('the launcher is ASCII, and hands on every argument, hidden, waiting, with the exit code', () => {
  const src = readFileSync(join(REPO, 'scripts/hidden-launch.js'), 'utf-8');
  expect(/^[\x00-\x7f]*$/.test(src)).toBe(true);
  const argv = ['C:\\a b\\bun.exe', 'src/worker/index.ts'];
  let ran: unknown[] = []; let quit: unknown;
  class ActiveXObject { Run(...a: unknown[]) { ran = a; return 7; } }
  new Function('ActiveXObject', 'WScript', src)(ActiveXObject, { Arguments: { length: argv.length, Item: (i: number) => argv[i] }, Quit: (c: unknown) => { quit = c; } });
  expect(ran).toEqual(['"C:\\a b\\bun.exe" src/worker/index.ts', 0, true]);
  expect(quit).toBe(7);
});

test('installLauncher copies the file, repairs a changed one and leaves an equal one alone', () => {
  const dest = join(root, 'bin', 'hidden-launch.js');
  expect(installLauncher(REPO, dest)).toBe(dest);
  const want = readFileSync(join(REPO, 'scripts/hidden-launch.js'), 'utf-8');
  expect(readFileSync(dest, 'utf-8')).toBe(want);
  utimesSync(dest, 1000, 1000);
  installLauncher(REPO, dest);
  expect(statSync(dest).mtimeMs).toBe(1_000_000);
  writeFileSync(dest, 'old');
  installLauncher(REPO, dest);
  expect(readFileSync(dest, 'utf-8')).toBe(want);
});

test('only the switch command changes a task, and only one started from THIS checkout; quotes in a path cannot break out', () => {
  const look = buildLauncherCommand('w', "/o'k", 'L.js', false);
  const change = buildLauncherCommand('w', "/o'k", 'L.js', true);
  expect(look).not.toContain('RegisterTaskDefinition');
  expect(change).toContain("RegisterTaskDefinition('w',$d,4,$null,$null,3)");
  expect(change).toContain(`$old='//nologo //B ${join("/o''k", 'scripts', 'hidden-launch.vbs')} '`);
  expect(change).toContain("$new='//nologo //B //E:JScript L.js '");
});

test('switchWorkerLauncher: only a plain old task is changed, and only where the new launcher runs', async () => {
  for (const s of ['js', 'vbs-kept', 'other', 'none']) {
    const a = answers(s);
    expect(await switchWorkerLauncher('/r', { run: a.run, install: () => { throw new Error('must not install'); } })).toBe(s as 'js');
    expect(a.seen).toHaveLength(1);
  }
  const good = answers('vbs', 'switched');
  expect(await switchWorkerLauncher('/r', { run: good.run, install: () => 'L.js', works: async () => true })).toBe('switched');
  expect(good.seen[0]).not.toContain('RegisterTaskDefinition');
  expect(good.seen[1]).toContain('RegisterTaskDefinition');
  const blocked = answers('vbs', 'switched');
  await expect(switchWorkerLauncher('/r', { run: blocked.run, install: () => 'L.js', works: async () => false })).rejects.toThrow('keeps its VBScript launcher');
  expect(blocked.seen).toHaveLength(1);
  await expect(switchWorkerLauncher('/r', { run: async () => ({ exitCode: 1, stdout: '', stderr: 'Access is denied' }) })).rejects.toThrow('Access is denied');
});

test('the running worker switches once, and not before it is healthy', async () => {
  const seen: string[] = [];
  const health = [false, true, true];
  const t = scheduleLauncherSwitch('/r', async () => { seen.push('health'); return health.shift() ?? true; }, { everyMs: 5, change: async (r) => { seen.push('switch ' + r); return 'js'; } });
  for (let i = 0; i < 200 && seen.length < 3; i++) await Bun.sleep(5);
  await Bun.sleep(30);
  clearInterval(t);
  expect(seen).toEqual(['health', 'health', 'switch /r']);
});

test('waitForWorker: an ended task is a failure with its result; a slow, indexing or unreadable one is not', async () => {
  let clock = 0;
  const base = { sleep: async (ms: number) => { clock += ms; }, now: () => clock, timeoutMs: 10_000 };
  const seq = <A>(xs: A[]) => async () => (xs.length > 1 ? xs.shift()! : xs[0]!);
  const ready = { state: 'Ready', result: 1 }, running = { state: 'Running', result: 267009 };
  expect(await waitForWorker({ ...base, probe: seq(['down']), task: seq([ready]) })).toEqual({ kind: 'ended', result: 1 });
  expect(await waitForWorker({ ...base, probe: seq(['down', 'down', 'healthy'] as const as ('down' | 'healthy')[]), task: seq([ready, running]) })).toEqual({ kind: 'healthy' });
  clock = 0;
  expect(await waitForWorker({ ...base, probe: seq(['down']), task: seq([running]) })).toEqual({ kind: 'no-answer' });
  clock = 0;
  expect(await waitForWorker({ ...base, probe: seq(['down']), task: async () => null })).toEqual({ kind: 'no-answer' });
  clock = 0;
  expect(await waitForWorker({ ...base, probe: seq(['starting']), task: seq([ready]) })).toEqual({ kind: 'starting' });
});

test('doctor: old task WARN, new one PASS, new one without its file FAIL, anything else silent', () => {
  expect(launcherCheck('js', true, 'L')?.status).toBe('PASS');
  expect(launcherCheck('js', false, 'L')?.status).toBe('FAIL');
  expect(launcherCheck('vbs', true, 'L')?.status).toBe('WARN');
  expect(launcherCheck('vbs-kept', true, 'L')?.status).toBe('WARN');
  expect(launcherCheck('other', true, 'L')).toBeNull();
  expect(launcherCheck('none', true, 'L')).toBeNull();
});

test('wiring: install uses the launcher copy and the wait; the worker schedules the switch on Windows', () => {
  const inst = readFileSync(join(REPO, 'src/cli/commands/install.ts'), 'utf-8');
  expect(inst).toContain('exec: workerTaskExec(launcher, bunPath)');
  expect(inst).toMatch(/workerTaskFailure = `the worker did not start/);
  expect(inst).not.toContain('hidden-launch.vbs');
  const w = readFileSync(join(REPO, 'src/worker/index.ts'), 'utf-8');
  expect(w).toContain("scheduleLauncherSwitch(join(import.meta.dir, '../..')");
});
