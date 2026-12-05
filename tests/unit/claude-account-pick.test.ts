// Claude account picker (homework #1646): the lane launcher's picker cases, ported, plus the auto rule and the session note.
import { test, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { judgeAccount, pickClaudeAccount, autoClaudeAccount, accountPickOptions, claudeAccountsNote, WEEK_S, type ClaudeAccountUsage } from '../../src/shared/claude-account-pick.ts';

const now = 1_800_000_000, h = 3600;
const O = { reserve: 15, margin: 5 };
const u = (week?: [number, number] | null, five?: [number, number] | null, age = 0): ClaudeAccountUsage =>
  ({ seven_day: week ? { used_pct: week[0], resets_at: now + week[1] } : null, five_hour: five ? { used_pct: five[0], resets_at: now + five[1] } : null, read_at: now - age });
const j = (x: ClaudeAccountUsage | null, o = O) => judgeAccount(x, now, o);
const who = (a: ClaudeAccountUsage | null, b: ClaudeAccountUsage | null, own = '.claude') =>
  pickClaudeAccount([{ account: '.claude', usage: a }, { account: '.claude-b', usage: b }], own, now, O).account;

test('judgeAccount: the pick_account.py rules', () => {
  expect(j(u([99, 10 * h - 3 * WEEK_S]))!.score).toBe(8.5);            // weekly reset weeks past: used 0, rolled by 7 days
  expect(j(u([50, 60]))!.score).toBe(35);                                // hours clamp to 1
  expect(j(u([85, h])).state).toBe('full');                              // score 0 is no room
  expect(j(u([10, h], [90, h])).state).toBe('room');                     // 5h exactly 90 is not skipped
  expect(j(u([10, h], [90.1, h])).state).toBe('full');                   // 5h over 90 is skipped
  expect(j(u([10, h], [99, -1])).state).toBe('room');                    // 5h reset in the past counts as 0
  expect(j(u([10, h])).reason).toContain('5h unknown');                  // null five_hour is no skip
  expect(j(u([82, h], null, 29 * 60)).state).toBe('room');               // fresh 82 has room
  const stale = j(u([82, h], null, 2 * h));
  expect(stale.state).toBe('full'); expect(stale.reason).toContain('stale 2h00m');
  expect(j(u([10, h], [87, h], h)).state).toBe('full');                  // the stale margin applies to the 5h skip
  expect(j(u([82, h], null, h), { reserve: 15, margin: 0 }).state).toBe('room');
  expect(j(u([90, h]), { reserve: 0, margin: 5 }).state).toBe('room');
  expect(j(u(null, [10, h])).state).toBe('unknown');                     // null seven_day is unknown
  expect(j(null).state).toBe('unknown');                                 // no file / unreadable
});

test('pickClaudeAccount: score, tie to own, unknowns, none', () => {
  expect(who(u([60, 10 * h]), u([10, 100 * h]), '.claude-b')).toBe('.claude');   // sooner reset beats less used
  expect(who(u([60, 10 * h]), u([60, 10 * h]), '.claude')).toBe('.claude');
  expect(who(u([60, 10 * h]), u([60, 10 * h]), '.claude-b')).toBe('.claude-b');
  expect(who(null, u([80, 100 * h]))).toBe('.claude-b');                         // unknown (even own) never beats known room
  expect(who(null, u([90, h]))).toBe('.claude');                                 // no known room, own unknown: own
  expect(who(null, u([90, h]), '.claude-b')).toBeNull();                         // own known and full: none
  expect(who(u(null, [95, h]), u([90, h]))).toBeNull();                          // own unknown but 5h over 90: none
  const none = pickClaudeAccount([{ account: '.claude', usage: u([90, h]) }], '.claude', now, O);
  expect(none.reasons.at(-1)).toMatch(/^none: /);
});

test('autoClaudeAccount: only with two logged-in accounts, never on Windows; env options', () => {
  const home = mkdtempSync(join(tmpdir(), 'cm-pick-'));
  const env = { home, env: {} as Record<string, string | undefined>, exists: existsSync, readFile: (p: string) => { try { return readFileSync(p, 'utf8'); } catch { return null; } } };
  const login = (d: string) => { mkdirSync(join(home, d), { recursive: true }); writeFileSync(join(home, d, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 't', refreshToken: 'r', expiresAt: (now + h) * 1000 } })); };
  login('.claude');
  expect(autoClaudeAccount(env, ['.claude'], '.claude', now * 1000, 'linux')).toBeNull();
  login('.claude-b');
  writeFileSync(join(home, '.claude-b', 'rate-limits.json'), JSON.stringify({ account: '.claude-b', five_hour: null, seven_day: { used_pct: 10, resets_at: now + 10 * h }, read_at: now }));
  const p = autoClaudeAccount(env, ['.claude', '.claude-b', '.claude-mem'], '.claude', now * 1000, 'linux');
  expect(p?.account).toBe('.claude-b');
  expect(p?.reasons[0]).toMatch(/^\.claude: unknown/);
  expect(autoClaudeAccount(env, ['.claude', '.claude-b'], '.claude', now * 1000, 'win32')).toBeNull();
  expect(claudeAccountsNote(env, ['.claude', '.claude-b'], now * 1000, false, 'linux')).toContain('captain-memo accounts pick');
  expect(claudeAccountsNote(env, ['.claude'], now * 1000, false, 'linux')).toBe('');
  expect(accountPickOptions({ CAPTAIN_MEMO_ACCOUNT_RESERVE_PCT: '20', CAPTAIN_MEMO_ACCOUNT_STALE_MARGIN_PCT: 'x' })).toEqual({ reserve: 20, margin: 5 });
});
