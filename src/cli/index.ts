import { statusCommand } from './commands/status.ts';
import { statsCommand } from './commands/stats.ts';
import { reindexCommand } from './commands/reindex.ts';
import { workerErrorReason } from './client.ts';
import { vacuumCommand } from './commands/vacuum.ts';
import { upgradeCommand } from './commands/upgrade.ts';
import { observationCommand } from './commands/observation.ts';
import { captureCommand } from './commands/capture.ts';
import { restoreCommand } from './commands/restore.ts';
import { backupCommand } from './commands/backup.ts';
import { configCommand } from './commands/config.ts';
import { installHooksCommand } from './commands/install-hooks.ts';
import { installCommand } from './commands/install.ts';
import { connectCommand } from './commands/connect.ts';
import { ADAPTERS } from './cross-ai.ts';
import { uninstallCommand } from './commands/uninstall.ts';
import { doctorCommand } from './commands/doctor.ts';
import { accountsCommand } from './commands/accounts.ts';
import { usageCommand } from './commands/usage-tasks.ts';
import { queueCommand } from './commands/queue.ts';
import { maintenanceCommand } from './commands/maintenance.ts';
import { inspectClaudeMemCommand } from './commands/inspect-claude-mem.ts';
import { migrateFromClaudeMemCommand } from './commands/migrate-from-claude-mem.ts';
import { dreamCommand } from './commands/dream.ts';
import { dedupCommand } from './commands/dedup.ts';
import { supersedeCommand } from './commands/supersede.ts';
import { themeCommand } from './commands/theme.ts';
import { consolidateCommand } from './commands/consolidate.ts';
import { rememberCommand } from './commands/remember.ts';
import { forgetCommand } from './commands/forget.ts';
import { promoteCommand } from './commands/promote.ts';
import { watchCommand } from './commands/watch.ts';
import { topCommand } from './commands/top.ts';
import { workerWatchdogCommand } from './commands/worker-watchdog.ts';
import { restartCommand } from './commands/restart.ts';
import { skillCommand } from './commands/skill.ts';
import { capabilityCommand } from './commands/capability.ts';
import { gatewayCommand } from './commands/gateway.ts';
import { evalCommand } from './commands/eval.ts';
import { printBanner } from './banner.ts';
import { VERSION } from '../shared/version.ts';
import { WorkerCallError } from '../shared/worker-call.ts';
import { MANUAL_START_HINT } from '../shared/worker-control.ts';

