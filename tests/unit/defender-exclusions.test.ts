// #205: advise Windows users to keep Microsoft Defender's real-time scanning out of Captain Memo's folders. Everything here runs
// on injected cmdlet output and a fake PowerShell runner: no real powershell, and nothing Windows-only is executed.
import { test, expect, spyOn } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  applyDefenderExclusions, defenderAddCommand, defenderExplanation, defenderTargets, defenderVerdict, isCovered,
  parseDefenderOutput, readDefenderExclusions, type DefenderRead,
} from '../../src/shared/defender-exclusions.ts';
import { defenderCheck, defenderRow } from '../../src/cli/commands/doctor.ts';
import { offerDefenderExclusions } from '../../src/cli/commands/install.ts';

const DATA = 'C:\\Users\\kalin\\.captain-memo';
const BUN = 'C:\\Users\\kalin\\.bun';
const CLONE = 'C:\\src\\captain-memo';
const TARGETS = [DATA, BUN, CLONE];

const admin = (...entries: string[]): DefenderRead => ({ ok: true, admin: true, entries });
const normalUser = (...entries: string[]): DefenderRead => ({ ok: true, admin: false, entries });

// ── path coverage ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('isCovered: exact, parent folder, case, slashes and trailing slashes; a sibling that merely shares a prefix is not covered', () => {
  expect(isCovered(CLONE, ['C:\\src\\captain-memo'])).toBe(true);
  expect(isCovered(CLONE, ['c:\\SRC\\Captain-Memo\\'])).toBe(true);
  expect(isCovered(CLONE, ['C:/src/captain-memo/'])).toBe(true);
  expect(isCovered(CLONE, ['C:\\src'])).toBe(true);                      // a parent covers the clone
  expect(isCovered(CLONE, ['C:\\'])).toBe(true);                         // so does the drive root
  expect(isCovered(CLONE, ['C:\\src\\captain'])).toBe(false);            // a name prefix is not a parent
  expect(isCovered('C:\\src\\captain-memory', ['C:\\src\\captain-memo'])).toBe(false);
  expect(isCovered(CLONE, ['C:\\src\\captain-memo\\node_modules'])).toBe(false);   // a child does not cover its parent
  expect(isCovered(CLONE, ['D:\\src'])).toBe(false);
  expect(isCovered(CLONE, ['', '   '])).toBe(false);
  expect(isCovered(CLONE, [])).toBe(false);
});

// ── which folders ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('defenderTargets: the data dir in use, then bun\'s install root (BUN_INSTALL, else ~/.bun), then the checkout; duplicates dropped', () => {
  const home = 'C:\\Users\\kalin';
  const exe = `${BUN}\\bin\\bun.exe`;
  expect(defenderTargets({ dataDir: DATA, repoRoot: CLONE, env: {}, home, execPath: exe })).toEqual([DATA, BUN, CLONE]);
  expect(defenderTargets({ dataDir: 'D:\\cm-data', repoRoot: CLONE, env: { BUN_INSTALL: 'D:\\tools\\.bun' }, home, execPath: 'D:\\tools\\.bun\\bin\\bun.exe' }))
    .toEqual(['D:\\cm-data', 'D:\\tools\\.bun', CLONE]);
  expect(defenderTargets({ dataDir: DATA, repoRoot: 'c:\\users\\KALIN\\.captain-memo\\', env: {}, home, execPath: exe })).toEqual([DATA, BUN]);
});

test('defenderTargets: a bun placed elsewhere (<root>\\bin\\bun.exe, no BUN_INSTALL) adds its root; a bun outside a bin folder adds nothing', () => {
  const home = 'C:\\Users\\kalin';
  expect(defenderTargets({ dataDir: DATA, repoRoot: CLONE, env: {}, home, execPath: 'D:/tools/bun/bin/bun.exe' })).toEqual([DATA, BUN, 'D:\\tools\\bun', CLONE]);
  expect(defenderTargets({ dataDir: DATA, repoRoot: CLONE, env: {}, home, execPath: 'C:\\Users\\kalin\\scoop\\apps\\bun\\current\\bun.exe' })).toEqual([DATA, BUN, CLONE]);
});

