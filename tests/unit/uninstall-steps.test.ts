// uninstall's Windows teardown unregistered Scheduled Tasks without stopping the running worker (Unregister-ScheduledTask does
// not end a running instance), and --purge removed ~/.captain-memo instead of the data dir the install actually uses.
import { test, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { stopAndRemoveTask, purgeData } from '../../src/cli/commands/uninstall.ts';
import type { ServiceManager } from '../../src/services/service-manager/index.ts';

function fakeSm(opts: { stopThrows?: boolean } = {}) {
  const calls: string[] = [];
  const sm = {
    async stop(name: string, o?: { graceful?: boolean; force?: boolean; port?: number }) {
      calls.push(`stop ${name} ${JSON.stringify(o ?? {})}`);
      if (opts.stopThrows) throw new Error('Stop-ScheduledTask failed');
    },
    async remove(name: string) { calls.push(`remove ${name}`); },
  } as unknown as ServiceManager;
  return { sm, calls };
}

test('the task is stopped (with the force/port options given) BEFORE it is unregistered', async () => {
  const { sm, calls } = fakeSm();
  await stopAndRemoveTask(sm, 'captain-memo-worker', { graceful: true, force: true, port: 39888 });
  expect(calls).toEqual(['stop captain-memo-worker {"graceful":true,"force":true,"port":39888}', 'remove captain-memo-worker']);
});

test('a stop that fails (task absent / not running) still unregisters', async () => {
  const { sm, calls } = fakeSm({ stopThrows: true });
  await stopAndRemoveTask(sm, 'captain-memo-watchdog');
  expect(calls[calls.length - 1]).toBe('remove captain-memo-watchdog');
});

test('purgeData removes the given data dir, and is a no-op when it is already gone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-purge-'));
  mkdirSync(join(dir, 'vector-db'));
  writeFileSync(join(dir, 'meta.sqlite3'), 'x');
  purgeData(dir);
  expect(existsSync(dir)).toBe(false);
  expect(() => purgeData(dir)).not.toThrow();
  rmSync(dir, { recursive: true, force: true });
});

// realHome() was SUDO_USER ?? USER while unwirePlan gated on uid 0 + SUDO_USER: root with no SUDO_USER but a user's USER (`su`)
// took the 'here' plan and edited that user's home as root. Gate and target now come from one identity (invokingAccount).
import { invokingAccount } from '../../src/shared/platform.ts';
import { homedir } from 'os';
// Bun.spawnSync throws when getent is absent (Windows, macOS): '' then, and the tests below skip themselves.
const passwd = (who: string): string => { try { const g = Bun.spawnSync(['getent', 'passwd', who]); return g.exitCode === 0 ? g.stdout.toString().split(':')[5]?.trim() ?? '' : ''; } catch { return ''; } };

test('root under sudo acts for SUDO_USER (its passwd home, and the unwire runs as that user)', () => {
  const daemonHome = passwd('daemon');
  if (!daemonHome) return;   // no getent / no such account
  expect(invokingAccount(0, 'daemon')).toEqual({ name: 'daemon', home: daemonHome });
  expect(unwirePlan([], 0, 'daemon')).toBe('as-user');
});

test('root without SUDO_USER acts for root\'s own passwd home, whatever $USER and $HOME say', () => {
  const rootHome = passwd('0');
  if (!rootHome) return;
  const saved = { USER: process.env.USER, HOME: process.env.HOME };
  process.env.USER = 'daemon'; process.env.HOME = tmpdir();
  try {
    expect(invokingAccount(0, undefined)).toEqual({ name: 'root', home: rootHome });
    expect(invokingAccount(0, 'root').home).toBe(rootHome);
    expect(unwirePlan([], 0, undefined)).toBe('here');
  } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
});

