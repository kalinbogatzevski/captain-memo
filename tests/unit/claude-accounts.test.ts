// tests/unit/claude-accounts.test.ts — which Claude account dirs of a host the session and transcript readers walk.
import { test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { claudeAccounts, claudeAccountDirs } from '../../src/shared/claude-accounts.ts';

test('claudeAccounts: ~/.claude and each ~/.claude-<name> holding credentials or .claude.json; a settings.json alone (~/.claude-mem) is not an account', () => {
  const home = join('/', 'home', 'cap');
  const files = new Set([
    join(home, '.claude-b', '.credentials.json'),
    join(home, '.claude-old', 'settings.json'),
    join(home, '.claude-mem', 'settings.json'),
    join(home, '.claude-mac', '.claude.json'),
  ]);
  const env = { home, exists: (p: string) => files.has(p) };
  expect(claudeAccounts(env, ['.claude', '.claude-b', '.claude-old', '.claude-mem', '.claude-empty', '.claude.json', '.claude-x/..', 'claude', '.claude-', '.claude-mac']))
    .toEqual(['.claude', '.claude-b', '.claude-mac']);
});

test('claudeAccountDirs: own config dir first (even outside home), then each signed-in ~/.claude-*, a symlinked account once', () => {
  const home = mkdtempSync(join(tmpdir(), 'cm-home-'));
  try {
    mkdirSync(join(home, '.claude'));
    mkdirSync(join(home, '.claude-b')); writeFileSync(join(home, '.claude-b', '.claude.json'), '{}');
    mkdirSync(join(home, '.claude-x'));                                   // no login marker: not an account
    symlinkSync(join(home, '.claude-b'), join(home, '.claude-link'), 'junction');   // the same account under a second name (a junction on Windows)
    const outside = join(home, 'elsewhere', 'cfg');
    expect(claudeAccountDirs(home, { CLAUDE_CONFIG_DIR: outside }, 1)).toEqual([
      { account: 'cfg', dir: outside }, { account: '.claude', dir: join(home, '.claude') }, { account: '.claude-b', dir: join(home, '.claude-b') },
    ]);
    // Unset: ~/.claude is the own dir, listed once.
    expect(claudeAccountDirs(home, {}, 2).map((d) => d.account)).toEqual(['.claude', '.claude-b']);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