// ── parsing what PowerShell printed ────────────────────────────────────────────────────────────────────────────────────────────

test('parseDefenderOutput: tagged lines, CRLF, a UTF-8 BOM, stray lines ignored, blank entries dropped', () => {
  const out = '\uFEFFADMIN=True\r\nWARNING: something\r\nPATH=C:\\src\r\nPATH=\r\nPATH=C:\\Users\\kalin\\.bun\r\n';
  expect(parseDefenderOutput({ status: 0, stdout: out })).toEqual({ ok: true, admin: true, entries: ['C:\\src', 'C:\\Users\\kalin\\.bun'] });
  expect(parseDefenderOutput({ status: 0, stdout: 'ADMIN=False\n' })).toEqual({ ok: true, admin: false, entries: [] });
});

test('parseDefenderOutput: a missing cmdlet, a timeout, no powershell and garbage are all "unavailable", with the reason', () => {
  const a = parseDefenderOutput({ status: 1, stdout: '', stderr: 'Get-MpPreference : The term is not recognized\r\n' });
  expect(a.ok).toBe(false);
  expect(!a.ok && a.why).toContain('not recognized');
  const t = parseDefenderOutput({ status: null, error: Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), { code: 'ETIMEDOUT' }) });
  expect(!t.ok && t.why).toBe('PowerShell did not answer in time');
  const e = parseDefenderOutput({ status: null, error: Object.assign(new Error('spawn powershell.exe ENOENT'), { code: 'ENOENT' }) });
  expect(!e.ok && e.why).toContain('could not start PowerShell');
  expect(parseDefenderOutput({ status: 0, stdout: 'hello' }).ok).toBe(false);
  expect(parseDefenderOutput({ status: 2, stdout: '' }).ok).toBe(false);
});

// ── the verdict ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('verdict: every folder listed (or under a listed folder) is covered, whoever read the list', () => {
  expect(defenderVerdict(admin(DATA, BUN, CLONE), TARGETS)).toEqual({ kind: 'covered' });
  expect(defenderVerdict(admin('C:\\Users\\KALIN', 'C:\\SRC\\'), TARGETS)).toEqual({ kind: 'covered' });
  expect(defenderVerdict(normalUser('c:\\users\\kalin', 'c:\\src'), TARGETS)).toEqual({ kind: 'covered' });   // listed entries are proof
});

test('verdict: "not excluded" only from a fully readable list', () => {
  expect(defenderVerdict(admin('C:\\Windows'), TARGETS)).toEqual({ kind: 'missing', missing: TARGETS });
  expect(defenderVerdict(admin('C:\\Windows'), TARGETS).kind).toBe('missing');
  expect(defenderVerdict(admin(DATA, BUN), TARGETS)).toEqual({ kind: 'missing', missing: [CLONE] });
});

test('verdict: without admin the answer is "cannot tell", never "not excluded" (empty list, the N/A marker, a partial list)', () => {
  expect(defenderVerdict(normalUser(), TARGETS)).toEqual({ kind: 'unknown', uncovered: TARGETS });
  expect(defenderVerdict(normalUser('N/A: Must be an administrator to view exclusions'), TARGETS)).toEqual({ kind: 'unknown', uncovered: TARGETS });
  expect(defenderVerdict(normalUser(DATA), TARGETS)).toEqual({ kind: 'unknown', uncovered: [BUN, CLONE] });
  // the marker wins even if the shell claims to be elevated
  expect(defenderVerdict(admin('N/A: Must be an administrator to view exclusions'), TARGETS).kind).toBe('unknown');
});

test('verdict: an elevated shell that sees an EMPTY list cannot tell (HideExclusionsFromLocalAdmins looks the same as no exclusions)', () => {
  expect(defenderVerdict(admin(), TARGETS)).toEqual({ kind: 'unknown', uncovered: TARGETS });
});

test('verdict: an entry we cannot resolve (%VAR%, wildcard) means "cannot tell" rather than "missing"', () => {
  expect(defenderVerdict(admin('%USERPROFILE%\\.bun'), TARGETS).kind).toBe('unknown');
  expect(defenderVerdict(admin('C:\\Users\\*\\.captain-memo'), TARGETS).kind).toBe('unknown');
  expect(defenderVerdict(admin('C:\\Users\\*\\.captain-memo', DATA, BUN, CLONE), TARGETS).kind).toBe('covered');
});

