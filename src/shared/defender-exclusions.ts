// src/shared/defender-exclusions.ts — Windows only: are Captain Memo's folders on Microsoft Defender's path exclusion list?
//
// Why it is worth a line of advice (homework #205): on a Windows captain MsMpEng scanned every write, ~/.captain-memo (the
// database and the search index, ~1.2 GB) is written constantly, and excluding build folders halved one build time. It stays
// ADVICE: the installer asks (default no) and doctor reports; nothing here ever elevates, and only FOLDERS are named, never a
// process (excluding bun.exe would stop Defender scanning every Bun program on the machine).
//
// The one thing that makes this tricky is that the exclusion list is readable only from an elevated shell. Get-MpPreference
// from a normal one returns nothing, or a single "N/A: Must be an administrator to view exclusions" entry (from memory of how
// Windows answers; not re-checked on a Windows box from here, so the code treats an empty list and that marker the same way).
// So "no entry for this folder" proves nothing unless the reader was elevated AND the list shows entries: an elevated shell is not
// enough either, since the HideExclusionsFromLocalAdmins policy hides the list from administrators too, and a hidden list looks
// exactly like an empty one. defenderVerdict says "unknown", never "missing", unless it can see at least one real entry.
import { spawnSync } from 'child_process';
import { homedir } from 'os';
import { win32 } from 'path';

/** What PowerShell said. `admin` = the reader was elevated (Get-MpPreference only shows the exclusions to an elevated shell). */
/** `mode` = Get-MpComputerStatus AMRunningMode ('Normal', 'Passive Mode', 'EDR Block Mode', 'Not running'), absent when unreadable. */
export type DefenderRead = { ok: true; admin: boolean; entries: string[]; mode?: string } | { ok: false; why: string };

export type DefenderVerdict =
  | { kind: 'covered' }                                // every folder is on the list (or under a folder that is)
  | { kind: 'missing'; missing: string[] }             // the list was fully readable and these folders are not on it
  | { kind: 'unknown'; uncovered: string[] }           // cannot tell: the list is hidden from this shell, or has entries we cannot resolve
  | { kind: 'unavailable'; why: string }               // no Defender, no PowerShell, the cmdlet failed or timed out
  | { kind: 'inactive'; mode: string };                 // Defender is not the real-time antivirus here (another one is): nothing to exclude

/** The folders Captain Memo writes into, in the order the advice names them: the data dir actually in use, bun's install root(s)
 *  and the checkout this code runs from. Bun's root is BUN_INSTALL, else ~/.bun (where `bun install` keeps its package cache), and
 *  also the root the running bun.exe sits in when it lives in a `bin` folder (`<root>\bin\bun.exe`, the layout bun's own
 *  installer makes) and that root is not already listed: a bun placed elsewhere would otherwise be left out. A bun that is not in
 *  a `bin` folder (scoop, winget shims) adds nothing: its folder is not an install root and the cache still follows BUN_INSTALL/~/.bun.
 *  Windows paths; `win32` so it can be tested anywhere. */
