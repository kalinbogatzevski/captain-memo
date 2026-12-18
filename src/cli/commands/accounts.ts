// `captain-memo accounts pick` — which Claude account a new session on this machine should run under (#1646, 5 Dec 2026).
// stdout: the account dir only (absolute, e.g. /home/me/.claude-b); stderr: one reason per account, then the status-line setup
// hint when an account has no usage figures; exit 3: no account has room
// (start nothing). The same contract as the owner's lane-launcher picker it replaces. No worker and no fleet needed: it
// reads each account's rate-limits.json (written only by the bundled status line) and .credentials.json directly.
import { basename, dirname, join, resolve } from 'node:path';
import { CLAUDE_ACCOUNT_RE } from '../../shared/claude-accounts.ts';
import { hostClaudeAccountEnv, pickFromHost } from '../../shared/claude-account-pick.ts';

const USAGE = 'usage: captain-memo accounts pick   (env CAPTAIN_MEMO_ACCOUNT_RESERVE_PCT=15, CAPTAIN_MEMO_ACCOUNT_STALE_MARGIN_PCT=5, CAPTAIN_MEMO_ACCOUNT_RESERVE_RELEASE_H=24)';

export function accountsCommand(args: string[]): number {
  if (args[0] !== 'pick' || args.length > 1) { console.error(USAGE); return 2; }
  const { env, entries } = hostClaudeAccountEnv();
  const home = env.home;
  // Own = this shell's account (a tie goes to it): CLAUDE_CONFIG_DIR when it is an account dir in the home folder, else ~/.claude.
  const cfg = process.env.CLAUDE_CONFIG_DIR ? resolve(process.env.CLAUDE_CONFIG_DIR) : '';
  const own = cfg && dirname(cfg) === home && CLAUDE_ACCOUNT_RE.test(basename(cfg)) ? basename(cfg) : '.claude';
  const pick = pickFromHost(env, entries, own, Date.now());
  console.error(pick.reasons.length ? pick.reasons.join('\n') : 'none: no Claude account is logged in on this machine');
  if (pick.hint) console.error(pick.hint);
  if (!pick.account) return 3;
  process.stdout.write(join(home, pick.account) + '\n');
  return 0;
}
