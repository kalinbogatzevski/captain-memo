// The `claude account usage` row: with more than one Claude account logged in, doctor says which ones have no usage figures
// (the bundled status line is their only writer) or only old ones.
import { test, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { claudeAccountUsageVerdict } from '../../src/cli/commands/doctor.ts';
import { statusLineHint } from '../../src/shared/claude-account-pick.ts';

const now = 1_800_000_000;
const fig = (age: number) => ({ five_hour: null, seven_day: { used_pct: 10, resets_at: now + 3600 }, read_at: now - age });
const SCRIPT = '/opt/cm/extras/statusline/statusline-command.sh';

test('silent with one account or none', () => {
  expect(claudeAccountUsageVerdict([], now, SCRIPT)).toBeNull();
  expect(claudeAccountUsageVerdict([{ account: '.claude', usage: null, gap: 'missing' }], now, SCRIPT)).toBeNull();
});

test('PASS when every account has fresh figures, with their ages', () => {
  const c = claudeAccountUsageVerdict([{ account: '.claude', usage: fig(120) }, { account: '.claude-b', usage: fig(29 * 60) }], now, SCRIPT)!;
  expect(c.status).toBe('PASS');
  expect(c.name).toBe('claude account usage');
  expect(c.detail).toBe('.claude figures 0h02m old · .claude-b figures 0h29m old');
});

test('WARN naming the accounts without figures, the setup hint as remedy', () => {
  const c = claudeAccountUsageVerdict([
    { account: '.claude', usage: fig(60) }, { account: '.claude-b', usage: null, gap: 'missing' }, { account: '.claude-c', usage: null, gap: 'invalid' },
  ], now, SCRIPT)!;
  expect(c.status).toBe('WARN');
  expect(c.detail).toBe('.claude figures 0h01m old · .claude-b no rate-limits.json · .claude-c rate-limits.json unreadable');
  expect(c.remedy).toBe(statusLineHint(['.claude-b', '.claude-c'], SCRIPT).replace(/\n/g, '\n    '));
  expect(c.remedy).toContain('~/.claude-b/settings.json and ~/.claude-c/settings.json');
});

test('old figures PASS with their age: an idle account has them, and the pick adds a margin', () => {
  const c = claudeAccountUsageVerdict([{ account: '.claude', usage: fig(60) }, { account: '.claude-b', usage: fig(3 * 3600) }], now, SCRIPT)!;
  expect(c.status).toBe('PASS');
  expect(c.detail).toContain('.claude-b figures 3h00m old');
});

test('wired: doctor runs the row', () => {
  const src = readFileSync(join(import.meta.dir, '../../src/cli/commands/doctor.ts'), 'utf-8');
  expect(src.slice(src.indexOf('export async function doctorCommand('))).toContain('  checkClaudeAccountUsage();');
});