test('#1760: Defender not the active antivirus (Not running, Passive, EDR block) is "inactive"; Normal or no mode reads the list', () => {
  const out = 'ADMIN=True\r\nMODE=Not running\r\n';
  const r = parseDefenderOutput({ status: 0, stdout: out });
  expect(r).toEqual({ ok: true, admin: true, entries: [], mode: 'Not running' });
  expect(defenderVerdict(r, TARGETS)).toEqual({ kind: 'inactive', mode: 'Not running' });
  expect(defenderVerdict({ ok: true, admin: true, entries: [], mode: 'Passive Mode' }, TARGETS).kind).toBe('inactive');
  expect(defenderVerdict({ ok: true, admin: true, entries: [], mode: 'EDR Block Mode' }, TARGETS).kind).toBe('inactive');
  expect(defenderVerdict({ ok: true, admin: true, entries: ['C:\\Windows'], mode: 'Normal' }, TARGETS).kind).toBe('missing');
  expect(parseDefenderOutput({ status: 0, stdout: 'ADMIN=True\nMODE=\n' })).toEqual({ ok: true, admin: true, entries: [] });
  const row = defenderCheck(r, TARGETS);
  expect(row.status).toBe('INFO');
  expect(row.detail).toContain('not the active antivirus');
  expect(row.remedy).toBeUndefined();                                             // no Add-MpPreference advice on a Bitdefender box
  expect(offerDefenderExclusions({ read: r, targets: TARGETS, nonInteractive: false, confirm: () => { throw new Error('asked'); }, apply: () => true })).toBe('skipped');
});

test('verdict: Defender missing or the cmdlet failing is "unavailable"', () => {
  expect(defenderVerdict({ ok: false, why: 'x' }, TARGETS)).toEqual({ kind: 'unavailable', why: 'x' });
});

// ── the command ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('the fix line names the real folders and only folders: never a process, never bun.exe', () => {
  const line = defenderAddCommand(TARGETS);
  expect(line).toBe(`Add-MpPreference -ExclusionPath '${DATA}','${BUN}','${CLONE}'`);
  expect(line).not.toMatch(/ExclusionProcess|ExclusionExtension|bun\.exe|\$env:/i);
  expect(defenderAddCommand(["C:\\Users\\O'Brien\\.captain-memo"])).toBe("Add-MpPreference -ExclusionPath 'C:\\Users\\O''Brien\\.captain-memo'");
  const text = defenderExplanation(TARGETS);
  expect(text).toContain(DATA);
  expect(text).toMatch(/Administrator/);
  expect(text).toMatch(/default is no/);
  expect(text).not.toMatch(/ExclusionProcess|bun\.exe/);
});

// ── talking to PowerShell, with a fake runner ──────────────────────────────────────────────────────────────────────────────────

test('readDefenderExclusions runs one bounded Get-MpPreference script and parses its answer; a throwing runner is "unavailable"', () => {
  const seen: { script: string; timeoutMs: number }[] = [];
  const r = readDefenderExclusions((script, timeoutMs) => { seen.push({ script, timeoutMs }); return { status: 0, stdout: 'ADMIN=False\nPATH=C:\\src\n' }; });
  expect(r).toEqual({ ok: true, admin: false, entries: ['C:\\src'] });
  expect(seen).toHaveLength(1);
  expect(seen[0]!.script).toContain('Get-MpPreference');
  expect(seen[0]!.script).toContain('UTF8Encoding');
  expect(seen[0]!.script).not.toMatch(/Add-MpPreference|RunAs/i);                 // reading never changes anything, never elevates
  expect(seen[0]!.timeoutMs).toBeLessThanOrEqual(10_000);
  const boom = readDefenderExclusions(() => { throw new Error('no shell'); });
  expect(boom).toEqual({ ok: false, why: 'no shell' });
});

