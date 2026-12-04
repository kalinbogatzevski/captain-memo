// The Claude account dirs of this host. A second Claude login is kept in a sibling dir of ~/.claude and run as
// `CLAUDE_CONFIG_DIR=~/.claude-b claude`: its sessions register in ~/.claude-b/sessions and its transcripts land in
// ~/.claude-b/projects, while the worker runs without that variable and would read ~/.claude alone. Every reader of
// Claude sessions or transcripts walks the one list below, so a session of any account is seen.

import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

// An account is chosen by its basename, never by a path: ~/.claude, plus each ~/.claude-<name> that holds a
// .credentials.json or a .claude.json (Claude Code writes .claude.json into CLAUDE_CONFIG_DIR on first run; macOS keeps
// the token in the Keychain, so it may be the only marker there). A settings.json alone does not count: another tool's
// folder can match the name and hold one (claude-mem's ~/.claude-mem does), and it is not a Claude login.
export const CLAUDE_ACCOUNT_RE = /^\.claude(-[A-Za-z0-9_][A-Za-z0-9_.-]{0,39})?$/;
export function claudeAccounts(env: { home: string; exists(path: string): boolean }, homeEntries: readonly string[]): string[] {
  return homeEntries.filter((n) => CLAUDE_ACCOUNT_RE.test(n)
    && (n === '.claude' || env.exists(join(env.home, n, '.credentials.json')) || env.exists(join(env.home, n, '.claude.json')))).sort();
}
/** A Claude account's config dir, absolute, and its account name (the dir's basename, e.g. ".claude-b"). */
export interface ClaudeAccountDir { account: string; dir: string }
// This process's own config dir first (CLAUDE_CONFIG_DIR || ~/.claude, the one dir read before; kept even when absent or
// outside home, so a home that cannot be listed still yields it), then claudeAccounts(), deduplicated by real path so a
// symlinked account is read once.
// COST (measured Dec 2026, a home of 104 entries, 2 accounts): 0.36 ms uncached (one readdir of home, up to 3 stats per
// .claude-* entry, a realpath per dir), 3 µs cached. It runs on the native-usage poll, so it is cached 30 s, keyed by
// home + own dir: a test switches CLAUDE_CONFIG_DIR inside one process, and an unkeyed cache would hand it the old list.
// ponytail: an account dir created after boot reaches the readers within 30 s.
const ACCOUNT_DIRS_TTL_MS = 30_000;
let accountDirsCache: { key: string; at: number; dirs: ClaudeAccountDir[] } | undefined;
export function claudeAccountDirs(home: string = homedir(), env: Record<string, string | undefined> = process.env, now: number = Date.now()): ClaudeAccountDir[] {
  const own = resolve(env.CLAUDE_CONFIG_DIR || join(home, '.claude'));
  const key = `${home}\n${own}`;
  if (accountDirsCache?.key === key && now - accountDirsCache.at < ACCOUNT_DIRS_TTL_MS) return accountDirsCache.dirs;
  let entries: string[] = [];
  try { entries = readdirSync(home); } catch { /* no home listing: this process's own dir alone */ }
  const seen = new Set<string>();
  const dirs: ClaudeAccountDir[] = [];
  for (const dir of [own, ...claudeAccounts({ home, exists: existsSync }, entries).map((n) => join(home, n))]) {
    let real = dir;
    try { real = realpathSync(dir); } catch { /* not there yet: by its own path */ }
    if (seen.has(real)) continue;
    seen.add(real);
    dirs.push({ account: basename(dir), dir });
  }
  accountDirsCache = { key, at: now, dirs };
  return dirs;
}
/** The session registry (<dir>/sessions) of every Claude account, own account first. */
export function claudeSessionsDirs(): string[] { return claudeAccountDirs().map((a) => join(a.dir, 'sessions')); }
