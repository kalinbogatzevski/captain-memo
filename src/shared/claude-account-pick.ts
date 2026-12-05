// The Claude account a new session should run under (homework #1646, 5 Dec 2026): the most room left per hour until the
// weekly reset, 15% kept back for the owner. Ported from the owner's own lane launcher, so every launcher on the machine
// keeps ONE rule. Shared, not under federation/: balancing the accounts of one machine needs no fleet, and both release
// lines ship the `captain-memo accounts pick` CLI and the session-start note; the federation line also uses it when
// native_session_open or a homework job starts a session without a named account.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CLAUDE_ACCOUNT_RE, claudeAccounts } from './claude-accounts.ts';

/** What the readers here need from the host: the federation line's AiProbeEnv satisfies it. */
export interface ClaudeAccountEnv {
  home: string;
  env: Record<string, string | undefined>;
  readFile(path: string): string | null;
  exists(path: string): boolean;
}

/** This machine's real files, and the entries of its home folder (the account dirs are found there). */
export function hostClaudeAccountEnv(home: string = homedir()): { env: ClaudeAccountEnv; entries: string[] } {
  let entries: string[] = [];
  try { entries = readdirSync(home); } catch { /* no listing: no accounts to choose from */ }
  return {
    env: { home, env: process.env, readFile: (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } }, exists: (p) => existsSync(p) },
    entries,
  };
}

const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' ? v as Record<string, unknown> : null);
const str = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

/** One rate-limit window as Claude Code hands it to the status line: used percent, reset as epoch seconds. */
export interface ClaudeUsageWindow { used_pct: number; resets_at: number }
/** An account's last rate-limit figures, written by the status line (extras/statusline) into
 *  ~/<account>/rate-limits.json, at most once a minute, whenever a session of that account renders it.
 *  Passed through as written: read_at says how old it is, and a resets_at in the past means that window has reset since.
 *  null = no file or not this shape. */
export interface ClaudeAccountUsage { five_hour: ClaudeUsageWindow | null; seven_day: ClaudeUsageWindow | null; read_at: number }
function usageWindow(v: unknown): ClaudeUsageWindow | null {
  const used = rec(v)?.used_pct; const at = rec(v)?.resets_at;
  return typeof used === 'number' && Number.isFinite(used) && typeof at === 'number' && Number.isFinite(at) ? { used_pct: used, resets_at: at } : null;
}
export function claudeAccountUsage(env: Pick<ClaudeAccountEnv, 'home' | 'readFile'>, account: string): ClaudeAccountUsage | null {
  if (!CLAUDE_ACCOUNT_RE.test(account)) return null;
  let j: Record<string, unknown> | null = null;
  try { j = rec(JSON.parse(env.readFile(join(env.home, account, 'rate-limits.json')) ?? 'null')); } catch { return null; }
  const readAt = j?.read_at;
  if (typeof readAt !== 'number' || !Number.isFinite(readAt)) return null;
  const five = usageWindow(j!.five_hour); const seven = usageWindow(j!.seven_day);
  return five || seven ? { five_hour: five, seven_day: seven, read_at: readAt } : null;
}

export type ClaudeLoginState = 'usable' | 'expired' | 'signed_out' | 'unreadable';
/** The login state of one .credentials.json: claudeAiOauth.{accessToken, expiresAt (ms), refreshToken}. A past expiresAt with a
 *  refreshToken is still usable (the CLI refreshes silently); no file = signed out; present but empty, unreadable or malformed
 *  = unreadable. The federation line's claude detector uses this same rule. */
export function claudeCredsFreshness(env: Pick<ClaudeAccountEnv, 'readFile' | 'exists'>, credsPath: string, nowMs: number): ClaudeLoginState {
  const raw = env.readFile(credsPath);
  if (raw == null) return env.exists(credsPath) ? 'unreadable' : 'signed_out';
  if (!raw.trim()) return 'unreadable';
  let json: unknown;
  try { json = JSON.parse(raw); } catch { return 'unreadable'; }
  const oauth = rec(rec(json)?.claudeAiOauth);
  if (!str(oauth?.accessToken)) return 'signed_out';
  const exp = oauth!.expiresAt;
  if (typeof exp !== 'number' || exp > nowMs) return 'usable';
  return str(oauth!.refreshToken) ? 'usable' : 'expired';
}

export const WEEK_S = 7 * 86400;
/** Figures older than this get the stale margin added (the status line writes only while a session of that account renders it). */
export const ACCOUNT_STALE_S = 30 * 60;
/** A 5-hour window used above this is skipped: a new session there would stall within the hour. */
export const FIVE_HOUR_SKIP_PCT = 90;

export interface AccountPickOptions { reserve: number; margin: number }
/** CAPTAIN_MEMO_ACCOUNT_RESERVE_PCT (15: weekly share kept for the owner's own use), CAPTAIN_MEMO_ACCOUNT_STALE_MARGIN_PCT (5). */
export function accountPickOptions(env: Record<string, string | undefined>): AccountPickOptions {
  const num = (v: string | undefined, d: number): number => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) ? n : d; };
  return { reserve: num(env.CAPTAIN_MEMO_ACCOUNT_RESERVE_PCT, 15), margin: num(env.CAPTAIN_MEMO_ACCOUNT_STALE_MARGIN_PCT, 5) };
}

export interface AccountJudgement { state: 'room' | 'full' | 'unknown'; score: number | null; reason: string }

/** One account: score = (100 - reserve - weekly used) / max(1, hours to the weekly reset). A reset in the past = used 0 (the
 *  weekly one rolls on by whole weeks). No five_hour = unknown there (Ultra plans have none), neither 0 nor a skip. No weekly
 *  figure = unknown overall. */