test('applyDefenderExclusions sends exactly the fix line, and reports success only on exit 0', () => {
  const sent: string[] = [];
  expect(applyDefenderExclusions(TARGETS, (script) => { sent.push(script); return { status: 0 }; })).toBe(true);
  expect(sent).toEqual([defenderAddCommand(TARGETS)]);
  expect(applyDefenderExclusions(TARGETS, () => ({ status: 1 }))).toBe(false);
  expect(applyDefenderExclusions(TARGETS, () => ({ status: null, error: new Error('x') }))).toBe(false);
  expect(applyDefenderExclusions(TARGETS, () => { throw new Error('x'); })).toBe(false);
});

// ── the doctor row ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('doctor row: PASS when covered; INFO with the admin line otherwise (also when Defender could not be read); never WARN or FAIL', () => {
  const line = defenderAddCommand(TARGETS);
  const covered = defenderCheck(admin(...TARGETS), TARGETS);
  expect(covered.status).toBe('PASS');
  expect(covered.detail).toContain(line);                      // a PASS row's remedy is never printed, so the line rides in the detail

  const missing = defenderCheck(admin(DATA), TARGETS);
  expect(missing.status).toBe('INFO');
  expect(missing.detail).toContain(BUN);
  expect(missing.detail).toContain(CLONE);
  expect(missing.detail).not.toContain(`${DATA},`);            // the covered folder is not accused
  expect(missing.remedy).toContain(line);
  expect(missing.remedy).toContain('Administrator PowerShell');

  const unknown = defenderCheck(normalUser(), TARGETS);
  expect(unknown.status).toBe('INFO');
  expect(unknown.detail).toMatch(/cannot tell/);
  expect(unknown.detail).not.toMatch(/not (on its list|excluded)/i);
  expect(unknown.remedy).toContain(line);

  const gone = defenderCheck({ ok: false, why: 'Get-MpPreference failed' }, TARGETS);   // quiet about the failure, but the line is still there
  expect(gone.status).toBe('INFO');
  expect(gone.detail).toContain('skipped');
  expect(gone.remedy).toContain(line);
  expect(gone.remedy).toContain('if Microsoft Defender is your antivirus');

  for (const read of [admin(), normalUser(), { ok: false, why: 'x' } as DefenderRead, admin('N/A: hidden')]) {
    expect(['PASS', 'INFO']).toContain(defenderCheck(read, TARGETS).status);
  }
});