const HELP = `captain-memo — local memory layer for Claude Code

Usage:
  captain-memo <command> [args]

Commands:
  status       Check whether the worker is running and reachable (--json)
  stats        Print corpus statistics (chunk counts by channel) (--json)
  reindex      Re-embed corpus content (optionally scoped to a channel)
  remember     Persist a curated memory entry (--type, body via --body/--file/stdin)
  skill        list — browse synchronized virtual skills (--source, --limit, --json)
  capability   list | recommend — discover runtime-owned plugin capabilities
  forget       Delete a memory (<doc_id|path>), or what was recorded in a window (--last 30m|2h, --today) or one observation (observation:<doc_id>); --dry-run, --yes
  promote      Shadow-run the promotion judge over real observations (--shadow, --report)
  vacuum       Reclaim disk after deletions/reindex (SQLite VACUUM; worker must be stopped)
  upgrade      Bring the corpus up to the current chunker shape (reindex + vacuum, end-to-end)
  observation  list|sunk|flush — manage observations (sunk: list dormant/archived; --archived)
  capture      status | backfill — cross-AI capture: which tools' sessions are being ingested; backfill ingests the history from before capture was on
  queue        dedupe | retry — repair the observation queue (dry run; --apply, --limit N)
  maintenance  Report, and with --apply remove, what the databases and plugin cache carry that nothing needs (--retention-days N, --grace-days N)
  restore      Re-surface a sunk (dormant/archived) observation: restore <id>
  backup       create | restore | info — portable memory archive (move/restore a captain's memories)
  gateway      pair | list | revoke — pair a second device (phone, another machine) to this corpus
  config       show — print effective config (env + defaults, secrets masked)
  install      Interactive wizard — installs everything (embedder, worker, plugin)
  connect      Wire other AI tools to the shared worker: ${ADAPTERS.map((a) => a.id).join(', ')} (--list)
  uninstall    Clean removal of everything (--purge for data too)
  accounts     pick — the Claude account a new session should run under (most room until its weekly reset, from the usage figures the bundled status line writes; exit 3 = none)
  usage        tasks — tokens and list-price cost per finished task (closed homework, landed commit), kind x size, before vs after --split (--since 14d, --units, --json)
  doctor       Health probe across embedder / worker / plugin
  restart      Restart the local worker (reload config / recover). --force to hard-stop
  install-hooks Register hooks manually (advanced — \`install\` does this for you)
  inspect-claude-mem  Print row counts of ~/.claude-mem/claude-mem.db (read-only).
  migrate-from-claude-mem  One-time migration of ~/.claude-mem/claude-mem.db (read-only)
  dream        Preview Local Dreaming clusters (read-only; --dry-run only in v1)
  dedup        Fold near-duplicate observations together (dry-run by default; --apply, --undo [--member|--run|--since], --runs, --refold-blocks, --allow-refold)
  supersede    list | undo <id> — inspect open supersede links and reverse them
  theme        list | show <id> | undo <id> — inspect machine-written themes and reverse them
  consolidate  run a consolidation pass now, without waiting for the idle window
  eval         Run the search-quality eval harness (seed | run --profile=legacy,v2)
  top          Interactive live stats (htop-style: sort, filter, drill); press ? in-app
  watch        Deprecated alias for \`top\`
  version      Print the installed version (also --version)
  help         Show this message

Examples:
  captain-memo status
  captain-memo stats
  captain-memo reindex --channel memory
  captain-memo reindex --force
  captain-memo remember --type decision --body "We standardized on Bun"
  echo "long note" | captain-memo remember --type reference --name "API notes"
  captain-memo observation list --limit 50
  captain-memo observation flush --session ses_abc
  captain-memo config show
  captain-memo backup create --out ~/cm-backup.tar.gz
  captain-memo backup restore ~/cm-backup.tar.gz --force
`;

/** Turn an uncaught command error into an actionable message. A dead/unreachable
 *  worker is the common case for recovery commands (restore, stats, top…) — surface
 *  the start hint instead of a raw stack trace. Returns the process exit code. */
function reportCliError(err: unknown): number {
  const msg = err instanceof Error ? err.message : String(err);
  if (err instanceof WorkerCallError && err.kind === 'unconfirmed') {
    // A non-idempotent write the worker may still be finishing: say so, never "failed" — a retry would double it.
    console.error(msg);
    return 2;
  }
  // A reindex refused because one is already running (reindex, upgrade, reindex --redim all reach it): say what the
  // worker said, with the start time, not the raw `/reindex → 409: {json}` line. Nothing failed, nothing was started.
  if (/"error":"reindex_running"/.test(msg)) {
    console.error(workerErrorReason(err));
    return 1;
  }
  const kind = err instanceof WorkerCallError ? err.kind
    : /ECONNREFUSED|Unable to connect|Connection refused|fetch failed|failed to connect/i.test(msg) ? 'unreachable' : null;
  if (kind === 'unreachable' || kind === 'timeout') {
    console.error(msg);
    console.error(`  Start:     ${MANUAL_START_HINT}   (or \`captain-memo install\` to set it up)`);
    console.error('  Diagnose:  captain-memo doctor');
    return 1;
  }
  console.error(msg);
  return 1;
}

