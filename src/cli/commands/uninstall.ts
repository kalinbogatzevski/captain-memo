// captain-memo uninstall — clean removal of all installed pieces.
//
// Auto-detects user-mode and system-mode installs. Removes whichever (or both)
// it finds. Does NOT delete ~/.captain-memo (your data) by default — pass
// --purge for that.

import { existsSync, unlinkSync, lstatSync, rmSync, readdirSync, statSync, realpathSync } from 'fs';
import { join, dirname } from 'path';
import { homedir } from 'os';
import { spawnSync } from 'child_process';
import { isWindows, invokingAccount, actsForSudoUser, passwdHomes } from '../../shared/platform.ts';
import { WORKER_ENV_PATH, CONFIG_DIR, DATA_DIR, DEFAULT_WORKER_PORT } from '../../shared/paths.ts';
import { retireWorkerEnv } from '../../shared/worker-env.ts';
import { getServiceManager, type ServiceManager, type StopOptions } from '../../services/service-manager/index.ts';
import { unwireCrossAi } from '../cross-ai-unwire.ts';
import { getEmbedderInstaller } from '../../services/embedder-installer/index.ts';
import { markPluginRemoved } from '../plugin-cache-refresh.ts';

const WORKER_UNIT = 'captain-memo-worker.service';
const EMBED_UNIT = 'captain-memo-embed.service';

// User-mode locations, under the home this uninstall acts on (realHome, never $HOME: `su -m` keeps the caller's).
const userSystemdDir = (home: string): string => join(home, '.config/systemd/user');
const userEtcFile = (home: string): string => join(home, '.config/captain-memo/worker.env');
const userEmbedDir = (home: string): string => join(home, '.captain-memo/embed');

// System-mode locations
const SYS_SYSTEMD_DIR = '/etc/systemd/system';
const SYS_ETC_DIR = '/etc/captain-memo';
const SYS_EMBED_DIR = '/opt/captain-memo-embed';

function header(s: string): void { console.log(`\n\x1b[1;36m${s}\x1b[0m\n${'─'.repeat(s.length)}`); }
function ok(s: string): void   { console.log(`  \x1b[32m✓\x1b[0m ${s}`); }
function info(s: string): void { console.log(`  ${s}`); }
function warn(s: string): void { console.log(`  \x1b[33m!\x1b[0m ${s}`); }

/** The home this uninstall acts on: SUDO_USER's only when root runs under sudo (the same test unwirePlan gates on), root's own
 *  passwd home for root without it ($USER is never trusted: `su` keeps the caller's), else this user's. */
const realHome = (): string => invokingAccount().home;

/** Per-user LaunchAgents (macOS). The uninstaller looked only for systemd units and
 *  therefore reported "No Captain Memo install detected. Nothing to do." on a Mac with a
 *  perfectly good LaunchAgent installed — reported 2026-07-28. */
const launchAgentsDir = (home: string): string => join(home, 'Library/LaunchAgents');
const LAUNCH_AGENTS = ['com.captainmemo.worker.plist', 'com.captainmemo.embed.plist'];

const currentUid = (): number | null => typeof process.getuid === 'function' ? process.getuid() : null;

function detectInstalls(home: string = realHome()): { user: boolean; system: boolean } {
  return {
    user: existsSync(join(userSystemdDir(home), WORKER_UNIT)) ||
          existsSync(join(userSystemdDir(home), EMBED_UNIT)) ||
          LAUNCH_AGENTS.some(a => existsSync(join(launchAgentsDir(home), a))) ||
          existsSync(userEmbedDir(home)),
    system: existsSync(join(SYS_SYSTEMD_DIR, WORKER_UNIT)) ||
            existsSync(join(SYS_SYSTEMD_DIR, EMBED_UNIT)) ||
            existsSync(SYS_EMBED_DIR),
  };
}

/** Remove the user-mode units, plists and embedder under `home`. As root only in a home root owns: these are unlinks and an
 *  rm -rf, and a symlink its owner planted (a symlinked ~/.captain-memo) would steer them outside it. */