export function defenderTargets(o: { dataDir: string; repoRoot: string; env?: Record<string, string | undefined>; home?: string; execPath?: string }): string[] {
  const env = o.env ?? process.env;
  const bun = env.BUN_INSTALL || win32.join(o.home ?? homedir(), '.bun');
  const exeDir = win32.dirname((o.execPath ?? process.execPath).replace(/\//g, '\\'));
  const exeRoot = win32.basename(exeDir).toLowerCase() === 'bin' ? win32.dirname(exeDir) : '';
  const seen = new Set<string>();
  return [o.dataDir, bun, exeRoot, o.repoRoot].filter((p) => { if (!p) return false; const k = norm(p); return seen.has(k) ? false : (seen.add(k), true); });
}

/** Case-insensitive, `/` = `\`, no trailing slash: how Windows compares folder paths. */
function norm(p: string): string {
  return p.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

/** Is `target` on the list, or under a folder that is? (`C:\src` covers `C:\src\captain-memo`, but not `C:\src\captain-memory`.) */
export function isCovered(target: string, entries: readonly string[]): boolean {
  const t = norm(target);
  return entries.some((e) => { const x = norm(e); return x !== '' && (t === x || t.startsWith(`${x}\\`)); });
}

export function defenderVerdict(read: DefenderRead, targets: readonly string[]): DefenderVerdict {
  if (!read.ok) return { kind: 'unavailable', why: read.why };
  // Homework #1760: on DANTE-H (Bitdefender) AMRunningMode is 'Not running' and Get-MpPreference fails (HRESULT 0x800106ba).
  // Passive and EDR block mode do no real-time scanning either, so an exclusion there buys nothing.
  if (read.mode && !/^normal$/i.test(read.mode)) return { kind: 'inactive', mode: read.mode };
  const uncovered = targets.filter((t) => !isCovered(t, read.entries));
  if (uncovered.length === 0) return { kind: 'covered' };   // an entry that is there is proof whoever read it
  // An entry that is NOT there is proof only from an elevated reader that SAW a list: with the HideExclusionsFromLocalAdmins policy
  // even an administrator gets an empty list, which looks exactly like "nothing excluded", so an empty one is "cannot tell". And
  // nothing hidden, nothing we cannot expand (`%USERPROFILE%\...`, `C:\Users\*\.bun`): any of those and the folder may be covered.
  const complete = read.admin && read.entries.length > 0 && !read.entries.some((e) => /^n\/a/i.test(e) || /[%*?]/.test(e));
  return complete ? { kind: 'missing', missing: uncovered } : { kind: 'unknown', uncovered };
}

/** `Add-MpPreference` for these folders, as typed into an Administrator PowerShell. The REAL paths, not `$env:USERPROFILE\...`:
 *  an elevated shell opened as another administrator account has that account's profile in $env:USERPROFILE. Single quotes, so
 *  a `$` or a backtick in a folder name stays literal. Folders only: never -ExclusionProcess, never bun.exe. */
export function defenderAddCommand(paths: readonly string[]): string {
  return `Add-MpPreference -ExclusionPath ${paths.map((p) => `'${p.replace(/'/g, "''")}'`).join(',')}`;
}

/** The one paragraph the installer shows before it asks (README says the same in its own words). */
export function defenderExplanation(paths: readonly string[]): string {
  return `Windows Defender scans every file Captain Memo writes. Its data folder (the database and the search index, often over a gigabyte) is written all the time, so `
    + `real-time scanning slows indexing and \`bun install\`; on one Windows captain, excluding build folders halved a build. This would tell Defender to stop scanning `
    + `${paths.join(', ')} and nothing else (no program, no other folder). It needs an Administrator PowerShell, and files in an excluded folder are not scanned, `
    + `so only do it if you trust what lands there. It is optional; the default is no.`;
}

/** Parse what READ_SCRIPT printed. Lines are tagged (`ADMIN=`, `PATH=`) so a stray warning cannot be read as a folder. */
export function parseDefenderOutput(r: { status: number | null; stdout?: string; stderr?: string; error?: Error }): DefenderRead {
  if (r.error) {
    return { ok: false, why: (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT' ? 'PowerShell did not answer in time' : `could not start PowerShell: ${r.error.message}` };
  }
  if (r.status !== 0) {
    const said = (r.stderr ?? '').trim().split(/\r?\n/).filter(Boolean).pop()?.slice(0, 120);
    return { ok: false, why: `Get-MpPreference failed${said ? `: ${said}` : ` (exit ${r.status})`}` };
  }
  const lines = (r.stdout ?? '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const admin = lines.find((l) => l.startsWith('ADMIN='));
  if (admin === undefined) return { ok: false, why: 'unexpected PowerShell output' };
  const mode = lines.find((l) => l.startsWith('MODE='))?.slice(5).trim();
  return {
    ok: true,
    admin: admin.slice(6).trim().toLowerCase() === 'true',
    entries: lines.filter((l) => l.startsWith('PATH=')).map((l) => l.slice(5).trim()).filter(Boolean),
    ...(mode ? { mode } : {}),
  };
}

// UTF-8 out, or a folder with non-ASCII letters in its name (a profile named in Cyrillic) comes back in the OEM code page and never matches.
// Errors are terminating, so a missing cmdlet (no Defender module) is a non-zero exit, not an empty list.
const READ_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  'try{[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)}catch{}',   // a console-less child may refuse it: never let that take the read down
  "'ADMIN='+([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
  // Defender not the active antivirus: say so and stop, before Get-MpPreference (which then fails). An unreadable mode reads on as before.
  "$m=''; try{$m=''+(Get-MpComputerStatus).AMRunningMode}catch{}; 'MODE='+$m; if($m -and $m -ne 'Normal'){exit 0}",
  "foreach($p in (Get-MpPreference).ExclusionPath){'PATH='+$p}",
].join('; ');

type PsResult = { status: number | null; stdout?: string; stderr?: string; error?: Error };
export type PsRun = (script: string, timeoutMs: number) => PsResult;

const runPowerShell: PsRun = (script, timeoutMs) => spawnSync(
  'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
  { encoding: 'utf-8', timeout: timeoutMs, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
);

/** Ask Defender. 8 s: a cold PowerShell start plus the Defender query; NOT measured on a Windows box from here, and a timeout only
 *  costs an `unavailable` row. Never throws. */
export function readDefenderExclusions(run: PsRun = runPowerShell): DefenderRead {
  try { return parseDefenderOutput(run(READ_SCRIPT, 8_000)); }
  catch (e) { return { ok: false, why: e instanceof Error ? e.message : String(e) }; }
}

/** Run the exclusion command in THIS shell: only succeeds when the install itself is already elevated. Never throws. */
export function applyDefenderExclusions(paths: readonly string[], run: PsRun = runPowerShell): boolean {
  try { const r = run(defenderAddCommand(paths), 15_000); return !r.error && r.status === 0; }
  catch { return false; }
}