test('a non-root user keeps its own home, SUDO_USER or not', () => {
  const uid = process.getuid?.() ?? null;   // Windows: no getuid
  if (uid === 0) return;
  expect(invokingAccount(uid, 'daemon').home).toBe(homedir());
  expect(invokingAccount(null, undefined).home).toBe(homedir());   // Windows: no uid
});

test('backstop: root refuses to edit a home root does not own; anyone else, or a root-owned home, passes', () => {
  const mine = mkdtempSync(join(tmpdir(), 'cm-foreign-'));
  try {
    // Windows reports uid 0 for every file, and never passes uid 0 (no getuid): the foreign-owner refusal is POSIX-only.
    if (process.platform !== 'win32' && process.getuid?.() !== 0) expect(rootInForeignHome(0, mine)).toMatch(/refusing to edit .* as root: it is owned by uid \d+/);
    expect(rootInForeignHome(0, join(mine, 'missing'))).toMatch(/not readable/);
    expect(rootInForeignHome(1000, mine)).toBeNull();
    expect(rootInForeignHome(null, mine)).toBeNull();
    expect(rootInForeignHome(0, '/')).toBeNull();
  } finally { rmSync(mine, { recursive: true, force: true }); }
});

// Under sudo the unwire step edited the invoking user's dotfiles as root (a symlink in ~/.cursor, ~/.codex ... is then followed
// by a root write). It runs as SUDO_USER, once: the unprivileged parent does it, the `sudo ... --system-only` child does not.
import { unwirePlan, uninstallCommand, rootInForeignHome } from '../../src/cli/commands/uninstall.ts';

test('unwirePlan: root under sudo hands the unwire to SUDO_USER; the --system-only child skips it; anyone else does it in place', () => {
  expect(unwirePlan(['--purge'], 0, 'kalin')).toBe('as-user');
  expect(unwirePlan(['--system'], 0, 'kalin')).toBe('as-user');         // a typed --system is not the internal child marker
  expect(unwirePlan(['--system-only'], 0, 'kalin')).toBe('skip');
  expect(unwirePlan([], 1000, 'kalin')).toBe('here');
  expect(unwirePlan([], 0, undefined)).toBe('here');                    // a real root login: its own home
  expect(unwirePlan([], 0, 'root')).toBe('here');
  expect(unwirePlan([], null, undefined)).toBe('here');                 // Windows: no uid
});