export function removeUserMode(uid: number | null = currentUid(), home: string = realHome()): void {
  header('Removing user-mode install');
  const refusal = rootInForeignHome(uid, home, 'to remove its user-mode install');
  if (refusal) { warn(refusal); return; }
  // macOS: bootout unloads the job (a plain file delete leaves it running until logout),
  // then the plist goes. Guarded on the file so a Linux box never shells out to launchctl.
  for (const agent of LAUNCH_AGENTS) {
    const path = join(launchAgentsDir(home), agent);
    if (!existsSync(path)) continue;
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    const label = agent.replace(/\.plist$/, '');
    spawnSync('launchctl', ['bootout', `gui/${uid}/${label}`], { stdio: 'ignore' });
    unlinkSync(path);
    ok(`removed ${path}`);
  }
  for (const u of [WORKER_UNIT, EMBED_UNIT]) {
    spawnSync('systemctl', ['--user', 'stop', u], { stdio: 'ignore' });
    spawnSync('systemctl', ['--user', 'disable', u], { stdio: 'ignore' });
    const path = join(userSystemdDir(home), u);
    if (existsSync(path)) { unlinkSync(path); ok(`removed ${path}`); }
  }
  spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
  { const bak = retireWorkerEnv(userEtcFile(home)); if (bak) ok(`kept your settings at ${bak} (the next install picks them up; delete it for a clean slate)`); }
  const embed = userEmbedDir(home);
  if (existsSync(embed)) { rmSync(embed, { recursive: true, force: true }); ok(`removed ${embed}`); }
}

function removeSystemMode(): void {
  if (process.getuid && process.getuid() !== 0) {
    warn('System-mode install detected but not running as root.');
    info('Re-running with sudo to remove it...');
    const r = spawnSync('sudo', ['-E', process.execPath, ...process.argv.slice(1), '--system-only'], { stdio: 'inherit' });
    if (r.status !== 0) warn('system-mode removal aborted');
    return;
  }
  header('Removing system-mode install');
  for (const u of [WORKER_UNIT, EMBED_UNIT]) {
    spawnSync('systemctl', ['stop', u], { stdio: 'ignore' });
    spawnSync('systemctl', ['disable', u], { stdio: 'ignore' });
    const path = join(SYS_SYSTEMD_DIR, u);
    if (existsSync(path)) { unlinkSync(path); ok(`removed ${path}`); }
  }
  spawnSync('systemctl', ['daemon-reload'], { stdio: 'ignore' });
  if (existsSync(SYS_ETC_DIR)) { rmSync(SYS_ETC_DIR, { recursive: true, force: true }); ok(`removed ${SYS_ETC_DIR}`); }
  if (existsSync(SYS_EMBED_DIR)) { rmSync(SYS_EMBED_DIR, { recursive: true, force: true }); ok(`removed ${SYS_EMBED_DIR}`); }
  spawnSync('userdel', ['captain-memo-embed'], { stdio: 'ignore' });
}

function removeCliShim(): void {
  const candidates = [
    '/usr/local/bin/captain-memo',
    join(realHome(), '.local/bin/captain-memo'),
  ];
  for (const link of candidates) {
    let exists = false;
    try { lstatSync(link); exists = true; } catch { /* not present */ }
    if (exists) {
      try { unlinkSync(link); ok(`removed CLI shim ${link}`); } catch { /* fine */ }
    }
  }
}

/** Run `cmd` as the user who invoked sudo (as root, files in their home would be written through any symlink they hold); as
 *  the current user when this is not root under sudo. */
function runAsUser(cmd: string, args: string[]) {
  const sudoUser = process.env.SUDO_USER;
  if (sudoUser && process.getuid && process.getuid() === 0) {
    return spawnSync('sudo', ['-u', sudoUser, '-E', cmd, ...args], { stdio: 'inherit' });
  }
  return spawnSync(cmd, args, { stdio: 'inherit' });
}

function removePlugin(): void {
  header('Unregistering Claude Code plugin');

  // Capture exit codes so we don't lie with `ok(...)` if both calls fail.
  const r1 = runAsUser('claude', ['plugin', 'uninstall', 'captain-memo@captain-memo']);
  const r2 = runAsUser('claude', ['plugin', 'marketplace', 'remove', 'captain-memo']);
  // A worker that outlives this (Windows does not stop it first) would put the plugin back; the marker tells it not to.
  markPluginRemoved();

  // Also clean up any leftover symlink from the older install method.
  const link = join(realHome(), '.claude', 'plugins', 'captain-memo');
  let exists = false;
  try { lstatSync(link); exists = true; } catch { /* not present */ }
  if (exists) {
    try { unlinkSync(link); ok(`removed legacy symlink ${link}`); } catch { /* fine */ }
  }
  if (r1.status !== 0 && r2.status !== 0) {
    warn(`'claude plugin uninstall' AND 'marketplace remove' both failed`);
    info('Run manually: claude plugin uninstall captain-memo@captain-memo');
  } else {
    ok('plugin unregistered');
  }
}

