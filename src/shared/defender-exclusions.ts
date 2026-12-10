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
// So "no entry for this folder" proves nothing unless the reader was elevated: defenderVerdict says "unknown", never "missing".
import { spawnSync } from 'child_process';
import { homedir } from 'os';
import { win32 } from 'path';

/** What PowerShell said. `admin` = the reader was elevated (Get-MpPreference only shows the exclusions to an elevated shell). */
export type DefenderRead = { ok: true; admin: boolean; entries: string[] } | { ok: false; why: string };

export type DefenderVerdict =
  | { kind: 'covered' }                                // every folder is on the list (or under a folder that is)
  | { kind: 'missing'; missing: string[] }             // the list was fully readable and these folders are not on it
  | { kind: 'unknown'; uncovered: string[] }           // cannot tell: the list is hidden from this shell, or has entries we cannot resolve
  | { kind: 'unavailable'; why: string };              // no Defender, no PowerShell, the cmdlet failed or timed out

/** The folders Captain Memo writes into, in the order the advice names them: the data dir actually in use, bun's install root
 *  (where `bun install` writes its package cache: BUN_INSTALL, else ~/.bun, which is how bun itself resolves it, so this does not
 *  look at process.execPath) and the checkout this code runs from. Windows paths; `win32` so it can be tested anywhere. */
export function defenderTargets(o: { dataDir: string; repoRoot: string; env?: Record<string, string | undefined>; home?: string }): string[] {
  const env = o.env ?? process.env;
  const bun = env.BUN_INSTALL || win32.join(o.home ?? homedir(), '.bun');
  const seen = new Set<string>();
  return [o.dataDir, bun, o.repoRoot].filter((p) => { const k = norm(p); return seen.has(k) ? false : (seen.add(k), true); });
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
  const uncovered = targets.filter((t) => !isCovered(t, read.entries));
  if (uncovered.length === 0) return { kind: 'covered' };   // an entry that is there is proof whoever read it
  // An entry that is NOT there is proof only from an elevated reader, with nothing hidden and nothing we cannot expand
  // (`%USERPROFILE%\...`, `C:\Users\*\.bun`): any of those and the folder may well be covered.
  const complete = read.admin && !read.entries.some((e) => /^n\/a/i.test(e) || /[%*?]/.test(e));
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
  return {
    ok: true,
    admin: admin.slice(6).trim().toLowerCase() === 'true',
    entries: lines.filter((l) => l.startsWith('PATH=')).map((l) => l.slice(5).trim()).filter(Boolean),
  };
}

// UTF-8 out, or a folder with non-ASCII letters in its name (a profile named in Cyrillic) comes back in the OEM code page and never matches.
// Errors are terminating, so a missing cmdlet (no Defender module) is a non-zero exit, not an empty list.
const READ_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  'try{[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)}catch{}',   // a console-less child may refuse it: never let that take the read down
  "'ADMIN='+([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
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