export function judgeAccount(usage: ClaudeAccountUsage | null, nowS: number, o: AccountPickOptions): AccountJudgement {
  if (!usage) return { state: 'unknown', score: null, reason: 'unknown: no usage figures (no rate-limits.json, or unreadable)' };
  const age = nowS - usage.read_at;
  const extra = age > ACCOUNT_STALE_S ? o.margin : 0;
  const note = extra ? `, stale ${Math.floor(age / 3600)}h${String(Math.floor((age % 3600) / 60)).padStart(2, '0')}m (+${o.margin} margin)` : '';
  let fiveTxt = '5h unknown';
  if (usage.five_hour) {
    const used = usage.five_hour.resets_at <= nowS ? 0 : usage.five_hour.used_pct + extra;
    fiveTxt = `5h ${used}%`;
    if (used > FIVE_HOUR_SKIP_PCT) return { state: 'full', score: null, reason: `skipped: ${fiveTxt} is over ${FIVE_HOUR_SKIP_PCT}%${note}` };
  }
  const week = usage.seven_day;
  if (!week) return { state: 'unknown', score: null, reason: `unknown: no weekly figure or reset time${note}` };
  let reset = week.resets_at, used = week.used_pct + extra;
  if (reset <= nowS) { used = 0; reset += (Math.floor((nowS - reset) / WEEK_S) + 1) * WEEK_S; }
  const hours = (reset - nowS) / 3600;
  const score = (100 - o.reserve - used) / Math.max(1, hours);
  const state = score > 0 ? 'room' : 'full';
  return { state, score, reason: `${state === 'room' ? 'room' : 'no room'}: week ${used}%, resets in ${hours.toFixed(1)}h, ${fiveTxt}, score ${score.toFixed(3)}${note}` };
}

export interface AccountPick { account: string | null; reasons: string[] }

/** The highest score with room wins (tie: own). An unknown account never beats a known one with room; with no known room the
 *  own account is used when it is unknown. Otherwise null: start nothing and say why. */
export function pickClaudeAccount(cands: ReadonlyArray<{ account: string; usage: ClaudeAccountUsage | null }>, own: string, nowS: number, o: AccountPickOptions): AccountPick {
  const seen = cands.map((c) => ({ account: c.account, ...judgeAccount(c.usage, nowS, o) }));
  const reasons = seen.map((s) => `${s.account}: ${s.reason}`);
  const room = seen.filter((s) => s.state === 'room');
  if (room.length) {
    const best = room.reduce((b, s) => (s.score! > b.score! || (s.score === b.score && s.account === own) ? s : b));
    return { account: best.account, reasons };
  }
  const mine = seen.find((s) => s.account === own);
  if (mine?.state === 'unknown') return { account: own, reasons: [...reasons, `no known account has room: using the own account ${own}, usage unknown`] };
  return { account: null, reasons: [...reasons, `none: no Claude account has room for a new session (own: ${own}); start nothing, tell the owner`] };
}

/** The logged-in Claude accounts of this host, by native_session_open's rule (macOS keeps the token in the Keychain, so there
 *  a missing file is not proof of signed out). */
export function pickableClaudeAccounts(env: ClaudeAccountEnv, homeEntries: readonly string[], nowMs: number, platform: string = process.platform): string[] {
  return claudeAccounts(env, homeEntries).filter((a) => {
    const s = claudeCredsFreshness(env, join(env.home, a, '.credentials.json'), nowMs);
    return s === 'usable' || (s === 'signed_out' && platform === 'darwin');
  });
}

/** Every logged-in account of this host, judged. */
export function pickFromHost(env: ClaudeAccountEnv, homeEntries: readonly string[], own: string, nowMs: number, platform: string = process.platform): AccountPick {
  const accounts = pickableClaudeAccounts(env, homeEntries, nowMs, platform);
  return pickClaudeAccount(accounts.map((account) => ({ account, usage: claudeAccountUsage(env, account) })), own, Math.floor(nowMs / 1000), accountPickOptions(env.env));
}

/** The pick for a session the captain starts without a named account, or null when there is nothing to choose: one account or
 *  fewer logged in, or Windows (a second account is unsupported for native sessions there). */
export function autoClaudeAccount(env: ClaudeAccountEnv, homeEntries: readonly string[], own: string, nowMs: number, platform: string = process.platform): AccountPick | null {
  if (platform === 'win32' || pickableClaudeAccounts(env, homeEntries, nowMs, platform).length < 2) return null;
  return pickFromHost(env, homeEntries, own, nowMs, platform);
}

/** The session-start note: '' unless more than one account is logged in. `starts` adds what the captain does by itself
 *  (federation line: native_session_open and homework jobs). */
export function claudeAccountsNote(env: ClaudeAccountEnv, homeEntries: readonly string[], nowMs: number, starts = false, platform: string = process.platform): string {
  if (platform === 'win32') return '';
  const accounts = pickableClaudeAccounts(env, homeEntries, nowMs, platform);
  if (accounts.length < 2) return '';
  return [
    `## Claude accounts on this machine: ${accounts.join(', ')}`,
    '- Before you start another Claude session here (tmux, a terminal, a lane), run `captain-memo accounts pick`: it prints the account dir with the most room left per hour until its weekly reset (15% kept for the owner) and its reasons; exit 3 = no account has room, start nothing and say so.',
    '- Start it as `CLAUDE_CONFIG_DIR=<that dir> claude ...`, except ~/.claude: leave CLAUDE_CONFIG_DIR unset for that one.',
    ...(starts ? ['- `native_session_open` and homework jobs pick by themselves when you name no `claude_account`; a homework job waits while no account has room.'] : []),
  ].join('\n');
}