/** Stop a Scheduled Task's process, then unregister the task. Unregistering alone leaves the running worker holding its port
 *  and its SQLite files (Unregister-ScheduledTask does not end a running instance), so a reinstall or a purge ran against a live
 *  process. A stop that fails (task not installed, not running) is fine: the removal below is idempotent. */
export async function stopAndRemoveTask(sm: ServiceManager, name: string, stop?: StopOptions): Promise<void> {
  try { await sm.stop(name, stop); } catch { /* not installed or not running */ }
  await sm.remove(name);
}

/** The data dir to purge. DATA_DIR follows HOME, and under `sudo` HOME can be root's: with no CAPTAIN_MEMO_DATA_DIR set, the
 *  invoking user's ~/.captain-memo (realHome) is where their data is. */
function dataDirToPurge(): string {
  return process.env.CAPTAIN_MEMO_DATA_DIR ? DATA_DIR : join(realHome(), '.captain-memo');
}

/** Delete the data dir (the --purge step of every platform). `id` (root's path): the dev/ino rootPurgeRefusal vetted, re-checked
 *  just before the delete so a swap of the final component after the check is refused, not followed. */
export function purgeData(dir: string = DATA_DIR, id?: { dev: number; ino: number }): void {
  header('Purging data');
  if (!existsSync(dir)) { info(`nothing to remove: ${dir} does not exist`); return; }
  if (id) {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || st.dev !== id.dev || st.ino !== id.ino) { warn(`refusing to purge ${dir}: it changed after it was checked`); return; }
  }
  try { rmSync(dir, { recursive: true, force: true }); ok(`removed ${dir}`); }
  catch { warn(`could not remove ${dir}`); }
}

/** The data step every platform ends with: --purge deletes the data dir, otherwise say where it was kept. As root the dir is
 *  the sudo user's (deleted as that user) or may come from an inherited environment (`su`, `su -m` keep CAPTAIN_MEMO_DATA_DIR):
 *  root deletes only what rootPurgeRefusal vets, at the path and identity it resolved. */
export function purgeOrKeepData(purge: boolean, uid: number | null = currentUid(), sudoUser: string | undefined = process.env.SUDO_USER,
  dir: string = dataDirToPurge()): void {
  if (!purge) { info(`(your indexed data at ${dir} is preserved; pass --purge to remove it too)`); return; }
  if (uid === 0 && existsSync(dir)) {
    if (actsForSudoUser(uid, sudoUser)) {
      header('Purging data');
      const r = spawnSync('sudo', ['-u', sudoUser, 'rm', '-rf', '--', dir], { stdio: 'inherit' });
      if (r.status === 0) ok(`removed ${dir}`); else warn(`could not remove ${dir} as ${sudoUser}`);
      return;
    }
    const v = rootPurgeRefusal(dir);
    if ('refusal' in v) { header('Purging data'); warn(v.refusal); return; }
    purgeData(v.real, v.id);
    return;
  }
  purgeData(dir);
}

/** Root without sudo purges a dir named by an inherited CAPTAIN_MEMO_DATA_DIR (`su -m` keeps it): rm -rf only what is
 *  positively a Captain Memo data dir, resolved once. Refused: a symlink as the final component (not followed), '/', any passwd
 *  home, a dir without a root-owned meta.sqlite3 or observations.db at its top, and a dir any of whose path (itself and every
 *  ancestor) is owned by another uid or group/world-writable (an ancestor that is root-owned and sticky, /tmp-style, aside).
 *  `trusted` is the owner accepted besides root (root itself in use; a test passes its own uid). */
export function rootPurgeRefusal(dir: string, homes: string[] = passwdHomes(), trusted = 0):
  { real: string; id: { dev: number; ino: number } } | { refusal: string } {
  const no = (why: string) => ({ refusal: `refusing to purge ${dir} as root: ${why}. Run \`captain-memo uninstall\` as the user who owns it (or via sudo) to purge it` });
  let st;
  try { st = lstatSync(dir); } catch { return no('it is not readable'); }
  if (st.isSymbolicLink()) return no('it is a symlink');
  const real = realpathSync(dir);
  if (real === '/') return no('it is /');
  if (homes.some((h) => { try { return realpathSync(h) === real; } catch { return false; } })) return no('it is a home directory');
  const ownedOk = (uid: number): boolean => uid === 0 || uid === trusted;
  for (let p = real; ; p = dirname(p)) {
    const a = lstatSync(p);
    if (!ownedOk(a.uid)) return no(`${p} is owned by uid ${a.uid}`);
    if ((a.mode & 0o022) && !(p !== real && a.uid === 0 && (a.mode & 0o1000))) return no(`${p} is group- or world-writable`);
    if (p === '/') break;
  }
  const marker = (f: string): boolean => { try { const m = lstatSync(join(real, f)); return m.isFile() && ownedOk(m.uid); } catch { return false; } };
  if (!marker('meta.sqlite3') && !marker('observations.db')) return no('it holds no root-owned meta.sqlite3 or observations.db, so it is not a Captain Memo data dir');
  const id = lstatSync(real);
  return { real, id: { dev: id.dev, ino: id.ino } };
}

