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

test('without --purge the kept-data line names the invoking user\'s dir, not the HOME sudo reset to root\'s', () => {
  // Another account stands in for the invoker (we are not root here): its passwd home must win over HOME. A subprocess so
  // DATA_DIR (computed at import from HOME) sees the different HOME.
  const invoker = 'daemon';
  const g = Bun.spawnSync(['getent', 'passwd', invoker]);
  const invokerHome = g.exitCode === 0 ? g.stdout.toString().split(':')[5]?.trim() : '';
  if (!invokerHome) return; // no getent / no such account: nothing to compare against
  const fakeHome = mkdtempSync(join(tmpdir(), 'cm-roothome-'));
  const env: Record<string, string | undefined> = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, SUDO_USER: invoker };
  delete env.CAPTAIN_MEMO_DATA_DIR;
  const mod = JSON.stringify(join(import.meta.dir, '../../src/cli/commands/uninstall.ts'));
  const r = Bun.spawnSync(['bun', '-e', `import { purgeOrKeepData } from ${mod}; purgeOrKeepData(false);`], { env, timeout: 60000 });
  const out = r.stdout.toString();
  rmSync(fakeHome, { recursive: true, force: true });
  expect(out).toContain(join(invokerHome, '.captain-memo'));
  expect(out).not.toContain(fakeHome);
});

// Under sudo the unwire step edited the invoking user's dotfiles as root (a symlink in ~/.cursor, ~/.codex ... is then followed
// by a root write). It runs as SUDO_USER, once: the unprivileged parent does it, the `sudo ... --system-only` child does not.
import { unwirePlan, uninstallCommand } from '../../src/cli/commands/uninstall.ts';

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