test('--unwire-only (what root spawns as SUDO_USER) edits the given home and nothing else, and refuses to run as root', async () => {
  const home = mkdtempSync(join(tmpdir(), 'cm-unwire-only-'));
  try {
    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { 'captain-memo': { command: 'x' }, mine: { command: 'y' } } }));
    if (process.getuid?.() === 0) { expect(await uninstallCommand(['--unwire-only', `--unwire-home=${home}`])).toBe(1); return; }
    expect(await uninstallCommand(['--unwire-only'])).toBe(1);   // no home given: nothing is guessed
    expect(await uninstallCommand(['--unwire-only', `--unwire-home=${home}`])).toBe(0);
    expect(JSON.parse(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf-8')).mcpServers).toEqual({ mine: { command: 'y' } });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// Review 2026-12-18: the user-mode paths were join(homedir(), ...) at import, and homedir() follows $HOME. Root with a foreign
// $HOME (`su -m`) unlinked units and rm -rf'd ~/.captain-memo/embed in that home, through its owner's symlinks. And --purge
// rm -rf'd an inherited CAPTAIN_MEMO_DATA_DIR as root. Only the refusal paths run here: the others spawn systemctl / rm.
import { removeUserMode, purgeOrKeepData } from '../../src/cli/commands/uninstall.ts';
import { symlinkSync } from 'fs';

// POSIX-only: Windows forks to removeWindows before removeUserMode (uninstall.ts isWindows branch), and has no uid 0.
test.skipIf(process.platform === 'win32')('root does no user-mode removal in a home it does not own, even through a symlinked ~/.captain-memo', () => {
  if (process.getuid?.() === 0) return;
  const t = mkdtempSync(join(tmpdir(), 'cm-usermode-'));
  try {
    const home = join(t, 'home'), victim = join(t, 'victim');
    mkdirSync(join(home, '.config/systemd/user'), { recursive: true });
    mkdirSync(join(home, '.config/captain-memo'), { recursive: true });
    writeFileSync(join(home, '.config/systemd/user/captain-memo-worker.service'), 'x');
    writeFileSync(join(home, '.config/captain-memo/worker.env'), 'K=v');
    mkdirSync(join(victim, 'embed'), { recursive: true }); writeFileSync(join(victim, 'embed', 'precious'), 'p');
    symlinkSync(victim, join(home, '.captain-memo'));
    removeUserMode(0, home);
    expect(existsSync(join(victim, 'embed', 'precious'))).toBe(true);
    expect(existsSync(join(home, '.config/systemd/user/captain-memo-worker.service'))).toBe(true);
    expect(readFileSync(join(home, '.config/captain-memo/worker.env'), 'utf-8')).toBe('K=v');
  } finally { rmSync(t, { recursive: true, force: true }); }
});

// POSIX-only: the root branch of purgeOrKeepData needs uid 0, and Windows passes null (no getuid).
test.skipIf(process.platform === 'win32')('--purge as root (no sudo) deletes only a data dir root owns, symlinks resolved; anyone else purges their own', () => {
  if (process.getuid?.() === 0) return;
  const t = mkdtempSync(join(tmpdir(), 'cm-purge-root-'));
  try {
    const mine = join(t, 'data'); mkdirSync(mine); writeFileSync(join(mine, 'meta.sqlite3'), 'x');
    const link = join(t, 'link'); symlinkSync(mine, link);
    purgeOrKeepData(true, 0, undefined, mine);
    purgeOrKeepData(true, 0, undefined, link);
    expect(existsSync(join(mine, 'meta.sqlite3'))).toBe(true);
    purgeOrKeepData(true, process.getuid!(), undefined, mine);
    expect(existsSync(mine)).toBe(false);
  } finally { rmSync(t, { recursive: true, force: true }); }
});

// Review 2026-12-18 (2): root without sudo still rm -rf'd an inherited CAPTAIN_MEMO_DATA_DIR naming any root-owned dir (/etc).
// It now needs positive evidence of a data dir, and never takes '/', a passwd home, or a symlink as the final component.
import { rootPurgeRefusal } from '../../src/cli/commands/uninstall.ts';
import { lstatSync, chmodSync, chownSync, renameSync } from 'fs';

const refusalOf = (v: ReturnType<typeof rootPurgeRefusal>): string => ('refusal' in v ? v.refusal : '');
/** mkdir at 0755 whatever the umask (a 002 umask would make every dir group-writable, which the check refuses). */
const mkdir755 = (p: string): void => { mkdirSync(p, { recursive: true }); chmodSync(p, 0o755); };

// POSIX-only: rootPurgeRefusal is reached only with uid 0; Windows has no uid and reports dirs 0o777 (group/world-writable).
test.skipIf(process.platform === 'win32')('rootPurgeRefusal: no symlink, no /, no home, no dir without meta.sqlite3/observations.db', () => {
  const t = mkdtempSync(join(tmpdir(), 'cm-purge-evidence-')), me = process.getuid?.() ?? 0;
  try {
    const etc = join(t, 'etc'); mkdir755(etc); writeFileSync(join(etc, 'passwd'), 'x');
    const data = join(t, 'data'); mkdir755(data); writeFileSync(join(data, 'observations.db'), 'x');
    const link = join(t, 'link'); symlinkSync(data, link);
    const home = join(t, 'home'); mkdir755(home); writeFileSync(join(home, 'meta.sqlite3'), 'x');
    expect(refusalOf(rootPurgeRefusal(etc, [], me))).toMatch(/no root-owned meta\.sqlite3 or observations\.db/);
    expect(refusalOf(rootPurgeRefusal(link, [], me))).toMatch(/is a symlink/);
    expect(refusalOf(rootPurgeRefusal('/', [], me))).toMatch(/it is \//);
    expect(refusalOf(rootPurgeRefusal(home, [home], me))).toMatch(/home directory/);
    expect(refusalOf(rootPurgeRefusal(join(t, 'gone'), [], me))).toMatch(/not readable/);
    expect(rootPurgeRefusal(data, [], me)).toEqual({ real: data, id: { dev: lstatSync(data).dev, ino: lstatSync(data).ino } });
    // Root accepts only root-owned paths: as a normal user the same dir is refused for its owner.
    if (me !== 0) expect(refusalOf(rootPurgeRefusal(data, []))).toMatch(new RegExp(`owned by uid ${me}`));
  } finally { rmSync(t, { recursive: true, force: true }); }
});

// Coordinator review: the marker must be root's file (a symlinked or foreign-owned one is no evidence), and no part of the
// path may be writable by others, or they could swap the dir between the check and the rm.
// POSIX-only: as above (uid 0 only; Windows modes and owners are synthetic).
test.skipIf(process.platform === 'win32')('rootPurgeRefusal: the marker must be a root-owned regular file; a group/world-writable dir or ancestor is refused', () => {
  const t = mkdtempSync(join(tmpdir(), 'cm-purge-perms-')), me = process.getuid?.() ?? 0;
  try {
    const real = join(t, 'real.db'); writeFileSync(real, 'x');
    const lnk = join(t, 'lnk'); mkdir755(lnk); symlinkSync(real, join(lnk, 'meta.sqlite3'));
    expect(refusalOf(rootPurgeRefusal(lnk, [], me))).toMatch(/no root-owned meta/);
    if (me === 0) {
      const foreign = join(t, 'foreign'); mkdir755(foreign); writeFileSync(join(foreign, 'meta.sqlite3'), 'x');
      chownSync(join(foreign, 'meta.sqlite3'), 65534, 65534);
      expect(refusalOf(rootPurgeRefusal(foreign, []))).toMatch(/no root-owned meta/);
    }
    const up = join(t, 'up'), data = join(up, 'data');
    mkdir755(up); mkdir755(data); writeFileSync(join(data, 'meta.sqlite3'), 'x');
    chmodSync(data, 0o775);
    expect(refusalOf(rootPurgeRefusal(data, [], me))).toMatch(/data is group- or world-writable/);
    chmodSync(data, 0o755); chmodSync(up, 0o777);
    expect(refusalOf(rootPurgeRefusal(data, [], me))).toMatch(/up is group- or world-writable/);
    chmodSync(up, 0o755);
    expect('real' in rootPurgeRefusal(data, [], me)).toBe(true);
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('purgeData with a vetted identity refuses a dir swapped after the check, and removes the one it vetted', () => {
  const t = mkdtempSync(join(tmpdir(), 'cm-purge-swap-'));
  try {
    const dir = join(t, 'data'); mkdirSync(dir); writeFileSync(join(dir, 'meta.sqlite3'), 'x');
    const id = { dev: lstatSync(dir).dev, ino: lstatSync(dir).ino };
    renameSync(dir, join(t, 'old')); mkdirSync(dir); writeFileSync(join(dir, 'precious'), 'p');
    purgeData(dir, id);
    expect(existsSync(join(dir, 'precious'))).toBe(true);
    rmSync(dir, { recursive: true }); symlinkSync(join(t, 'old'), dir);
    purgeData(dir, id);                              // same inode behind a symlink: still refused, not followed
    expect(existsSync(join(t, 'old', 'meta.sqlite3'))).toBe(true);
    rmSync(dir); renameSync(join(t, 'old'), dir);
    purgeData(dir, id);
    expect(existsSync(dir)).toBe(false);
  } finally { rmSync(t, { recursive: true, force: true }); }
});