/** Where the unwire runs. It edits files in the invoking user's home: as root under sudo it runs as SUDO_USER instead
 *  (a symlink in ~/.cursor or ~/.codex would otherwise be followed by a root write); the `sudo ... --system-only` child that
 *  removeSystemMode spawns skips it, because the unprivileged parent does it after the child returns. */
export function unwirePlan(args: string[], uid: number | null, sudoUser: string | undefined): 'skip' | 'as-user' | 'here' {
  if (args.includes('--system-only')) return 'skip';
  return actsForSudoUser(uid, sudoUser) ? 'as-user' : 'here';
}

/** Backstop for the 'here' plan: root edits only a home root owns. A home owned by anyone else (or unreadable) means the
 *  identity is not what it looks like, and its owner's symlinks would steer root's writes. Returns the refusal, or null. */
export function rootInForeignHome(uid: number | null, home: string, why = 'to unwire the other AI tools'): string | null {
  if (uid !== 0) return null;
  let owner: number | null = null;
  try { owner = statSync(home).uid; } catch { /* missing: refused below */ }
  return owner === 0 ? null
    : `refusing to edit ${home} as root: it is ${owner === null ? 'not readable' : `owned by uid ${owner}`}. Run \`captain-memo uninstall\` as that user (or via sudo) ${why}`;
}

/** Take Captain Memo's MCP entries, native hooks and skill copies back out of every other AI tool's config under `home`. */
function unwireHome(home: string): void {
  let touched = false;
  for (const r of unwireCrossAi({ home })) {
    for (const what of r.removed) { ok(`${r.tool}: removed ${what}`); touched = true; }
    for (const what of r.left) { warn(`${r.tool}: left ${what}`); touched = true; }
  }
  if (!touched) info('no other AI tool has Captain Memo entries');
}

function unwireOtherTools(args: string[]): void {
  const uid = currentUid();
  const plan = unwirePlan(args, uid, process.env.SUDO_USER);
  if (plan === 'skip') return;
  header('Unwiring other AI tools');
  if (plan === 'here') {
    const home = realHome(), refusal = rootInForeignHome(uid, home);
    if (refusal) { warn(refusal); return; }
    unwireHome(home);
    return;
  }
  // The home is passed, not re-derived: sudo sets SUDO_USER to root for the child's own environment.
  const r = runAsUser(process.execPath, [...process.argv.slice(1), '--unwire-only', `--unwire-home=${realHome()}`]);
  if (r.status !== 0) warn(`could not unwire the other AI tools as ${process.env.SUDO_USER}; run \`captain-memo uninstall\` once as that user (without sudo) to finish`);
}