export async function main(args: string[]): Promise<void> {
  const cmd = args[0] ?? 'help';
  let exit = 0;
  try {
  switch (cmd) {
    case 'status':
      exit = await statusCommand(args.slice(1));
      break;
    case 'restart':
      exit = await restartCommand(args.slice(1));
      break;
    case 'stats':
      exit = await statsCommand(args.slice(1));
      break;
    case 'reindex':
      exit = await reindexCommand(args.slice(1));
      break;
    case 'remember':
      exit = await rememberCommand(args.slice(1));
      break;
    case 'skill':
      exit = await skillCommand(args.slice(1));
      break;
    case 'capability':
      exit = await capabilityCommand(args.slice(1));
      break;
    case 'forget':
      exit = await forgetCommand(args.slice(1));
      break;
    case 'promote':
      exit = await promoteCommand(args.slice(1));
      break;
    case 'vacuum':
      exit = await vacuumCommand(args.slice(1));
      break;
    case 'upgrade':
      exit = await upgradeCommand(args.slice(1));
      break;
    case 'capture':
      exit = await captureCommand(args.slice(1));
      break;

    case 'observation':
      exit = await observationCommand(args.slice(1));
      break;
    case 'restore':
      exit = await restoreCommand(args.slice(1));
      break;
    case 'backup':
      exit = await backupCommand(args.slice(1));
      break;
    case 'gateway':
      exit = await gatewayCommand(args.slice(1));
      break;
    case 'config':
      exit = await configCommand(args.slice(1));
      break;
    case 'install-hooks':
      exit = await installHooksCommand(args.slice(1));
      break;
    case 'install':
      exit = await installCommand(args.slice(1));
      break;
    case 'connect':
      exit = await connectCommand(args.slice(1));
      break;
    case 'uninstall':
      exit = await uninstallCommand(args.slice(1));
      break;
    case 'maintenance':
      exit = await maintenanceCommand(args.slice(1));
      break;
    case 'queue':
      exit = await queueCommand(args.slice(1));
      break;
    case 'doctor':
      exit = await doctorCommand(args.slice(1));
      break;
    case 'accounts':
      exit = accountsCommand(args.slice(1));
      break;
    case 'usage':
      exit = await usageCommand(args.slice(1));
      break;
    case 'inspect-claude-mem':
      exit = await inspectClaudeMemCommand(args.slice(1));
      break;
    case 'migrate-from-claude-mem':
      exit = await migrateFromClaudeMemCommand(args.slice(1));
      break;
    case 'dream':
      exit = await dreamCommand(args.slice(1));
      break;
    case 'dedup':
      exit = await dedupCommand(args.slice(1));
      break;
    case 'supersede':
      exit = await supersedeCommand(args.slice(1));
      break;
    case 'theme':
      exit = await themeCommand(args.slice(1));
      break;
    case 'consolidate':
      exit = await consolidateCommand(args.slice(1));
      break;
    case 'eval':
      exit = await evalCommand(args.slice(1));
      break;
    case 'top':
      exit = await topCommand(args.slice(1));
      break;
    case 'watch':
      exit = await watchCommand(args.slice(1));
      break;
    case 'worker-watchdog':
      // Internal: the captain-memo-watchdog Scheduled Task action. Probes /health
      // and reclaims a dead/zombie worker. Not advertised in HELP (not for humans).
      exit = await workerWatchdogCommand(args.slice(1));
      break;
    case 'version':
    case '--version':
      // Offline on purpose: VERSION is read from package.json (shared/version.ts), so this answers with the worker down.
      console.log(`captain-memo ${VERSION}`);
      break;
    case 'help':
    case '--help':
    case '-h':
      printBanner(`v${VERSION}`);
      console.log(HELP);
      break;
    default:
      console.error(`Unknown command: ${cmd}`);
      console.error(HELP);
      exit = 2;
  }
  } catch (err) {
    exit = reportCliError(err);
  }
  process.exit(exit);
}

// Run directly when invoked as the entry point (e.g. `bun src/cli/index.ts …`,
// used by the Windows `captain-memo.cmd` shim). When imported by bin/captain-memo
// this stays false, so there is no double-invocation.
if (import.meta.main) {
  await main(process.argv.slice(2));
}
