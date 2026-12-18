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
const passwd = (who: string): string => { const g = Bun.spawnSync(['getent', 'passwd', who]); return g.exitCode === 0 ? g.stdout.toString().split(':')[5]?.trim() ?? '' : ''; };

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
  if (process.getuid?.() === 0) return;
  expect(invokingAccount(process.getuid!(), 'daemon').home).toBe(homedir());
  expect(invokingAccount(null, undefined).home).toBe(homedir());   // Windows: no uid
});

test('backstop: root refuses to edit a home root does not own; anyone else, or a root-owned home, passes', () => {
  const mine = mkdtempSync(join(tmpdir(), 'cm-foreign-'));
  try {
    if (process.getuid?.() !== 0) expect(rootInForeignHome(0, mine)).toMatch(/refusing to edit .* as root: it is owned by uid \d+/);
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

test('root does no user-mode removal in a home it does not own, even through a symlinked ~/.captain-memo', () => {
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

test('--purge as root (no sudo) deletes only a data dir root owns, symlinks resolved; anyone else purges their own', () => {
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

test('rootPurgeRefusal: no symlink, no /, no home, no dir without meta.sqlite3/observations.db', () => {
  const t = mkdtempSync(join(tmpdir(), 'cm-purge-evidence-'));
  try {
    const etc = join(t, 'etc'); mkdirSync(etc); writeFileSync(join(etc, 'passwd'), 'x');
    const data = join(t, 'data'); mkdirSync(data); writeFileSync(join(data, 'observations.db'), 'x');
    const link = join(t, 'link'); symlinkSync(data, link);
    const home = join(t, 'home'); mkdirSync(home); writeFileSync(join(home, 'meta.sqlite3'), 'x');
    expect(rootPurgeRefusal(etc, [])).toMatch(/no meta\.sqlite3 or observations\.db/);
    expect(rootPurgeRefusal(link, [])).toMatch(/is a symlink/);
    expect(rootPurgeRefusal('/', [])).toMatch(/it is \//);
    expect(rootPurgeRefusal(home, [home])).toMatch(/home directory/);
    expect(rootPurgeRefusal(join(t, 'gone'), [])).toMatch(/not readable/);
    // Evidence present: only the ownership check is left, which a non-root owner fails and root passes.
    if (process.getuid?.() === 0) expect(rootPurgeRefusal(data, [])).toBeNull();
    else expect(rootPurgeRefusal(data, [])).toMatch(/owned by uid/);
  } finally { rmSync(t, { recursive: true, force: true }); }
});