// Windows removal — Scheduled Tasks instead of systemd, no sudo/userdel, NTFS
// CLI shim instead of a symlink. Best-effort on every step so one failure
// (e.g. a task already gone) never blocks the rest of the teardown.
async function removeWindows(purge: boolean, args: string[]): Promise<void> {
  const sm = getServiceManager();

  header('Removing Captain Memo (Windows)');

  // Watchdog first (autonomous zombie recovery; installed alongside the worker since v0.2.15): while it lives it relaunches the
  // worker every few minutes, so it must be gone before the worker is stopped. Tolerate "already gone" on older installs.
  try { await stopAndRemoveTask(sm, 'captain-memo-watchdog'); ok('removed watchdog Scheduled Task'); }
  catch { warn('could not remove watchdog Scheduled Task (may not exist)'); }

  // Worker Scheduled Task: stop it for real (graceful /shutdown, then the port owner is killed) BEFORE unregistering, as the
  // Linux/macOS paths stop their units. remove() alone left the worker running with its database files open.
  const port = Number(process.env.CAPTAIN_MEMO_WORKER_PORT ?? DEFAULT_WORKER_PORT);
  try { await stopAndRemoveTask(sm, 'captain-memo-worker', { graceful: true, force: true, port }); ok('removed worker Scheduled Task'); }
  catch { warn('could not remove worker Scheduled Task (may not exist)'); }

  // Embedder (local-sidecar only). Present if its task is registered or the
  // install dir survives. ServiceManager owns the task; EmbedderInstaller.remove
  // only deletes the dir — so call both.
  const embedDir = join(DATA_DIR, 'embed');
  let embedTaskPresent = false;
  try { embedTaskPresent = (await sm.status('captain-memo-embed')) !== 'not-installed'; }
  catch { /* treat as absent */ }
  if (embedTaskPresent || existsSync(embedDir)) {
    try { await stopAndRemoveTask(sm, 'captain-memo-embed'); ok('removed embed Scheduled Task'); }
    catch { warn('could not remove embed Scheduled Task (may not exist)'); }
    if (existsSync(embedDir)) {
      try { await getEmbedderInstaller().remove(embedDir); ok(`removed ${embedDir}`); }
      catch { warn(`could not remove ${embedDir}`); }
    }
  }

  // worker.env (API keys + settings) is KEPT as worker.env.bak: the next install restores it, so an
  // uninstall/reinstall never costs the user their keys. Delete the .bak for a clean slate.
  try { const bak = retireWorkerEnv(WORKER_ENV_PATH); if (bak) ok(`kept your settings at ${bak} (the next install picks them up; delete it for a clean slate)`); }
  catch { warn(`could not move ${WORKER_ENV_PATH} aside`); }
  if (existsSync(CONFIG_DIR)) {
    try {
      if (readdirSync(CONFIG_DIR).length === 0) { rmSync(CONFIG_DIR, { recursive: true, force: true }); ok(`removed ${CONFIG_DIR}`); }
      else info(`(left ${CONFIG_DIR} — not empty)`);
    } catch { warn(`could not inspect ${CONFIG_DIR}`); }
  }

  // CLI shim dir (%LOCALAPPDATA%\captain-memo\bin). Mirrors the install-side
  // user-writable PATH dir; we drop the whole bin folder we created.
  const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
  const shimDir = join(localAppData, 'captain-memo', 'bin');
  if (existsSync(shimDir)) {
    try { rmSync(shimDir, { recursive: true, force: true }); ok(`removed CLI shim dir ${shimDir}`); }
    catch { warn(`could not remove ${shimDir}`); }
  }

  removePlugin();
  unwireOtherTools(args);

  purgeOrKeepData(purge);

  console.log();
  ok('Captain Memo uninstalled.');
  info('Restart any open Claude Code sessions to drop the plugin entirely.');
}

export async function uninstallCommand(args: string[]): Promise<number> {
  // Internal: what root spawns as SUDO_USER (unwireOtherTools). Never as root: that is the whole point of the child.
  if (args.includes('--unwire-only')) {
    const home = args.find((a) => a.startsWith('--unwire-home='))?.slice('--unwire-home='.length);
    if (!home || (process.getuid && process.getuid() === 0)) { warn('--unwire-only needs --unwire-home=<dir> and an unprivileged user'); return 1; }
    unwireHome(home);
    return 0;
  }
  const purge = args.includes('--purge');
  const userOnly = args.includes('--user');
  const systemOnly = args.includes('--system') || args.includes('--system-only');
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`Usage: captain-memo uninstall [--user|--system] [--purge]

Auto-detects user-mode and/or system-mode installs and removes whatever it
finds. Restrict to one with --user or --system.

Without --purge: ~/.captain-memo/ (your indexed data) is preserved.
With    --purge: also deletes ~/.captain-memo/ entirely.`);
    return 0;
  }

  // Windows has no systemd/sudo/userdel — fork to the Scheduled-Task teardown.
  // The --user/--system distinction is Linux-only (Windows is always user-scope).
  if (isWindows) {
    await removeWindows(purge, args);
    return 0;
  }

  const found = detectInstalls();
  // No service file is no reason to stop: the shim, the plugin, the other tools' entries and --purge's data dir are separate
  // things a half-removed install can still have (this returned "Nothing to do" and left --purge undone).
  if (!found.user && !found.system) info('No service files found; checking the CLI shim, plugin, other AI tools and data anyway.');

  if (found.user && !systemOnly) removeUserMode();
  if (found.system && !userOnly) removeSystemMode();

  removeCliShim();
  removePlugin();
  unwireOtherTools(args);

  purgeOrKeepData(purge);

  console.log();
  ok('Captain Memo uninstalled.');
  info('Restart any open Claude Code sessions to drop the plugin entirely.');
  return 0;
}