test('doctor row: a quoted CAPTAIN_MEMO_DATA_DIR from worker.env is read the way the worker reads it (no quotes in the verdict or the line)', () => {
  const row = defenderRow({ win: true, envVar: () => 'D:\\Memo Data', read: () => admin() });
  expect(row!.remedy).toContain("'D:\\Memo Data'");
  expect(row!.remedy).not.toMatch(/["']["']|"/);
  // and the loader itself: the real readWorkerEnvVar strips one pair of quotes, same as shared/worker-env.ts
  const src = readFileSync(join(import.meta.dir, '../../src/cli/commands/doctor.ts'), 'utf-8');
  expect(src).toMatch(/function readWorkerEnvVar[\s\S]*?replace\(\/\^\(\["'\]\)/);
});

test('doctor row: silent off Windows', () => {
  expect(defenderRow({ win: false, read: () => { throw new Error('must not be read'); } })).toBeNull();
});

test('wiring: doctorCommand records the row and installWindows makes the offer (removing either call fails here)', () => {
  const doctor = readFileSync(join(import.meta.dir, '../../src/cli/commands/doctor.ts'), 'utf-8');
  expect(doctor).toMatch(/async function doctorCommand[\s\S]*?\n  checkDefender\(\);/);
  const install = readFileSync(join(import.meta.dir, '../../src/cli/commands/install.ts'), 'utf-8');
  const win = install.slice(install.indexOf('async function installWindows('));
  expect(win).toMatch(/offerDefenderExclusions\(\{[\s\S]*?nonInteractive: opts\.nonInteractive/);
});

// ── the installer offer ────────────────────────────────────────────────────────────────────────────────────────────────────────

function runOffer(read: DefenderRead, o: { nonInteractive?: boolean; answer?: boolean } = {}) {
  const log = spyOn(console, 'log').mockImplementation(() => {});
  const calls = { confirm: 0, apply: [] as string[][] };
  try {
    const outcome = offerDefenderExclusions({
      read, targets: TARGETS, nonInteractive: o.nonInteractive ?? false,
      confirm: () => { calls.confirm++; return o.answer ?? false; },
      apply: (paths) => { calls.apply.push(paths); return true; },
    });
    return { outcome, calls, out: log.mock.calls.map((c) => c.join(' ')).join('\n') };
  } finally { log.mockRestore(); }
}

test('installer: already covered is silent and asks nothing', () => {
  for (const read of [admin(...TARGETS), normalUser('C:\\')]) {
    const r = runOffer(read);
    expect(r.outcome).toBe('skipped');
    expect(r.out).toBe('');
    expect(r.calls.confirm).toBe(0);
  }
});

test('installer: a failed Defender read still offers (headless: the line once; interactive: asks, and a yes only prints the line)', () => {
  const failed: DefenderRead = { ok: false, why: 'Get-MpPreference failed' };
  const headless = runOffer(failed, { nonInteractive: true });
  expect(headless.outcome).toBe('advised');
  expect(headless.out.split(defenderAddCommand(TARGETS)).length - 1).toBe(1);
  const yes = runOffer(failed, { answer: true });
  expect(yes.calls.confirm).toBe(1);
  expect(yes.outcome).toBe('advised');
  expect(yes.calls.apply).toEqual([]);                    // nothing is known about elevation: never run it
  expect(runOffer(failed, { answer: false }).outcome).toBe('declined');
});

test('installer: a headless install never asks and prints the line once', () => {
  const r = runOffer(normalUser(), { nonInteractive: true, answer: true });
  expect(r.outcome).toBe('advised');
  expect(r.calls.confirm).toBe(0);
  expect(r.calls.apply).toEqual([]);                     // not even from an elevated shell: nobody said yes
  expect(r.out.split(defenderAddCommand(TARGETS)).length - 1).toBe(1);
  expect(runOffer(admin(), { nonInteractive: true }).calls.apply).toEqual([]);
});

test('installer: interactive, the paragraph comes first and the default (no) changes nothing and prints no command', () => {
  const r = runOffer(normalUser(), { answer: false });
  expect(r.outcome).toBe('declined');
  expect(r.calls.confirm).toBe(1);
  expect(r.out).toContain(defenderExplanation(TARGETS));
  expect(r.out).not.toContain('Add-MpPreference');
  expect(r.calls.apply).toEqual([]);
});

test('installer: yes from a normal shell prints the command for an Administrator PowerShell and does not elevate or run it', () => {
  const r = runOffer(normalUser(), { answer: true });
  expect(r.outcome).toBe('advised');
  expect(r.calls.apply).toEqual([]);
  expect(r.out).toContain(defenderAddCommand(TARGETS));
  expect(r.out).toContain('Administrator PowerShell');
});

test('installer: yes from an install that is already elevated applies it; if that fails it falls back to the printed command', () => {
  const ok = runOffer(admin(DATA), { answer: true });
  expect(ok.outcome).toBe('applied');
  expect(ok.calls.apply).toEqual([TARGETS]);
  expect(ok.out).not.toContain('Add-MpPreference');
  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    const outcome = offerDefenderExclusions({ read: admin(), targets: TARGETS, nonInteractive: false, confirm: () => true, apply: () => false });
    expect(outcome).toBe('advised');
    expect(log.mock.calls.map((c) => c.join(' ')).join('\n')).toContain(defenderAddCommand(TARGETS));
  } finally { log.mockRestore(); }
});

// ── docs ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('README documents the exclusion with the same cmdlet, folders only, and how to undo it', () => {
  const readme = readFileSync(join(import.meta.dir, '../../README.md'), 'utf-8');
  const section = readme.slice(readme.indexOf("#### Optional: tell Microsoft Defender"), readme.indexOf('### WSL2 fallback'));
  expect(section).toContain('Add-MpPreference -ExclusionPath');
  expect(section).toContain('Administrator');
  expect(section).toContain('Remove-MpPreference');
  expect(section).not.toMatch(/-ExclusionProcess/);
});
