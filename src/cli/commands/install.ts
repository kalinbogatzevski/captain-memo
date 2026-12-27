// captain-memo install — interactive plugin install wizard.
//
// DEFAULT MODE (user, NO sudo):
//   Embedder install:  ~/.captain-memo/embed/  (Python venv + voyage-4-nano)
//   Worker systemd:    ~/.config/systemd/user/captain-memo-worker.service
//   Config:            ~/.config/captain-memo/worker.env
//   Plugin symlink:    ~/.claude/plugins/captain-memo
//   Run with:          systemctl --user start captain-memo-worker
//
// WITH --system (multi-user / headless / persists across logouts cleanly):
//   Embedder:          /opt/captain-memo-embed/
//   Worker systemd:    /etc/systemd/system/captain-memo-worker.service
//   Config:            /etc/captain-memo/worker.env
//   Plugin symlink:    ~/.claude/plugins/captain-memo  (still per-user)
//   Re-execs sudo if not already root.
//
// Idempotent: re-running PRESERVES existing config (flags/env override) rather than resetting to defaults or crashing.

import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync, statSync, chmodSync, readdirSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { homedir } from 'os';
import { spawnSync } from 'child_process';
import { printMiniBanner } from '../banner.ts';
import { isWindows, isMac, homeOf, invokingAccount, actsForSudoUser, totalMemGb, diskFreeGb, whichBun as probeBun } from '../../shared/platform.ts';
import { ensureExtensionCapableSqlite } from '../../shared/sqlite-extensions.ts';
import { WORKER_ENV_PATH, CONFIG_DIR, LOGS_DIR, DATA_DIR, DEFAULT_WORKER_PORT, workerBaseUrl, DEFAULT_CODEX_MODEL, DEFAULT_AGY_MODEL, DEFAULT_CLAUDE_CODE_MODEL, AGY_CHILD_ENV } from '../../shared/paths.ts';
import { backupWorkerEnv, restoreWorkerEnvBackup } from '../../shared/worker-env.ts';
import { summarizerLogins, probeSummarizerLogins, type SummarizerLogins } from '../../shared/summarizer-login.ts';
import { getServiceManager } from '../../services/service-manager/index.ts';
import type { ServiceManager, ServiceSpec } from '../../services/service-manager/types.ts';
import { installLauncher, waitForWorker, workerTaskExec } from '../../services/service-manager/windows-launcher.ts';
import { windowsCliShimPath } from '../../shared/windows-shim.ts';
import { applyDefenderExclusions, defenderAddCommand, defenderExplanation, defenderTargets, defenderVerdict, readDefenderExclusions, type DefenderRead } from '../../shared/defender-exclusions.ts';
import { grantPluginToolPermissions } from './install-hooks.ts';
import { getEmbedderInstaller } from '../../services/embedder-installer/index.ts';
import { connectCrossAi, printConnectReport, PROBE_CLEAR } from '../cross-ai.ts';
import { discoverMemoryGlobs, toolFromPath } from '../../shared/ai-memory-sources.ts';
import { clearPluginRemoved, captainMemoFromOtherMarketplace } from '../plugin-cache-refresh.ts';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
const WORKER_UNIT_NAME = 'captain-memo-worker.service';
const EMBED_UNIT_NAME = 'captain-memo-embed.service';
const PLUGIN_LINK = join(homedir(), '.claude', 'plugins', 'captain-memo');

type InstallMode = 'user' | 'system';

interface ModePaths {
  mode: InstallMode;
  installDir: string;       // where the embedder + worker config live
  systemdDir: string;       // where service files go
  envFile: string;          // worker.env path
  systemctl: string[];      // ['systemctl'] or ['systemctl', '--user']
  unitTemplate: string;     // path to the worker unit file template
}

function resolvePaths(mode: InstallMode): ModePaths {
  if (mode === 'system') {
    return {
      mode: 'system',
      installDir: '/opt/captain-memo-embed',
      systemdDir: '/etc/systemd/system',
      envFile: '/etc/captain-memo/worker.env',
      systemctl: ['systemctl'],
      unitTemplate: join(REPO_ROOT, 'services/worker/systemd/captain-memo-worker.service'),
    };
  }
  return {
    mode: 'user',
    installDir: join(homedir(), '.captain-memo/embed'),
    systemdDir: join(homedir(), '.config/systemd/user'),
    envFile: join(homedir(), '.config/captain-memo/worker.env'),
    systemctl: ['systemctl', '--user'],
    unitTemplate: join(REPO_ROOT, 'services/worker/systemd/captain-memo-worker.user.service'),
  };
}

// 'claude-oauth' is a runtime-valid provider offered by the wizard prompt (and a
// documented --summarizer value) even though writeWorkerEnv just passes the
// string straight through; keep it in the union so flag parsing is type-checked.
type SummarizerProvider = 'claude-oauth' | 'claude-code' | 'anthropic' | 'openai-compatible' | 'codex' | 'agy' | 'skip';
type EmbedderProvider = 'voyage-hosted' | 'local-sidecar' | 'openai-compatible' | 'skip';
type WatchPaths = 'auto' | 'all-projects' | 'user-global' | 'custom' | 'skip';

// Parsed CLI flags + env fallbacks that let the wizard run headless (no TTY /
// CI / worker spawning the installer). Every field is optional — an absent
// field falls back to env, then interactive prompt (TTY only), then default.
interface InstallOptions {
  // Accept defaults for anything unspecified and NEVER prompt.
  yes: boolean;
  // True when we must not call prompt() at all: --yes was passed OR stdin is
  // not a TTY (a piped/headless invocation would hang on prompt()).
  nonInteractive: boolean;
  embedder?: EmbedderProvider;
  voyageKey?: string;
  voyageModel?: string;
  embeddingDim?: number;
  summarizer?: SummarizerProvider;
  openaiEndpoint?: string;
  openaiKey?: string;
  anthropicKey?: string;
  // Raw --watch value: 'all-projects' | 'none' | <glob/path>. 'none' → skip.
  watch?: string;
  // Skip adding captain-memo's MCP tools to the user's settings `permissions.allow`.
  noGrantPermissions?: boolean;
  // Skip the post-install cross-AI wiring (auto-detect + register the MCP server
  // with Codex/Gemini/opencode/…). The core install never depends on this step.
  noCrossAi?: boolean;
}

const SUMMARIZER_VALUES: readonly SummarizerProvider[] = ['claude-oauth', 'anthropic', 'claude-code', 'openai-compatible', 'codex', 'agy', 'skip'];
const EMBEDDER_VALUES: readonly EmbedderProvider[] = ['voyage-hosted', 'local-sidecar', 'openai-compatible', 'skip'];

// Pull the value following a flag (`--flag value`). Returns undefined if the
// flag is absent; fails loudly if the flag is present but the value is missing
// (next token is another flag or end of args) so typos surface immediately.
function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith('-')) {
    fail(`${flag} requires a value (e.g. \`${flag} <value>\`).`);
  }
  return v;
}

function parseEnum<T extends string>(raw: string | undefined, allowed: readonly T[], flag: string): T | undefined {
  if (raw === undefined) return undefined;
  if (!allowed.includes(raw as T)) {
    fail(`invalid value for ${flag}: '${raw}'. Allowed: ${allowed.join(' | ')}.`);
  }
  return raw as T;
}

function parseIntFlag(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    fail(`invalid value for ${flag}: '${raw}'. Expected a positive integer.`);
  }
  return n;
}

// Build InstallOptions from argv + CAPTAIN_MEMO_* env. Precedence baked in here
// is flag > env; the prompt-vs-default fallback happens later in gatherConfig.
// Exported so flag parsing can be unit-tested without running a real install.
export function parseInstallOptions(args: string[], env: NodeJS.ProcessEnv = process.env): InstallOptions {
  const yes = args.includes('--yes') || args.includes('-y');
  // stdin can be undefined in odd runtimes; treat "no isTTY" as non-interactive.
  const isTTY = Boolean(process.stdin && (process.stdin as { isTTY?: boolean }).isTTY);
  const nonInteractive = yes || !isTTY;

  const embedder = parseEnum(
    flagValue(args, '--embedder') ?? env.CAPTAIN_MEMO_EMBEDDER,
    EMBEDDER_VALUES,
    '--embedder',
  );
  const rawSummarizer = flagValue(args, '--summarizer') ?? env.CAPTAIN_MEMO_SUMMARIZER_PROVIDER;
  const summarizer = parseEnum(
    rawSummarizer?.trim().toLowerCase() === 'none' ? 'skip' : rawSummarizer,   // worker.env's spelling of skip (#1752)
    SUMMARIZER_VALUES,
    '--summarizer',
  );
  const embeddingDim = parseIntFlag(
    flagValue(args, '--embedding-dim') ?? env.CAPTAIN_MEMO_EMBEDDING_DIM,
    '--embedding-dim',
  );

  const opts: InstallOptions = { yes, nonInteractive };
  if (embedder !== undefined) opts.embedder = embedder;
  if (summarizer !== undefined) opts.summarizer = summarizer;
  if (embeddingDim !== undefined) opts.embeddingDim = embeddingDim;

  const voyageKey = flagValue(args, '--voyage-key') ?? env.CAPTAIN_MEMO_EMBEDDER_API_KEY;
  if (voyageKey !== undefined) opts.voyageKey = voyageKey;
  const voyageModel = flagValue(args, '--voyage-model') ?? env.CAPTAIN_MEMO_EMBEDDER_MODEL;
  if (voyageModel !== undefined) opts.voyageModel = voyageModel;
  const openaiEndpoint = flagValue(args, '--openai-endpoint') ?? env.CAPTAIN_MEMO_OPENAI_ENDPOINT;
  if (openaiEndpoint !== undefined) opts.openaiEndpoint = openaiEndpoint;
  const openaiKey = flagValue(args, '--openai-key') ?? env.CAPTAIN_MEMO_OPENAI_API_KEY;
  if (openaiKey !== undefined) opts.openaiKey = openaiKey;
  const anthropicKey = flagValue(args, '--anthropic-key');   // env ANTHROPIC_API_KEY stays the fallback in gatherConfig
  if (anthropicKey !== undefined) opts.anthropicKey = anthropicKey;
  const watch = flagValue(args, '--watch') ?? env.CAPTAIN_MEMO_WATCH_MEMORY;
  if (watch !== undefined) opts.watch = watch;

  if (args.includes('--no-grant-permissions')) opts.noGrantPermissions = true;
  if (args.includes('--no-cross-ai')) opts.noCrossAi = true;

  return opts;
}

interface WizardConfig {
  summarizer: SummarizerProvider;
  anthropicApiKey?: string;
  summarizerOpenaiEndpoint?: string;
  summarizerOpenaiKey?: string;
  summarizerModel: string;
  embedder: EmbedderProvider;
  embedderEndpoint: string;
  embedderModel: string;
  embedderApiKey?: string;
  embeddingDimension: number;
  watchMemory: string;
  watchSkills: string;
  hookTimeoutMs: number;
}

function header(text: string): void {
  console.log();
  console.log(`\x1b[1;36m${text}\x1b[0m`);
  console.log('─'.repeat(text.length));
}

function info(text: string): void { console.log(`  ${text}`); }
function ok(text: string): void { console.log(`  \x1b[32m✓\x1b[0m ${text}`); }
function warn(text: string): void { console.log(`  \x1b[33m!\x1b[0m ${text}`); }
function fail(text: string): never {
  console.log(`  \x1b[31m✗\x1b[0m ${text}`);
  process.exit(1);
}

function ask(question: string, options: { value: string; label: string; recommended?: boolean }[], defaultIdx = 0): string {
  console.log();
  console.log(`\x1b[1m${question}\x1b[0m`);
  for (let i = 0; i < options.length; i++) {
    const opt = options[i]!;
    const tag = opt.recommended ? ' \x1b[36m(recommended)\x1b[0m' : '';
    console.log(`  [${i + 1}] ${opt.label}${tag}`);
  }
  while (true) {
    const raw = prompt(`Choose [1-${options.length}, default ${defaultIdx + 1}]: `);
    const trimmed = (raw ?? '').trim();
    const idx = trimmed === '' ? defaultIdx : Number(trimmed) - 1;
    if (Number.isInteger(idx) && idx >= 0 && idx < options.length) {
      return options[idx]!.value;
    }
    console.log('  Please enter a number from the list.');
  }
}

function askText(question: string, defaultValue?: string): string {
  console.log();
  const suffix = defaultValue ? ` [${defaultValue}]` : '';
  const raw = prompt(`\x1b[1m${question}\x1b[0m${suffix}: `);
  const trimmed = (raw ?? '').trim();
  return trimmed === '' ? (defaultValue ?? '') : trimmed;
}

function askYesNo(question: string, defaultYes = true): boolean {
  console.log();
  const suffix = defaultYes ? '[Y/n]' : '[y/N]';
  const raw = prompt(`\x1b[1m${question}\x1b[0m ${suffix} `);
  const trimmed = (raw ?? '').trim().toLowerCase();
  if (trimmed === '') return defaultYes;
  return trimmed === 'y' || trimmed === 'yes';
}

// --- non-interactive resolvers -------------------------------------------
// Each resolver returns the pre-supplied value when one exists (from flag/env,
// already merged in parseInstallOptions). Otherwise it prompts ONLY when
// interactive; in non-interactive mode it returns the default without touching
// prompt() (which would hang on a non-TTY stdin).

// Choice: pre-supplied wins; else prompt (interactive) / default value (headless).
function resolveChoice<T extends string>(
  preset: T | undefined,
  nonInteractive: boolean,
  question: string,
  options: { value: string; label: string; recommended?: boolean }[],
  defaultIdx = 0,
): T {
  if (preset !== undefined) return preset;
  if (nonInteractive) return options[defaultIdx]!.value as T;
  return ask(question, options, defaultIdx) as T;
}

// Free text: pre-supplied wins; else prompt (interactive) / default (headless).
function resolveText(
  preset: string | undefined,
  nonInteractive: boolean,
  question: string,
  defaultValue: string,
): string {
  if (preset !== undefined) return preset;
  if (nonInteractive) return defaultValue;
  return askText(question, defaultValue);
}

interface PreflightResult {
  name: string;
  status: 'OK' | 'WARN' | 'FAIL';
  detail: string;
  remedy?: string;
}

/** A /proc file's text, or null where there is none: /proc is Linux-only (reading it on macOS threw ENOENT). */
export function readProc(path: string): string | null {
  return existsSync(path) ? readFileSync(path, 'utf-8') : null;
}

/** The local embedder's CPU and RAM rows. `cpuinfo`/`meminfo` are /proc's text, or null off Linux: the SIMD probe
 *  is then skipped with a WARN, and RAM comes from os.totalmem(). */
export function hardwareChecks(cpuinfo: string | null, meminfo: string | null): PreflightResult[] {
  const out: PreflightResult[] = [];

  // CPU instruction set (informational; numpy<2 path works without AVX2)
  if (cpuinfo === null) {
    out.push({ name: 'CPU', status: 'WARN', detail: 'not checked — the AVX2/SSE4 probe reads /proc/cpuinfo (Linux only)' });
  } else {
    const flags = (cpuinfo.match(/^flags\s*:\s*(.+)/m) ?? [])[1] ?? '';
    const hasAVX2 = /\bavx2\b/.test(flags);
    const hasSSE4 = /\bsse4_2\b/.test(flags);
    if (hasAVX2) {
      out.push({ name: 'CPU', status: 'OK', detail: 'x86_64 with AVX2 (fast path)' });
    } else if (hasSSE4) {
      out.push({ name: 'CPU', status: 'WARN', detail: 'x86_64 with SSE4.2 but no AVX2 (slower embedder, ~10x)',
                 remedy: 'embedder still works (uses numpy<2). For best speed run on AVX2-capable hardware (most CPUs since ~2014).' });
    } else {
      out.push({ name: 'CPU', status: 'WARN', detail: 'old x86_64 (no AVX2/SSE4) — embedder will be very slow' });
    }
  }

  // RAM
  const memTotalGb = meminfo === null
    ? totalMemGb()
    : Number((meminfo.match(/^MemTotal:\s+(\d+)\s+kB/m) ?? [])[1] ?? '0') / 1024 / 1024;
  if (memTotalGb >= 4) {
    out.push({ name: 'RAM', status: 'OK', detail: `${memTotalGb.toFixed(1)} GB` });
  } else if (memTotalGb >= 2) {
    out.push({ name: 'RAM', status: 'WARN', detail: `${memTotalGb.toFixed(1)} GB (4 GB+ recommended; embedder + worker peak ~3 GB)` });
  } else {
    out.push({ name: 'RAM', status: 'FAIL', detail: `${memTotalGb.toFixed(1)} GB (insufficient for local embedder)`,
               remedy: 'use a remote embedder (provider=openai-compatible) or upgrade RAM' });
  }
  return out;
}

/** The local sidecar has no macOS path — install-embedder.sh is systemd + GNU `df -BM` with no Darwin branch — so on a
 *  Mac it FAILs up front with the way out, instead of on Python/disk checks that fail for the wrong reason. */
export function sidecarPlatformCheck(mac: boolean): PreflightResult | null {
  return mac ? { name: 'Embedder', status: 'FAIL', detail: 'local-sidecar runs on Linux and Windows only (no macOS build)',
                 remedy: 'pick a hosted embedder: voyage-hosted or openai-compatible (re-run install, or pass --embedder voyage-hosted)' } : null;
}

/** The embedder menu. macOS is not offered local-sidecar (sidecarPlatformCheck). */
export function embedderChoices(mac: boolean): { value: EmbedderProvider; label: string; recommended?: boolean }[] {
  return [
    { value: 'voyage-hosted', label: 'Voyage hosted API (fast on any hardware, ~$0.30/year typical use, needs free API key)', recommended: true },
    ...(mac ? [] : [{ value: 'local-sidecar' as const, label: 'Local voyage-4-nano sidecar (private, free, but ~6 GB install + needs AVX2 CPU)' }]),
    { value: 'openai-compatible', label: 'External /v1/embeddings (Ollama / OpenAI / OpenRouter / your own)' },
    { value: 'skip', label: 'Skip — keyword-only retrieval (works without any embedder)' },
  ];
}

/** `mac` gates only the local-sidecar check (a parameter so a test on Linux can take the macOS path). */
export function preflight(opts: { wantLocalEmbedder: boolean }, mac = isMac): PreflightResult[] {
  const out: PreflightResult[] = [];

  // OS
  const osRes = spawnSync('uname', ['-s'], { encoding: 'utf-8' });
  const os = osRes.stdout.trim();
  if (os === 'Linux') out.push({ name: 'OS', status: 'OK', detail: 'Linux (systemd)' });
  else if (isMac) out.push({ name: 'OS', status: 'OK', detail: `${os} (macOS — launchd LaunchAgent)` });
  else out.push({ name: 'OS', status: 'FAIL', detail: `${os} (unsupported)`,
                  remedy: 'supported: Linux (systemd), macOS (launchd), Windows (Scheduled Task)' });

  // Service supervisor. Which one is required depends on the OS, so probe the one that
  // will ACTUALLY be used — reporting "systemctl not found" on a Mac is noise, and it
  // was noise the installer then ignored to claim it had started a systemd unit.
  if (isMac) {
    const lc = spawnSync('which', ['launchctl'], { encoding: 'utf-8' });
    if (lc.status === 0) out.push({ name: 'launchd', status: 'OK', detail: 'launchctl on PATH' });
    else out.push({ name: 'launchd', status: 'FAIL', detail: 'launchctl not found',
                    remedy: 'launchctl ships with macOS — a missing one means a broken PATH' });
  } else {
    const systemctl = spawnSync('which', ['systemctl'], { encoding: 'utf-8' });
    if (systemctl.status === 0) out.push({ name: 'systemd', status: 'OK', detail: 'systemctl on PATH' });
    else out.push({ name: 'systemd', status: 'FAIL', detail: 'systemctl not found',
                    remedy: 'install on a systemd-based distro (Debian/Ubuntu/Fedora/Arch/etc.)' });
  }

  // SQLite extension support (macOS only). Apple's libsqlite3 is built without it, and
  // Bun links against the system library — so vec0 cannot load and the worker dies on its
  // first vector open, over and over, while launchd faithfully relaunches it. Catch it
  // here rather than in a crash loop.
  if (isMac) {
    const lib = ensureExtensionCapableSqlite();
    if (lib) out.push({ name: 'sqlite', status: 'OK', detail: `extension-capable (${lib})` });
    else {
      out.push({ name: 'sqlite', status: 'FAIL', detail: 'macOS SQLite has no extension support',
                 remedy: 'brew install sqlite  — the worker cannot open its vector index without it '
                       + '(keyword-only installs still work, but the worker logs the failure on every start)' });
    }
  }

  const noSidecar = opts.wantLocalEmbedder ? sidecarPlatformCheck(mac) : null;
  if (noSidecar) { out.push(noSidecar); return out; }

  // Python (only relevant if installing local embedder)
  if (opts.wantLocalEmbedder) {
    const pyRes = spawnSync('python3', ['--version'], { encoding: 'utf-8' });
    const pyOut = (pyRes.stdout || pyRes.stderr).trim();
    const m = pyOut.match(/Python (\d+)\.(\d+)/);
    if (m) {
      const major = Number(m[1]);
      const minor = Number(m[2]);
      if (major >= 3 && minor >= 11) {
        out.push({ name: 'Python', status: 'OK', detail: pyOut });
      } else {
        out.push({ name: 'Python', status: 'FAIL', detail: `${pyOut} (3.11+ required for local embedder)`,
                   remedy: 'apt install python3.11-venv python3.11   (or pick a non-local embedder)' });
      }
    } else {
      out.push({ name: 'Python', status: 'FAIL', detail: 'python3 not found',
                 remedy: 'apt install python3 python3-venv python3-pip   (needed only for local embedder)' });
    }
  }

  // The remaining hardware checks (CPU SIMD, RAM, disk for the venv,
  // outbound network for PyPI/HuggingFace) only matter for the local
  // embedder. With a hosted backend, the embedding actually happens on
  // someone else's GPUs — local CPU/RAM/disk are irrelevant. Gate so we
  // don't scare hosted-path users with warnings that don't apply.
  if (!opts.wantLocalEmbedder) {
    return out;
  }

  out.push(...hardwareChecks(readProc('/proc/cpuinfo'), readProc('/proc/meminfo')));

  // Disk in /opt (target dir for embedder venv + model)
  if (opts.wantLocalEmbedder) {
    const dfRes = spawnSync('df', ['-BM', '/opt'], { encoding: 'utf-8' });
    const dfMatch = dfRes.stdout.match(/(\d+)M\s+(\d+)M\s+(\d+)M/);
    const availMb = Number(dfMatch?.[3] ?? 0);
    const availGb = availMb / 1024;
    if (availGb >= 5) out.push({ name: 'Disk (/opt)', status: 'OK', detail: `${availGb.toFixed(1)} GB free` });
    else if (availGb >= 3) out.push({ name: 'Disk (/opt)', status: 'WARN', detail: `${availGb.toFixed(1)} GB free (5 GB+ recommended; embedder venv + model = ~3.3 GB)` });
    else out.push({ name: 'Disk (/opt)', status: 'FAIL', detail: `${availGb.toFixed(1)} GB free (need ≥3 GB for local embedder)`,
                    remedy: 'free up disk in /opt or pick a remote embedder' });
  }

  // Bun (already checked in whichBun, but report it cleanly)
  try {
    const bun = whichBun();
    out.push({ name: 'bun', status: 'OK', detail: bun });
  } catch { /* whichBun fails inside its own path; we'll catch this in the main flow */ }

  // Network (if local embedder, we'll need PyPI + HuggingFace)
  if (opts.wantLocalEmbedder) {
    const net = spawnSync('curl', ['-s', '-m', '3', '-o', '/dev/null', '-w', '%{http_code}', 'https://pypi.org/'], { encoding: 'utf-8' });
    const code = Number(net.stdout || '0');
    if (code >= 200 && code < 400) out.push({ name: 'Network', status: 'OK', detail: 'pypi.org reachable' });
    else out.push({ name: 'Network', status: 'WARN', detail: `pypi.org returned HTTP ${code} (will retry during pip install)` });
  }

  return out;
}

function printPreflight(results: PreflightResult[]): boolean {
  console.log();
  console.log('\x1b[1mPre-flight checks\x1b[0m');
  for (const r of results) {
    const icon = r.status === 'OK' ? '\x1b[32m✓\x1b[0m'
               : r.status === 'WARN' ? '\x1b[33m!\x1b[0m'
               : '\x1b[31m✗\x1b[0m';
    console.log(`  ${icon} ${r.name.padEnd(13)} ${r.detail}`);
    if (r.remedy && r.status !== 'OK') console.log(`      \x1b[2m→ ${r.remedy}\x1b[0m`);
  }
  const fails = results.filter(r => r.status === 'FAIL').length;
  return fails === 0;
}

function whichBun(): string {
  // Prefer PATH; sudo often strips it, so also probe SUDO_USER's local install.
  const r = spawnSync('which', ['bun'], { encoding: 'utf-8' });
  if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();

  const candidates: string[] = [];
  const sudoUser = process.env.SUDO_USER;
  if (sudoUser) {
    const userHome = homeOf(sudoUser);
    if (userHome) candidates.push(`${userHome}/.bun/bin/bun`);
  }
  candidates.push('/usr/local/bin/bun', '/usr/bin/bun', '/opt/bun/bin/bun');

  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  fail(`\`bun\` not found. Tried: PATH, ${candidates.join(', ')}.\n  Install bun (https://bun.com) first, then re-run.`);
}

function ensureSudoFor(mode: InstallMode): void {
  if (mode === 'user') {
    if (process.getuid && process.getuid() === 0) {
      fail('--user mode shouldn\'t run as root (would install into root\'s home).\n  Run as your normal user, OR pass --system for the multi-user install.');
    }
    return;
  }
  // mode === 'system'
  if (process.getuid && process.getuid() === 0) return;
  console.log();
  warn('--system mode needs sudo. Re-running...');
  const r = spawnSync('sudo', ['-E', process.execPath, ...process.argv.slice(1)], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}

/** --system as root without sudo (a root login, `su`, `su -m`) installs for root, so the worker unit runs as root. It took User=
 *  from $USER before, which `su` keeps from the caller; not refused (root-only hosts always installed as root), but said. */
export function rootServiceWarning(mode: InstallMode, uid: number | null, sudoUser: string | undefined): string | null {
  return mode === 'system' && uid === 0 && !actsForSudoUser(uid, sudoUser)
    ? 'running as root without sudo: the worker service will run as root, with its data in root\'s home. To run it as your user, run the install from that account (it re-runs itself with sudo).'
    : null;
}

/** --system as root without sudo while $HOME is not root's passwd home (`su -m` keeps the caller's): refused. Every
 *  homedir()-derived path the system install feeds the root service would land in that user-writable home: the data dir
 *  (writeWorkerEnv), the worker's PATH (workerPath), the cross-AI wiring (connectCrossAi), LOGS_DIR (macOS). */
export function rootForeignHomeRefusal(mode: InstallMode, uid: number | null, sudoUser: string | undefined,
  home: string = homedir(), rootHome: string = invokingAccount(uid, sudoUser).home): string | null {
  if (mode !== 'system' || uid !== 0 || actsForSudoUser(uid, sudoUser) || resolve(home) === resolve(rootHome)) return null;
  return `refusing a --system install as root with HOME=${home} (root's home is ${rootHome}): the root-run worker would take its `
    + 'data dir and PATH from that home. Run it via sudo from your account, or as root with a clean environment (`su -`).';
}

function realUserAndGroup(): { user: string; group: string; home: string } {
  // Windows has no getent/id and no concept of a unix primary group; gatherConfig()
  // only needs `home` (to build the default watch globs). Resolve it natively and
  // never shell out to POSIX tools.
  if (isWindows) {
    const u = process.env.USERNAME ?? process.env.USER ?? '';
    return { user: u, group: u, home: homedir() };
  }
  // SUDO_USER only for root under sudo; root without it installs for root, never for $USER (`su` keeps the caller's, and
  // grantMcpPermissions would then write that user's ~/.claude as root).
  const { name: u, home } = invokingAccount();
  // group = primary group of user
  const groupId = spawnSync('id', ['-gn', u], { encoding: 'utf-8' }).stdout.trim();
  return { user: u, group: groupId || u, home: home.trim() };
}

// Reverse of workerEnvLines(): parse an existing worker.env back into a partial
// WizardConfig so a re-install / upgrade PRESERVES the user's settings (API keys,
// models, endpoints, summarizer, watch paths) instead of rewriting from defaults.
// Only keys actually present are returned — anything missing stays undefined so
// gatherConfig falls back to flag → env → default. This is what stops `install
// --yes` from silently dropping the API key (and summarizer/watch) on upgrade.
export function loadExistingConfig(envPath: string): Partial<WizardConfig> {
  if (!existsSync(envPath)) return {};
  const map: Record<string, string> = {};
  try {
    for (const raw of readFileSync(envPath, 'utf-8').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      // Strip matching surrounding quotes (length>=2 so a lone quote isn't eaten).
      if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) val = val.slice(1, -1);
      map[key] = val;
    }
  } catch (e) {
    // Best-effort: an unreadable worker.env must not abort the upgrade with a raw
    // stack trace — degrade to "no existing values" (flags/env/defaults still apply).
    warn(`could not read existing ${envPath} (${(e as Error).message}); proceeding without preserving its values`);
    return {};
  }

  // Is this actually a captain-memo worker.env? The "skip" choices are encoded as
  // the ABSENCE of a line (workerEnvLines omits the provider line for summarizer=skip
  // and the watch line for watch=skip — and the worker treats an unknown provider as
  // "fall back to default", so we must NOT write a literal `=skip`). So on one of our
  // files, a missing provider/watch line means the user chose skip — infer it back.
  const isOurs = Object.keys(map).some((k) => k.startsWith('CAPTAIN_MEMO_'));

  const cfg: Partial<WizardConfig> = {};
  // ----- embedder (provider inferred from endpoint/model; not stored directly) -----
  const endpoint = map['CAPTAIN_MEMO_EMBEDDER_ENDPOINT'];
  // Only a LOOPBACK :8124 is our local sidecar — a remote host on :8124 is a normal
  // openai-compatible endpoint and must not be misclassified (which would drop it).
  const isLocalSidecar = !!endpoint && (endpoint.includes('127.0.0.1:8124') || endpoint.includes('localhost:8124'));
  if (map['CAPTAIN_MEMO_SKIP_EMBED'] === '1') cfg.embedder = 'skip';
  else if (endpoint?.includes('voyageai.com')) cfg.embedder = 'voyage-hosted';
  else if (isLocalSidecar || map['CAPTAIN_MEMO_EMBEDDER_MODEL']?.includes('voyage-4-nano')) cfg.embedder = 'local-sidecar';
  else if (endpoint) cfg.embedder = 'openai-compatible';
  if (endpoint) cfg.embedderEndpoint = endpoint;
  if (map['CAPTAIN_MEMO_EMBEDDER_MODEL']) cfg.embedderModel = map['CAPTAIN_MEMO_EMBEDDER_MODEL'];
  if (map['CAPTAIN_MEMO_EMBEDDER_API_KEY']) cfg.embedderApiKey = map['CAPTAIN_MEMO_EMBEDDER_API_KEY'];
  const dim = Number(map['CAPTAIN_MEMO_EMBEDDING_DIM']);
  if (map['CAPTAIN_MEMO_EMBEDDING_DIM'] && Number.isFinite(dim)) cfg.embeddingDimension = dim;
  // ----- summarizer (skip == a 'none' line, or no provider line on a file an older installer wrote) -----
  const sp = map['CAPTAIN_MEMO_SUMMARIZER_PROVIDER'];
  if (sp) cfg.summarizer = sp.trim().toLowerCase() === 'none' ? 'skip' : sp as SummarizerProvider;
  else if (isOurs) cfg.summarizer = 'skip';   // written by an installer from before 'none' (#1752)
  if (map['CAPTAIN_MEMO_SUMMARIZER_MODEL']) cfg.summarizerModel = map['CAPTAIN_MEMO_SUMMARIZER_MODEL'];
  if (map['ANTHROPIC_API_KEY']) cfg.anthropicApiKey = map['ANTHROPIC_API_KEY'];
  if (map['CAPTAIN_MEMO_OPENAI_ENDPOINT']) cfg.summarizerOpenaiEndpoint = map['CAPTAIN_MEMO_OPENAI_ENDPOINT'];
  if (map['CAPTAIN_MEMO_OPENAI_API_KEY']) cfg.summarizerOpenaiKey = map['CAPTAIN_MEMO_OPENAI_API_KEY'];
  // ----- watch (skip == no watch line on one of our files; '' is the skip choice) -----
  if (map['CAPTAIN_MEMO_WATCH_MEMORY']) cfg.watchMemory = map['CAPTAIN_MEMO_WATCH_MEMORY'];
  else if (isOurs) cfg.watchMemory = '';
  cfg.watchSkills = map['CAPTAIN_MEMO_WATCH_SKILLS'] ?? 'auto';
  const hto = Number(map['CAPTAIN_MEMO_HOOK_TIMEOUT_MS']);
  if (map['CAPTAIN_MEMO_HOOK_TIMEOUT_MS'] && Number.isFinite(hto)) cfg.hookTimeoutMs = hto;
  // NOTE: CAPTAIN_MEMO_DATA_DIR / PROJECT_ID / WORKER_PORT are intentionally NOT
  // preserved — they are fixed/computed, not WizardConfig fields. A hand-edited
  // DATA_DIR is reset to the standard location on re-install (rare; documented).
  return cfg;
}

/** `mac` picks the embedder menu (embedderChoices); a parameter so a test on Linux can see the macOS one.
 *  `logins` is what each subscription summarizer is logged in as: the install paths pass probeSummarizerLogins() (it also
 *  asks the OS keyring about agy, which needs an await); the default reads files only, so this stays synchronous. */
export function gatherConfig(existing?: Partial<WizardConfig>, opts?: InstallOptions, mac = isMac, logins: SummarizerLogins = summarizerLogins()): WizardConfig {
  // Default to interactive (TTY) behaviour when no options were threaded
  // through — preserves the original prompt-everything path exactly.
  const nonInteractive = opts?.nonInteractive ?? false;
  header('Captain Memo install wizard');
  if (nonInteractive) info('Non-interactive mode — using flags/env/defaults (no prompts).');
  else info('A few questions, then I install everything in one go.');

  // ----- summarizer -----
  // Recommend (and, headless, pick) the first subscription-backed provider that is LOGGED IN on this machine:
  // a first install on a laptop with no Claude login used to take the Claude default and come up with a dead
  // summarizer. The labels say which ones are usable here, so the choice is informed either way.
  const loginTag = (ok: boolean): string => ok ? ' [logged in here]' : ' [not logged in on this machine]';
  const firstUsable = (['claude-oauth', 'codex', 'agy'] as const).findIndex((p) => logins[p]);
  const summarizerDefaultIdx = firstUsable >= 0 ? firstUsable : 0;
  const summarizer = resolveChoice<SummarizerProvider>(
    opts?.summarizer ?? (nonInteractive ? existing?.summarizer : undefined),
    nonInteractive,
    'Which summarizer should I use to compress session events into observations?',
    [
      { value: 'claude-oauth', label: 'Claude Max plan via OAuth (~700 ms/call, no API key, requires `claude login`)' + loginTag(logins['claude-oauth']), recommended: summarizerDefaultIdx === 0 },
      { value: 'codex', label: 'ChatGPT Plus/Pro via Codex CLI (~6-7 s/call, no API key, requires `codex login`)' + loginTag(logins.codex), recommended: summarizerDefaultIdx === 1 },
      { value: 'agy', label: 'Google account via Antigravity CLI `agy` (~3-5 s/call, no API key)' + loginTag(logins.agy), recommended: summarizerDefaultIdx === 2 },
      { value: 'anthropic', label: 'Anthropic API (paid, sub-second, needs ANTHROPIC_API_KEY)' },
      { value: 'claude-code', label: 'Claude Code subprocess (`claude -p`) — slower but works without OAuth file' },
      { value: 'openai-compatible', label: 'OpenAI / Ollama / OpenRouter / etc. (any /v1/chat/completions)' },
      { value: 'skip', label: "Skip — no summaries; session events are not kept" },
    ],
    summarizerDefaultIdx,
  );
  if (firstUsable < 0 && !nonInteractive) warn('none of Claude, Codex or agy is logged in on this machine: whichever you pick, log in there (claude login / codex login / agy login) and restart the worker, or the summarizer stays off.');


  // Re-running install REPLACES the summarizer (it's a managed key) — it does NOT add a second one.
  // Say so out loud, because a customer who ran the wizard twice expecting to "enable both" otherwise
  // gets no signal that the earlier provider is now gone. There is only ever ONE active summarizer.
  if (existing?.summarizer && existing.summarizer !== summarizer) {
    warn(`summarizer changed: ${existing.summarizer} → ${summarizer} (this REPLACES it — only one summarizer runs at a time).`);
  }

  let anthropicApiKey: string | undefined;
  let summarizerOpenaiEndpoint: string | undefined;
  let summarizerOpenaiKey: string | undefined;
  let summarizerModel = 'claude-haiku-4-5';
  if (summarizer === 'anthropic') {
    // --anthropic-key wins; else existing config, then ANTHROPIC_API_KEY env
    // (used as the prompt default interactively, returned directly headless).
    const anthropicDefault = existing?.anthropicApiKey ?? process.env.ANTHROPIC_API_KEY ?? '';
    anthropicApiKey = resolveText(opts?.anthropicKey, nonInteractive, 'Anthropic API key (sk-ant-...)', anthropicDefault);
    summarizerModel = resolveText(undefined, nonInteractive, 'Summarizer model', (existing?.summarizer === 'anthropic' ? existing?.summarizerModel : undefined) ?? 'claude-haiku-4-5');
  } else if (summarizer === 'codex') {
    // Defaults to the 'default' sentinel = the account's own model. Naming a slug here
    // rots: a ChatGPT account gates models server-side and per plan, and nothing offline
    // can enumerate them — this prompt used to offer gpt-5.4-mini long after it was
    // retired. A user who knows their plan has a cheaper tier can still type it. See paths.ts.
    summarizerModel = resolveText(
      undefined, nonInteractive, 'Codex model (leave as "default" to use your account default)',
      (existing?.summarizer === 'codex' ? existing?.summarizerModel : undefined) ?? DEFAULT_CODEX_MODEL,
    );
    // ponytail: no which() helper in this codebase and one call site doesn't earn one.
    const codexOk = spawnSync('codex', ['--version'], { stdio: 'ignore', shell: isWindows }).status === 0;
    if (!codexOk) {
      warn('`codex` is not on PATH. Install it (`npm i -g @openai/codex`) then run `codex login`, or the summarizer stays idle.');
    }
  } else if (summarizer === 'agy') {
    // Same as codex: defaults to the account's own model. Display names, not slugs — that's
    // what `agy models` prints and `--model` accepts; an unrecognised value exits 1 and lists
    // the valid ones, so a typo (or a name that has since been retired) is loud, not silent.
    summarizerModel = resolveText(
      undefined, nonInteractive, 'Antigravity model (leave as "default" to use your account default)',
      (existing?.summarizer === 'agy' ? existing?.summarizerModel : undefined) ?? DEFAULT_AGY_MODEL,
    );
    const agyOk = spawnSync('agy', ['--version'], { stdio: 'ignore', shell: isWindows, env: { ...process.env, ...AGY_CHILD_ENV } }).status === 0;
    if (!agyOk) warn('`agy` is not on PATH. Install the Antigravity CLI and run `agy` once to log in, or the summarizer stays idle.');
    else info('agy runs under an isolated $HOME — your real `agy --continue` history stays clean.');
  } else if (summarizer === 'claude-code') {
    // The CLI takes family aliases and resolves them to the current release, so this is one
    // model name that never goes stale — no prompt, nothing for the user to keep current.
    // (claude-oauth keeps the full id above: the API resolves full ids only, no aliases.)
    summarizerModel = DEFAULT_CLAUDE_CODE_MODEL;
  } else if (summarizer === 'openai-compatible') {
    summarizerOpenaiEndpoint = resolveText(opts?.openaiEndpoint, nonInteractive, 'OpenAI-compatible endpoint URL', existing?.summarizerOpenaiEndpoint ?? 'http://localhost:11434/v1/chat/completions');
    summarizerOpenaiKey = resolveText(opts?.openaiKey, nonInteractive, 'API key (leave blank for local servers)', existing?.summarizerOpenaiKey ?? '');
    summarizerModel = resolveText(undefined, nonInteractive, 'Summarizer model', existing?.summarizerModel ?? 'qwen2.5:14b-instruct');
  }

  // ----- embedder -----
  const embedder = resolveChoice<EmbedderProvider>(
    opts?.embedder ?? (nonInteractive ? existing?.embedder : undefined),
    nonInteractive,
    'Which embedder should I use for vector search?',
    embedderChoices(mac),
  );

  let embedderEndpoint = 'http://127.0.0.1:8124/v1/embeddings';
  let embedderModel = 'voyageai/voyage-4-nano';
  let embedderApiKey: string | undefined;
  let embeddingDimension = 2048;
  if (embedder === 'voyage-hosted') {
    embedderEndpoint = 'https://api.voyageai.com/v1/embeddings';
    embedderModel = resolveText(
      opts?.voyageModel,
      nonInteractive,
      'Voyage model (voyage-4-lite recommended — fast, cheap, 1024-dim)',
      existing?.embedderModel?.startsWith('voyage-') ? existing.embedderModel : 'voyage-4-lite',
    );
    embeddingDimension = opts?.embeddingDim ?? Number(resolveText(undefined, nonInteractive, 'Embedding dimension (voyage-4-lite default 1024)', String(existing?.embeddingDimension ?? 1024)));
    embedderApiKey = resolveText(
      opts?.voyageKey,
      nonInteractive,
      'Voyage API key (get one free at https://dash.voyageai.com — paste it here, or leave blank to set via worker.env later)',
      existing?.embedderApiKey ?? '',
    );
    if (!embedderApiKey) {
      // A keyless hosted-Voyage worker.env can't actually embed — the worker
      // will fail every call until a key lands. Loud, explicit warning matters
      // most in non-interactive installs where nobody is reading prompts.
      if (nonInteractive) {
        warn('hosted Voyage selected but NO API key (no --voyage-key / CAPTAIN_MEMO_EMBEDDER_API_KEY) — worker.env will be keyless and the embedder WILL fail until you add CAPTAIN_MEMO_EMBEDDER_API_KEY and restart the worker.');
      } else {
        console.log('  (no key entered — worker.env will be written without one; add it manually before starting)');
      }
    }
  } else if (embedder === 'openai-compatible') {
    embedderEndpoint = resolveText(opts?.openaiEndpoint, nonInteractive, 'Embedder endpoint URL', existing?.embedderEndpoint ?? 'http://localhost:11434/v1/embeddings');
    embedderModel = resolveText(opts?.voyageModel, nonInteractive, 'Embedder model', existing?.embedderModel ?? 'nomic-embed-text');
    embeddingDimension = opts?.embeddingDim ?? Number(resolveText(undefined, nonInteractive, 'Embedding dimension', String(existing?.embeddingDimension ?? 768)));
    embedderApiKey = resolveText(opts?.openaiKey, nonInteractive, 'API key (leave blank for local servers like Ollama)', existing?.embedderApiKey ?? '');
  } else if (embedder === 'skip') {
    embeddingDimension = 8; // dummy for the vec0 table
  }

  // ----- watch paths -----
  // --watch carries either a keyword ('all-projects'/'none') or a literal
  // glob/path. Map keyword → choice; anything else is treated as a custom path.
  const { home } = realUserAndGroup();
  const allProjectsGlob = join(home, '.claude/projects/*/memory/*.md');
  const userGlobalGlob = join(home, '.claude/memory/*.md');
  let watchChoice: WatchPaths;
  let watchPreset: string | undefined;
  if (opts?.watch !== undefined) {
    if (opts.watch === 'auto') watchChoice = 'auto';
    else if (opts.watch === 'all-projects') watchChoice = 'all-projects';
    else if (opts.watch === 'none') watchChoice = 'skip';
    else { watchChoice = 'custom'; watchPreset = opts.watch; }
  } else {
    // Preserve the prior choice on a non-interactive re-install (derive it from the
    // existing watch glob) so `--yes` doesn't reset skip/custom/user-global to the
    // recommended 'all-projects'. '' is the skip choice (see loadExistingConfig).
    const ew = existing?.watchMemory;
    let existingChoice: WatchPaths | undefined;
    if (ew === undefined) existingChoice = undefined;
    else if (ew === '') existingChoice = 'skip';
    else if (ew === 'auto') existingChoice = 'auto';
    else if (ew === allProjectsGlob) existingChoice = 'all-projects';
    else if (ew === userGlobalGlob) existingChoice = 'user-global';
    else existingChoice = 'custom';
    if (existingChoice === 'custom') watchPreset = ew;
    watchChoice = resolveChoice<WatchPaths>(
      nonInteractive ? existingChoice : undefined,
      nonInteractive,
      'Which directories should the worker watch for memory files?',
      [
        { value: 'auto', label: 'Auto-detect EVERY installed assistant\'s memory (Claude, Codex, Gemini, Cursor, Copilot, AGENTS.md)', recommended: true },
        { value: 'all-projects', label: 'All Claude project memories only (~/.claude/projects/*/memory/*.md)' },
        { value: 'user-global', label: 'User-global only (~/.claude/memory/*.md)' },
        { value: 'custom', label: 'Custom paths (I prompt for them)' },
        { value: 'skip', label: 'Skip watching — observations only' },
      ],
    );
  }
  let watchMemory = '';
  if (watchChoice === 'auto') {
    // The literal sentinel is stored, not the expanded list — so installing a new
    // assistant later is picked up on the next worker restart with no re-install.
    watchMemory = 'auto';
    const found = discoverMemoryGlobs();
    if (found.length === 0) info('Auto-detect found no assistant memory yet — it will pick them up once they exist.');
    else {
      info(`Auto-detected ${found.length} memory source(s):`);
      for (const g of found) info(`    ${toolFromPath(g).padEnd(9)} ${g}`);
      info('  (restart the worker after installing a new assistant to pick it up)');
    }
  }
  else if (watchChoice === 'all-projects') watchMemory = allProjectsGlob;
  else if (watchChoice === 'user-global') watchMemory = userGlobalGlob;
  else if (watchChoice === 'custom') watchMemory = resolveText(watchPreset, nonInteractive, 'Comma-separated glob patterns', existing?.watchMemory ?? userGlobalGlob);

  return {
    summarizer,
    ...(anthropicApiKey !== undefined && { anthropicApiKey }),
    ...(summarizerOpenaiEndpoint !== undefined && { summarizerOpenaiEndpoint }),
    ...(summarizerOpenaiKey !== undefined && summarizerOpenaiKey !== '' && { summarizerOpenaiKey }),
    summarizerModel,
    embedder,
    embedderEndpoint,
    embedderModel,
    ...(embedderApiKey !== undefined && embedderApiKey !== '' && { embedderApiKey }),
    embeddingDimension,
    watchMemory,
    watchSkills: existing?.watchSkills ?? 'auto',
    hookTimeoutMs: existing?.hookTimeoutMs ?? 2000, // preserve a tuned value; generous default otherwise
  };
}

// Build the worker.env file body (key=value lines) for a given data dir. Shared
// by the Linux writeWorkerEnv() and the Windows installWindows() path so both
// emit byte-for-byte identical content from the same config.
export function workerEnvLines(cfg: WizardConfig, dataDir: string): string[] {
  const lines: string[] = [
    '# Captain Memo worker — autogenerated by `captain-memo install`. Safe to hand-edit.',
    `CAPTAIN_MEMO_DATA_DIR=${dataDir}`,
    `CAPTAIN_MEMO_PROJECT_ID=default`,
    `CAPTAIN_MEMO_WORKER_PORT=39888`,
    `CAPTAIN_MEMO_HOOK_TIMEOUT_MS=${cfg.hookTimeoutMs}`,
  ];
  if (cfg.summarizer === 'skip') {
    // User explicitly opted out of summarization. An ABSENT provider line means the claude-oauth default to the
    // worker, which sent a "skip" user's session events to Anthropic whenever a Claude login existed (#1752), so
    // write the explicit 'none' the worker reads as "no summarizer".
    lines.push(`# Summarizer disabled by install wizard — session events are not kept and no summary chunk is produced.`);
    lines.push(`# Re-enable later by replacing 'none' with one of: claude-oauth | claude-code | codex | agy | anthropic | openai-compatible.`);
    lines.push(`CAPTAIN_MEMO_SUMMARIZER_PROVIDER=none`);
  } else {
    lines.push(`CAPTAIN_MEMO_SUMMARIZER_PROVIDER=${cfg.summarizer}`);
    lines.push(`CAPTAIN_MEMO_SUMMARIZER_MODEL=${cfg.summarizerModel}`);
    if (cfg.summarizer === 'anthropic' && cfg.anthropicApiKey) {
      lines.push(`ANTHROPIC_API_KEY=${cfg.anthropicApiKey}`);
    }
    if (cfg.summarizer === 'openai-compatible') {
      lines.push(`CAPTAIN_MEMO_OPENAI_ENDPOINT=${cfg.summarizerOpenaiEndpoint}`);
      if (cfg.summarizerOpenaiKey) lines.push(`CAPTAIN_MEMO_OPENAI_API_KEY=${cfg.summarizerOpenaiKey}`);
    }
  }
  if (cfg.embedder === 'skip') {
    lines.push(`CAPTAIN_MEMO_SKIP_EMBED=1`);
  } else {
    lines.push(`CAPTAIN_MEMO_EMBEDDER_ENDPOINT=${cfg.embedderEndpoint}`);
    lines.push(`CAPTAIN_MEMO_EMBEDDER_MODEL=${cfg.embedderModel}`);
    lines.push(`CAPTAIN_MEMO_EMBEDDING_DIM=${cfg.embeddingDimension}`);
    if (cfg.embedderApiKey) {
      lines.push(`CAPTAIN_MEMO_EMBEDDER_API_KEY=${cfg.embedderApiKey}`);
    }
  }
  if (cfg.watchMemory) lines.push(`CAPTAIN_MEMO_WATCH_MEMORY=${cfg.watchMemory}`);
  if (cfg.watchSkills) lines.push(`CAPTAIN_MEMO_WATCH_SKILLS=${cfg.watchSkills}`);
  return lines;
}

// Keys the install wizard MANAGES (the complete set workerEnvLines can emit). Anything else in an
// existing worker.env is a hand-added setting — fleet (DIAL/LISTEN/AUTO), Tide, Quartermaster,
// reader pool, etc. — and MUST survive a reinstall, since the file header promises "Safe to hand-edit".
const MANAGED_ENV_KEYS = new Set<string>([
  'CAPTAIN_MEMO_DATA_DIR', 'CAPTAIN_MEMO_PROJECT_ID', 'CAPTAIN_MEMO_WORKER_PORT', 'CAPTAIN_MEMO_HOOK_TIMEOUT_MS',
  'CAPTAIN_MEMO_SUMMARIZER_PROVIDER', 'CAPTAIN_MEMO_SUMMARIZER_MODEL', 'ANTHROPIC_API_KEY',
  'CAPTAIN_MEMO_OPENAI_ENDPOINT', 'CAPTAIN_MEMO_OPENAI_API_KEY',
  'CAPTAIN_MEMO_SKIP_EMBED', 'CAPTAIN_MEMO_EMBEDDER_ENDPOINT', 'CAPTAIN_MEMO_EMBEDDER_MODEL',
  'CAPTAIN_MEMO_EMBEDDING_DIM', 'CAPTAIN_MEMO_EMBEDDER_API_KEY', 'CAPTAIN_MEMO_WATCH_MEMORY',
  'CAPTAIN_MEMO_WATCH_SKILLS',
]);

/**
 * Hand-added lines from an existing worker.env that the wizard schema does NOT manage — returned so a
 * reinstall re-appends them instead of silently dropping them. Each preserved KEY=VALUE keeps the
 * contiguous comment lines directly above it (their explanation). Managed keys + the autogenerated
 * header are skipped (the fresh schema re-emits those). Returns [] when the file is absent/unreadable.
 */
export function preservedHandEdits(envPath: string): string[] {
  if (!existsSync(envPath)) return [];
  let raw: string;
  try { raw = readFileSync(envPath, 'utf-8'); } catch { return []; }
  const out: string[] = [];
  let comments: string[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') { comments = []; continue; }          // blank line resets comment grouping
    if (trimmed.startsWith('#')) { comments.push(line); continue; }
    const eq = line.indexOf('=');
    const key = eq > 0 ? line.slice(0, eq).trim() : '';
    if (key && !MANAGED_ENV_KEYS.has(key)) out.push(...comments, line);   // keep its explanation with it
    comments = [];
  }
  return out;
}

/** Full worker.env body: the wizard-managed lines + any hand-added keys preserved from the existing file
 *  (re-appended under a labelled section). Shared by the Linux + Windows install paths. `kept` counts the
 *  preserved KEY=VALUE lines (for the install log). */
function composeWorkerEnvBody(lines: string[], existingEnvPath: string): { body: string; kept: number } {
  const preserved = preservedHandEdits(existingEnvPath);
  const full = preserved.length > 0
    ? [...lines, '', '# --- preserved on reinstall (hand-added keys the install wizard does not manage) ---', ...preserved]
    : lines;
  const kept = preserved.filter(l => !l.trim().startsWith('#')).length;
  return { body: full.join('\n') + '\n', kept };
}

export function writeWorkerEnv(cfg: WizardConfig, paths: ModePaths): void {
  const dir = dirname(paths.envFile);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o755 });
  const dataDir = paths.mode === 'user'
    ? join(homedir(), '.captain-memo')
    : join(homedir(), '.captain-memo'); // same for both — data lives in the user's home
  // Read the EXISTING file before overwriting so hand-added keys survive the reinstall.
  const { body, kept } = composeWorkerEnvBody(workerEnvLines(cfg, dataDir), paths.envFile);
  backupWorkerEnv(paths.envFile);       // the previous state survives the rewrite as worker.env.bak
  // It holds API keys: owner-only. The mode applies only when the file is created, so chmod too (an older
  // installer left it 0644, #1757). POSIX only: installWindows writes its own copy and icacls-locks it.
  writeFileSync(paths.envFile, body, { mode: 0o600 });
  chmodSync(paths.envFile, 0o600);
  if (paths.mode === 'system') {
    // The installer runs as root, but the worker (User= in the unit), the MCP server, the hooks and the CLI read this
    // file as the real user: root-owned 0600 would lock them all out. Owner = that user; systemd reads it as root anyway.
    const { user, group } = realUserAndGroup();
    const r = spawnSync('chown', [`${user}:${group}`, paths.envFile], { encoding: 'utf-8' });
    if (r.error || r.status !== 0) warn(`could not chown ${paths.envFile} to ${user} (${r.error?.message ?? r.stderr?.trim()}): the worker and the CLI cannot read it`);
  }
  ok(`wrote ${paths.envFile}${kept > 0 ? ` (preserved ${kept} hand-added setting${kept === 1 ? '' : 's'})` : ''}`);
}

function installEmbedder(paths: ModePaths): void {
  const script = join(REPO_ROOT, 'scripts/install-embedder.sh');
  if (!existsSync(script)) fail(`missing ${script}`);
  const flag = paths.mode === 'user' ? '--user' : '--system';
  const r = spawnSync('bash', [script, flag], { stdio: 'inherit' });
  if (r.status !== 0) fail('embedder install failed; see output above');
  ok('embedder sidecar installed');
}

function installWorkerService(paths: ModePaths, bunPath: string): void {
  let unit = readFileSync(paths.unitTemplate, 'utf-8')
    .replaceAll('__INSTALL_DIR__', REPO_ROOT)
    .replaceAll('__BUN__', bunPath)
    .replaceAll('__ENV_FILE__', paths.envFile);
  if (paths.mode === 'system') {
    const { user, group } = realUserAndGroup();
    unit = unit.replaceAll('__USER__', user).replaceAll('__GROUP__', group);
  }
  if (!existsSync(paths.systemdDir)) mkdirSync(paths.systemdDir, { recursive: true });
  writeFileSync(join(paths.systemdDir, WORKER_UNIT_NAME), unit, { mode: 0o644 });
  ok(`wrote ${paths.systemdDir}/${WORKER_UNIT_NAME}`);
  // CHECK THE EXIT CODES. These three ran unconditionally and the success line printed
  // regardless, so on a host without systemd the installer reported "worker service
  // enabled + started" after three ENOENTs — having already printed "systemctl not
  // found" in its own pre-flight. An installer that lies about what it did is worse
  // than one that refuses to run.
  const sc = (args: string[]): ReturnType<typeof spawnSync> =>
    spawnSync(paths.systemctl[0]!, [...paths.systemctl.slice(1), ...args], { stdio: 'inherit' });
  const reload = sc(['daemon-reload']);
  if (reload.error || reload.status !== 0) {
    fail(`systemctl daemon-reload failed (${reload.error?.message ?? `status ${reload.status}`}). `
      + 'The unit file was written but nothing is supervising it.');
  }
  const enabled = sc(['enable', WORKER_UNIT_NAME]);
  if (enabled.status !== 0) warn(`systemctl enable ${WORKER_UNIT_NAME} failed — the worker will not start at boot`);
  const started = sc(['restart', WORKER_UNIT_NAME]);
  if (started.error || started.status !== 0) {
    fail(`systemctl restart ${WORKER_UNIT_NAME} failed (${started.error?.message ?? `status ${started.status}`}).`);
  }
  ok(`worker service enabled + started (${paths.mode === 'user' ? 'systemctl --user' : 'systemctl'} ${WORKER_UNIT_NAME})`);
}

/** The %LOCALAPPDATA%\captain-memo\bin\captain-memo.cmd body: Bun on the checkout's entry point by ABSOLUTE
 *  path (quoted — the path may carry spaces), every argument forwarded. Exported so the contract is pinned. */
export function windowsCliShim(installDir: string): string {
  return [
    '@echo off',
    'REM Windows CLI shim for captain-memo, written by `captain-memo install` for this checkout.',
    'REM Invokes Bun directly on the TypeScript entry point (no shebang dispatch on Windows). Requires bun on PATH.',
    `bun "${installDir}\\src\\cli\\index.ts" %*`,
    '',
  ].join('\r\n');
}

function installCliShim(mode: InstallMode): void {
  // System mode: /usr/local/bin (universal PATH).
  // User mode:   ~/.local/bin (on PATH on every modern Linux desktop via
  //              ~/.profile; we still warn if the user has an unusual setup).
  const linkDir = mode === 'system'
    ? '/usr/local/bin'
    : join(homedir(), '.local/bin');
  const linkPath = join(linkDir, 'captain-memo');
  const target = join(REPO_ROOT, 'bin/captain-memo');

  if (!existsSync(linkDir)) mkdirSync(linkDir, { recursive: true });

  // Idempotent — drop any existing entry (regular file, symlink, or broken link)
  // before re-linking so re-running the wizard never fails on EEXIST.
  try { lstatSync(linkPath); unlinkSync(linkPath); } catch { /* not present */ }

  symlinkSync(target, linkPath);
  ok(`linked ${linkPath} → ${target}`);

  if (mode === 'user') {
    const pathParts = (process.env.PATH ?? '').split(':');
    if (!pathParts.includes(linkDir)) {
      warn(`${linkDir} is not on your PATH; add this to ~/.bashrc or ~/.zshrc:`);
      info(`  export PATH="$HOME/.local/bin:$PATH"`);
    }
  }
}

/** The exact `claude` command sequence registerPlugin() runs, as arg arrays.
 *  Pure + exported so the cache-refresh contract is unit-testable without
 *  spawning `claude`: the remove MUST precede the add (that's the whole fix —
 *  a bare `add` is a no-op on an existing entry, so the cache stays frozen),
 *  and the remove is scoped to `user` so it never wipes a project/local-scoped
 *  marketplace declaration the user set up deliberately. */
export function pluginRegistrationSteps(repoRoot: string): string[][] {
  return [
    ['plugin', 'marketplace', 'remove', 'captain-memo', '--scope', 'user'],
    ['plugin', 'marketplace', 'add', repoRoot],
    ['plugin', 'install', 'captain-memo@captain-memo'],
  ];
}

function registerPlugin(mode: InstallMode): void {
  clearPluginRemoved();   // the owner is installing the plugin on purpose: the worker's heal may look after it again
  // Already installed from another marketplace (Claude Code's plugin directory, #1752): a second registration would run
  // every hook twice. The worker's heal leaves it alone too (pluginRegistration matches the name in any marketplace).
  const other = captainMemoFromOtherMarketplace();
  if (other) { ok(`Claude Code already has the plugin from the ${other} marketplace: not registering a second copy`); return; }
  // Run `claude plugin marketplace add <repo> && claude plugin install captain-memo@captain-memo`
  // — that's how Claude Code actually picks up the plugin (manifest, hooks,
  // MCP server, slash commands). The earlier symlink-into-~/.claude/plugins/
  // approach didn't register the plugin in Claude Code's internal catalog.
  //
  // In user mode we just run `claude` directly. In system mode, the wizard is
  // running as root — we drop privileges to SUDO_USER so claude reads/writes
  // the user's settings, not root's.
  const runAsUser = (cmd: string, args: string[], opts: { quiet?: boolean } = {}) => {
    // quiet → capture output instead of inheriting the terminal. Used for the
    // best-effort marketplace-remove below, whose "marketplace not found" on a
    // fresh install is expected and shouldn't alarm the user.
    const stdio = opts.quiet ? 'pipe' : 'inherit';
    // Windows: no sudo / no privilege-drop — always run `claude` directly as the
    // current user. (`mode` is always 'user' on the Windows fork.)
    if (!isWindows && mode === 'system' && process.env.SUDO_USER) {
      return spawnSync('sudo', ['-u', process.env.SUDO_USER, '-E', cmd, ...args], { stdio });
    }
    return spawnSync(cmd, args, { stdio });
  };

  // Force a fresh copy of the plugin into Claude Code's cache on EVERY install/upgrade.
  // A `directory`-source marketplace is snapshotted at add-time; a bare `marketplace add`
  // is a no-op once the entry exists, so a plugin file that changed since the marketplace
  // was first added (notably hooks.json) stays FROZEN in the cache and the hooks keep
  // launching the OLD command. This is exactly what broke after the bin/→dist/ hook move:
  // caches first added at 0.1.0 kept invoking the since-deleted `bin/captain-memo-hook`.
  // Removing first guarantees the `add` below re-copies the current plugin. Best-effort
  // and quiet — on a fresh install there's nothing to remove and that non-zero exit is fine.
  // (Scoped to `user` so a project/local-scoped declaration is left untouched.)
  const steps = pluginRegistrationSteps(REPO_ROOT);
  runAsUser('claude', steps[0]!, { quiet: true });

  // Idempotent — if the marketplace already exists, claude prints a notice and exits 0.
  const r1 = runAsUser('claude', steps[1]!);
  if (r1.status !== 0) {
    warn(`'claude plugin marketplace add' failed (exit ${r1.status})`);
    info('You can register manually later:');
    info(`  claude plugin marketplace add ${REPO_ROOT}`);
    info(`  claude plugin install captain-memo@captain-memo`);
    return;
  }

  const r2 = runAsUser('claude', steps[2]!);
  if (r2.status !== 0) {
    warn(`'claude plugin install' failed (exit ${r2.status})`);
    info('You can install manually later: claude plugin install captain-memo@captain-memo');
    return;
  }
  ok('plugin registered with Claude Code (captain-memo@captain-memo · enabled · scope: user)');
}

// Post-install: auto-detect OTHER MCP-speaking AI tools (Codex, Gemini, opencode, Cursor, …)
// and wire each to the SAME worker so they share one corpus. Best-effort and
// fully decoupled — a cross-AI wiring failure must NEVER fail the core install
// (everything is wrapped; we only warn). Skipped entirely with --no-cross-ai.
function wireCrossAi(opts: InstallOptions): void {
  if (opts.noCrossAi) { info('skipped cross-AI wiring (--no-cross-ai)'); return; }
  try {
    const mcpCommand = ['bun', join(REPO_ROOT, 'plugin/dist/mcp-server.js')];
    const skillSource = join(REPO_ROOT, 'skills/captain-memo/SKILL.md');
    // Say what is about to happen, then narrate each tool BEFORE probing it. Every line this
    // step used to print came after the work finished, so a slow probe left nothing on screen
    // but the section header — and an operator, reasonably, killed the installer. Whatever
    // line is last now names the tool it is on.
    // Say how long this can take, honestly. Detection is instant (19ms for eight probes);
    // WIRING runs each tool's own CLI, and `gemini mcp add` alone measured ~5s — which is
    // what the silent pause actually was.
    info('Looking for other AI CLIs, then registering the shared worker with each.');
    info('Detection is instant; wiring a tool runs its own CLI and can take a few seconds.');
    const results = connectCrossAi({
      mcpCommand, skillSource,
      onProbe: (tool, phase) => {
        // Erase before repainting — a bare \r leaves the tail of a longer previous line behind
        // ("checking codex…" → "wiring codex…" rendered as "· wiring codex…x…"). See connect.ts.
        process.stdout.write(`${PROBE_CLEAR}  · ${phase === 'detect' ? 'checking' : 'wiring'} ${tool}…${phase === 'detect' ? '' : '\n'}`);
      },
    });
    process.stdout.write(PROBE_CLEAR);   // clear the last in-place probe line
    if (results.length === 0) {
      info('No other AI tools detected (Codex, Gemini, opencode, …) — only Claude Code wired.');
    } else {
      info('Wired other AI tools to the shared memory worker:');
      printConnectReport(results);
    }
  } catch (e) {
    warn(`cross-AI wiring skipped (${(e as Error).message}); core install is unaffected.`);
    info('You can retry anytime: captain-memo connect');
  }
}

function probeHealth(): void {
  const res = spawnSync('curl', ['-s', '-m', '3', 'http://127.0.0.1:39888/health'], { encoding: 'utf-8' });
  if (res.stdout.includes('"healthy":true')) ok('worker is responding on http://127.0.0.1:39888');
  else warn('worker not yet responding (initial indexing on a large corpus can take minutes — check '
    + (isMac ? '`tail -f ~/.captain-memo/logs/captain-memo-worker.err.log`'
             : isWindows ? 'the log dir under %LOCALAPPDATA%\\captain-memo\\logs'
             : '`journalctl -u captain-memo-worker -f`') + ')');
}

// --- Windows install (native; no systemd / no sudo) -------------------------
// Forked from installCommand() so the Linux systemd/sudo/POSIX flow stays
// byte-for-byte untouched. Supervision is per-user Scheduled Tasks via the
// ServiceManager abstraction; secrets reach the worker via worker.env +
// loadWorkerEnv() (no EnvironmentFile= equivalent on Windows).
// Add captain-memo's MCP tools to the user's settings `permissions.allow` so the
// agent can call them without a per-call prompt — and so "don't ask" mode doesn't
// auto-deny them. A plugin can't self-grant via `claude plugin install`, but this
// user-run installer can. Best-effort: a settings-write failure never aborts install.
function grantMcpPermissions(opts: InstallOptions, settingsPath: string): void {
  if (opts.noGrantPermissions) { info('skipped MCP-tool permission grant (--no-grant-permissions)'); return; }
  try {
    const { added } = grantPluginToolPermissions(settingsPath);
    ok(added
      ? `allowed captain-memo's MCP tools in ${settingsPath} (no per-call prompts)`
      : `captain-memo's MCP tools already allowed in ${settingsPath}`);
  } catch (e) {
    warn(`couldn't update permissions in ${settingsPath}: ${(e as Error).message}`);
    info('Allow them manually: add "mcp__plugin_captain-memo_captain-memo__*" to permissions.allow');
  }
}

/** What to tell a person whose worker Scheduled Task would not register. The Administrator-shell cause is a HYPOTHESIS
 *  (a task registered from an elevated shell may not be overwritable from a normal one; seen as `ERROR: Access is denied.`
 *  in the field) and is worded as one, shown only for a `schtasks /Create` failure (windows-scheduled-task.ts).
 *  The Principal check shows who the task RUNS as, not who may rewrite it; the security descriptor is the one that tells. */
export function windowsWorkerTaskFailureLines(message: string): string[] {
  const lines = [`The worker service step FAILED: ${message}`];
  if (/schtasks \/Create failed/i.test(message)) {
    lines.push(
      'If a captain-memo-worker task already exists, it may have been registered from an Administrator shell, and Windows then',
      'refuses to overwrite it from a normal one (a possible cause, not confirmed on this machine). To look:',
      '  Who the task runs as (this does NOT show who may overwrite it):',
      '    Get-ScheduledTask -TaskName captain-memo-worker | Select -ExpandProperty Principal',
      '  Who owns it and what your account may do with it:',
      "    $s=New-Object -ComObject Schedule.Service; $s.Connect(); $s.GetFolder('\\').GetTask('captain-memo-worker').GetSecurityDescriptor(5)",
      'If it is that: from an Administrator PowerShell run',
      '    Unregister-ScheduledTask -TaskName captain-memo-worker -Confirm:$false',
      'then re-run the install from a normal PowerShell.',
    );
  }
  lines.push('The rest of the install (CLI shim, plugin, other AI tools) still ran. When the cause is fixed, run again from the checkout:',
    '    bun src\\cli\\index.ts install --yes');
  return lines;
}

/** The Windows install's service step and CLI-shim step, in one place so neither can take the other down: a worker Scheduled
 *  Task that will not register (or restart) used to throw out of installWindows and skip the shim, leaving a stale
 *  copied one on PATH. The task failure is RETURNED (null = fine), the caller reports it last and exits non-zero. */
export async function installWindowsServiceAndShim(
  sm: ServiceManager, spec: ServiceSpec, port: number, shim: { path: string; installDir: string },
): Promise<string | null> {
  // ----- worker Scheduled Task -----
  header('Installing worker service');
  let taskFailure: string | null = null;
  try {
    await sm.install(spec);
    // restart (NOT start): the Scheduled Task is MultipleInstancesPolicy=IgnoreNew, so
    // Start-ScheduledTask is a NO-OP when the worker is already running (the common
    // "re-run install to update code" case) — leaving the OLD process serving stale code.
    // restart force-stops + reclaims the port, then starts, so the new code actually takes
    // effect. On a fresh install the stop is a harmless no-op before the start.
    await sm.restart(spec.name, { graceful: true, port, force: true });
    ok('worker task registered + (re)started (captain-memo-worker)');
  } catch (e) {
    taskFailure = e instanceof Error ? e.message : String(e);
    warn(`worker service step failed: ${taskFailure}`);
    info('Carrying on with the CLI shim and the other steps; the details come at the end.');
  }

  // ----- drop the legacy standalone watchdog task (removed in 0.2.17) -----
  // The separate captain-memo-watchdog task ran `worker-watchdog` every 5 min, but
  // the Task Scheduler launches bun with an InteractiveToken, so it flashed a
  // console window each tick — and there's no clean no-admin way to hide a task's
  // window (S4U needs elevation; conhost --headless breaks the task lifecycle). The
  // SessionStart/UserPromptSubmit self-heal already reclaims a dead/zombie worker at
  // session boundaries, so the standalone task isn't worth the recurring flash.
  // Remove it if an earlier install registered it. (`worker-watchdog` survives as a
  // manual command for an explicit probe+reclaim.) Best-effort: a cleanup failure
  // must not abort an otherwise-good install.
  try {
    if ((await sm.status('captain-memo-watchdog')) !== 'not-installed') {
      await sm.remove('captain-memo-watchdog');
      ok('removed the legacy watchdog task (session self-heal covers recovery)');
    }
  } catch { /* best-effort — leave a stray task rather than fail the install */ }

  // ----- CLI shim -----
  header('Linking CLI shim');
  try {
    mkdirSync(dirname(shim.path), { recursive: true });
    // WRITTEN with the checkout's absolute path, not copied: the checkout's own bin\captain-memo.cmd resolves
    // the entry point relative to itself (`%~dp0..\src`), which is wrong once it lives under %LOCALAPPDATA% —
    // every install whose checkout was not at the default folder had a dead `captain-memo` command.
    writeFileSync(shim.path, windowsCliShim(shim.installDir));
    ok(`installed ${shim.path} → ${shim.installDir}`);
    // Don't clobber PATH with setx (it truncates long PATHs and is easy to misuse).
    // Print one clear, idiot-proof instruction instead.
    warn(`Add this folder to your PATH so you can run \`captain-memo\` from anywhere:`);
    info(`  ${dirname(shim.path)}`);
    info('  (Settings → Edit environment variables for your account → Path → New → paste the line above)');
    info(`Until then you can run it directly:  bun bin\\captain-memo <cmd>`);
  } catch (e) {
    warn(`could not install CLI shim: ${e instanceof Error ? e.message : String(e)}`);
    info(`Run the CLI directly instead:  bun bin\\captain-memo <cmd>`);
  }
  return taskFailure;
}

/** Windows install, last step (#205): offer to put Captain Memo's folders on Defender's exclusion list. Opt-in, default NO, and it
 *  never elevates: from a normal shell the answer is the command for the user to run in an Administrator PowerShell; only an install
 *  that is ALREADY elevated runs it, and only after a yes. Silent only when the folders are already covered: a read that failed says
 *  nothing about whether Defender is the antivirus, and an offer that defaults to no costs a person with another antivirus one keypress.
 *  A headless install (--yes, or no TTY) does not ask: it prints the command once. */
export function offerDefenderExclusions(o: {
  read: DefenderRead; targets: string[]; nonInteractive: boolean; confirm: () => boolean; apply: (paths: string[]) => boolean;
}): 'skipped' | 'declined' | 'applied' | 'advised' {
  const v = defenderVerdict(o.read, o.targets);
  if (v.kind === 'covered' || v.kind === 'inactive') return 'skipped';   // inactive: another antivirus does the scanning
  header('Windows Defender (optional)');
  const line = `    ${defenderAddCommand(o.targets)}`;
  if (o.nonInteractive) {
    info('Optional, Windows Defender: it scans every write to the folders Captain Memo uses, which slows indexing. To exclude only these folders, run this in an Administrator PowerShell:');
    info(line);
    return 'advised';
  }
  info(defenderExplanation(o.targets));
  if (!o.confirm()) { info('Skipped. `captain-memo doctor` shows the command whenever you want it.'); return 'declined'; }
  if (o.read.ok && o.read.admin && o.apply(o.targets)) { ok('Defender now skips those folders'); return 'applied'; }
  info('Run this in an Administrator PowerShell:');
  info(line);
  return 'advised';
}

async function installWindows(args: string[], opts: InstallOptions): Promise<number> {
  printMiniBanner();

  // The captain-memo project/plugin root (where src/worker/index.ts lives).
  const INSTALL_DIR = resolve(import.meta.dir, '../../..');
  const port = DEFAULT_WORKER_PORT;

  // Preflight: the ONLY hard requirement is bun on PATH. Never call
  // uname/systemctl/sudo/getent/df or read /proc.
  let bunPath: string;
  try {
    bunPath = probeBun();
  } catch {
    fail('`bun` not found. Install bun (https://bun.com) first, then re-run.');
  }
  // probeBun() returns process.execPath as a last resort, so guard against a
  // path that doesn't actually exist.
  if (!bunPath || !existsSync(bunPath)) {
    fail('`bun` not found on PATH. Install bun (https://bun.com) first, then re-run.');
  }
  info(`bun:    ${bunPath}`);
  info(`source: ${INSTALL_DIR}`);

  let existing: Partial<WizardConfig> | undefined;
  { const bak = restoreWorkerEnvBackup(WORKER_ENV_PATH); if (bak) info(`restored your settings from ${bak}`); }   // after an uninstall
  if (existsSync(WORKER_ENV_PATH)) {
    info(`detected existing config: ${WORKER_ENV_PATH}`);
    // Re-installing: load the existing config as the fallback so an upgrade NEVER
    // drops the user's settings (API key, models, endpoints, watch paths) — flags
    // and env still override. (Passing {} here was the bug: `install --yes` rewrote
    // worker.env from defaults and silently produced a keyless, non-embedding file.)
    if (opts.nonInteractive || askYesNo('Reconfigure (re-ask all questions)?', true)) existing = loadExistingConfig(WORKER_ENV_PATH);
    else info('keeping current config; re-running setup steps only.');
  }

  // gatherConfig() is the same wizard the Linux path uses; opts make it headless.
  const cfg = gatherConfig(existing, opts, undefined, await probeSummarizerLogins());

  console.log();
  header('Summary');
  info(`mode:        windows (per-user Scheduled Task)`);
  info(`summarizer:  ${cfg.summarizer} (model=${cfg.summarizerModel})`);
  info(`embedder:    ${cfg.embedder} ${cfg.embedder === 'local-sidecar' ? '' : `(${cfg.embedderEndpoint})`}`);
  info(`watch:       ${cfg.watchMemory || '(none)'}`);

  // Hardware checks only matter for the LOCAL embedder (hosted runs on someone
  // else's GPUs — local CPU/RAM/disk are irrelevant). Use platform.ts probes;
  // these are warnings only (non-fatal), matching the Linux WARN semantics.
  if (cfg.embedder === 'local-sidecar') {
    console.log();
    console.log('\x1b[1mPre-flight checks\x1b[0m');

    // Python 3.11+ for the sidecar venv. `py -3.11` is the Windows launcher idiom;
    // fall back to bare `python`. Non-fatal warn (install-embedder.ps1 re-checks).
    let pyOut = '';
    const pyLauncher = spawnSync('py', ['-3.11', '--version'], { encoding: 'utf-8' });
    if (pyLauncher.status === 0) pyOut = (pyLauncher.stdout || pyLauncher.stderr).trim();
    else {
      const py = spawnSync('python', ['--version'], { encoding: 'utf-8' });
      if (py.status === 0) pyOut = (py.stdout || py.stderr).trim();
    }
    if (pyOut) ok(`Python: ${pyOut}`);
    else warn('Python 3.11 not found (`py -3.11` / `python`). The local embedder needs it — install from python.org or pick a hosted embedder.');

    const ramGb = totalMemGb();
    if (ramGb >= 4) ok(`RAM: ${ramGb.toFixed(1)} GB`);
    else warn(`RAM: ${ramGb.toFixed(1)} GB (4 GB+ recommended; embedder + worker peak ~3 GB)`);

    const diskGb = await diskFreeGb(DATA_DIR);
    if (diskGb === Infinity) info('Disk: free space unknown (skipping check)');
    else if (diskGb >= 5) ok(`Disk: ${diskGb.toFixed(1)} GB free`);
    else warn(`Disk: ${diskGb.toFixed(1)} GB free (5 GB+ recommended; embedder venv + model = ~3.3 GB)`);
  }

  console.log();
  // Non-interactive: proceed without the confirmation prompt.
  if (!opts.nonInteractive && !askYesNo('Proceed with install?', true)) {
    info('aborted; nothing changed.');
    return 0;
  }

  // ----- worker.env -----
  header('Writing worker config');
  if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true });
  // Same key=value content the Linux path emits (data lives in the user's home), and the same
  // preserve-hand-edits-on-reinstall behavior so fleet/Tide/QM tuning survives.
  const { body, kept } = composeWorkerEnvBody(workerEnvLines(cfg, DATA_DIR), WORKER_ENV_PATH);
  // Only rewrite worker.env when its content actually changes — a no-op reinstall
  // (e.g. re-running install just to update code) must leave the file (bytes + mtime)
  // untouched so user secrets/config are never churned. composeWorkerEnvBody already
  // preserves hand-added keys, so an unchanged config produces byte-identical output.
  const existingEnv = existsSync(WORKER_ENV_PATH) ? readFileSync(WORKER_ENV_PATH, 'utf-8') : null;
  if (existingEnv === body) {
    ok(`worker.env unchanged — left as-is${kept > 0 ? ` (${kept} hand-added setting${kept === 1 ? '' : 's'} preserved)` : ''}`);
  } else {
    backupWorkerEnv(WORKER_ENV_PATH);   // the previous state survives the rewrite as worker.env.bak
    writeFileSync(WORKER_ENV_PATH, body);
    ok(`wrote ${WORKER_ENV_PATH}${kept > 0 ? ` (preserved ${kept} hand-added setting${kept === 1 ? '' : 's'})` : ''}`);
    // NTFS ACL-lock: 0600 is meaningless on Windows. Strip inheritance and grant
    // only the current user full control. Best-effort — warn but don't abort. Gated on
    // the write so a no-op reinstall doesn't touch the file's ACLs/metadata either.
    const userName = process.env.USERNAME ?? process.env.USER ?? '';
    const icaclsArgs = [WORKER_ENV_PATH, '/inheritance:r', '/grant:r', `${userName}:F`];
    const acl = spawnSync('icacls', icaclsArgs, { encoding: 'utf-8' });
    if (acl.status === 0) ok('locked worker.env to current user (icacls)');
    else warn(`could not ACL-lock worker.env (icacls exit ${acl.status ?? '?'}); secrets are readable by other local users`);
  }

  // ----- local embedder sidecar (optional) -----
  if (cfg.embedder === 'local-sidecar') {
    header('Installing embedder sidecar');
    const embedDir = join(DATA_DIR, 'embed');
    try {
      await getEmbedderInstaller().install({ installDir: embedDir, model: cfg.embedderModel, port });
      ok('embedder sidecar installed');
      // Register the embedder Scheduled Task (uvicorn from the venv).
      await getServiceManager().install({
        name: 'captain-memo-embed',
        description: 'Captain Memo local embedder',
        exec: [join(embedDir, 'venv', 'Scripts', 'uvicorn.exe'), 'app:app', '--host', '127.0.0.1', '--port', String(port)],
        workingDir: join(INSTALL_DIR, 'services', 'embed'),
        autostart: true,
        restartOnFailure: true,
        watchdogIntervalSec: 300,
        logDir: LOGS_DIR,
      });
      await getServiceManager().start('captain-memo-embed');
      ok('embedder task registered + started (captain-memo-embed)');
    } catch (e) {
      warn(`embedder sidecar setup failed: ${e instanceof Error ? e.message : String(e)}`);
      info('Worker install continues; you can re-run install or switch to a hosted embedder later.');
    }
  }

  // ----- worker Scheduled Task + CLI shim (the shim is written even when the task will not register) -----
  // Launch the (console-app) worker through wscript + hidden-launch.js so the
  // Task Scheduler doesn't pop a console window on every start. wscript has no
  // console of its own and the wrapper WAITS on the bun child, so the task still
  // stays "Running" for the worker's lifetime (recovery lifecycle unchanged). The
  // reclaim kills the bun child by port; wscript then exits and the task goes Ready.
  let launcher = join(INSTALL_DIR, 'scripts', 'hidden-launch.js');
  try { launcher = installLauncher(INSTALL_DIR); }
  catch (e) { warn(`could not copy the launcher (${e instanceof Error ? e.message : String(e)}); the task uses ${launcher}`); }
  let workerTaskFailure = await installWindowsServiceAndShim(getServiceManager(), {
    name: 'captain-memo-worker',
    description: 'Captain Memo worker',
    exec: workerTaskExec(launcher, bunPath),
    workingDir: INSTALL_DIR,
    envFile: WORKER_ENV_PATH,
    autostart: true,
    restartOnFailure: true,
    watchdogIntervalSec: 300,
    logDir: LOGS_DIR,
  }, port, { path: windowsCliShimPath(), installDir: INSTALL_DIR });

  // ----- register the plugin with Claude Code (best-effort) -----
  header('Registering Claude Code plugin');
  registerPlugin('user');
  grantMcpPermissions(opts, join(homedir(), '.claude', 'settings.json'));

  // ----- health probe -----
  header('Health probe');
  if (!workerTaskFailure) {
    const w = await waitForWorker({
      probe: async () => {
        try {
          const res = await fetch(`${workerBaseUrl(port)}/health`, { signal: AbortSignal.timeout(5_000) });   // an orphaned listener would otherwise hang the installer
          return res.ok && (await res.text()).includes('"healthy":true') ? 'healthy' : 'starting';
        } catch { return 'down'; }
      },
    });
    if (w.kind === 'healthy') ok(`worker is responding on ${workerBaseUrl(port)}`);
    else if (w.kind === 'starting') warn('worker responded but is not healthy yet: initial indexing on a large corpus can take minutes');
    else if (w.kind === 'no-answer') warn(`worker not yet responding on ${workerBaseUrl(port)} (initial indexing can take minutes — check ${join(LOGS_DIR, 'worker.log')})`);
    else {
      workerTaskFailure = `the worker did not start: its task ended with result ${w.result}. Its log, if it got that far: ${join(LOGS_DIR, 'worker.log')}`;
      warn(workerTaskFailure);
    }
  } else info('skipped: the worker service step failed (details at the end)');

  header('Wiring other AI tools (shared memory)');
  wireCrossAi(opts);

  offerDefenderExclusions({
    read: readDefenderExclusions(), targets: defenderTargets({ dataDir: DATA_DIR, repoRoot: INSTALL_DIR }), nonInteractive: opts.nonInteractive,
    confirm: () => askYesNo('Exclude those folders from Defender scanning?', false), apply: applyDefenderExclusions,
  });

  // Reported LAST, so it is the last thing on screen, and exits non-zero: the install did not finish what it set out to do.
  if (workerTaskFailure) {
    console.log();
    console.log('  \x1b[31m✗\x1b[0m The install finished, but the worker service step FAILED.');
    for (const line of windowsWorkerTaskFailureLines(workerTaskFailure)) info(line);
    return 1;
  }

  console.log();
  ok('Captain Memo installed.');
  console.log();
  info('What now:');
  info('  • Restart any open Claude Code sessions for plugin hooks to take effect.');
  info('  • Other AI tools share the SAME memory — re-run wiring anytime: captain-memo connect');
  info('  • The worker runs as a per-user Scheduled Task and autostarts at logon.');
  info(`  • Logs:          ${join(LOGS_DIR, 'worker.log')}`);
  info('  • Check status:  captain-memo doctor');
  info('  • View config:   captain-memo config show');
  info('  • Roll back:     captain-memo uninstall');
  return 0;
}

export async function installCommand(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`Usage: captain-memo install [--user|--system] [--yes] [flags]

DEFAULT: --user (no sudo)
  Embedder:    ~/.captain-memo/embed/  (Python venv + voyage-4-nano)
  Systemd:     ~/.config/systemd/user/captain-memo-{worker,embed}.service
  Config:      ~/.config/captain-memo/worker.env
  Plugin:      ~/.claude/plugins/captain-memo

WITH --system (sudo): for headless servers / multi-user / always-on boxes.
  Installs to /opt + /etc + /etc/systemd/system. Survives any user logout.

NON-INTERACTIVE (headless / CI / non-TTY stdin):
  Pass --yes (or -y) to never prompt. A non-TTY stdin is auto-detected and
  also disables prompts. Each setting can be supplied by a flag, an env var,
  or (TTY only) the prompt; on a re-install the EXISTING worker.env is the
  fallback, so an upgrade never drops your settings. Precedence:
  flag > env > existing config > default.

  --embedder <voyage-hosted|local-sidecar|openai-compatible|skip>
                                   (env CAPTAIN_MEMO_EMBEDDER)
  --voyage-key <key>               Voyage API key for the hosted embedder
                                   (env CAPTAIN_MEMO_EMBEDDER_API_KEY)
  --voyage-model <model>           Voyage / external embedder model
                                   (env CAPTAIN_MEMO_EMBEDDER_MODEL)
  --embedding-dim <n>              Embedding dimension
                                   (env CAPTAIN_MEMO_EMBEDDING_DIM)
  --watch <auto|all-projects|none|GLOB>
                                   auto = detect every installed assistant's
                                   memory (Claude, Codex, Gemini, Cursor, ...).
                                   (env CAPTAIN_MEMO_WATCH_MEMORY)
  --summarizer <claude-oauth|anthropic|claude-code|openai-compatible|codex|agy>
                                   (env CAPTAIN_MEMO_SUMMARIZER_PROVIDER)
                                   codex = ChatGPT Plus/Pro via codex exec.
                                   agy   = Google account via Antigravity CLI.
                                   Both are no-API-key; each needs its own login.
  --openai-endpoint <url>          OpenAI-compatible endpoint (summarizer/embedder)
                                   (env CAPTAIN_MEMO_OPENAI_ENDPOINT)
  --openai-key <key>               OpenAI-compatible API key
                                   (env CAPTAIN_MEMO_OPENAI_API_KEY)
  --anthropic-key <key>            Anthropic API key for --summarizer anthropic
                                   (env ANTHROPIC_API_KEY)
  --watch <all-projects|none|path> Memory dirs to watch; a path/glob = custom
                                   (env CAPTAIN_MEMO_WATCH_MEMORY)
  --yes, -y                        No prompts; reuse existing config (flags/env override, defaults fill the rest)
  --no-cross-ai                    Skip auto-wiring other AI tools (Codex/Gemini/opencode/…) to the shared worker

After install, other detected AI tools (Codex, Gemini, opencode, …) are auto-wired
to the SAME memory worker (best-effort; never fails the install). Re-run anytime
with \`captain-memo connect\`, or skip with --no-cross-ai.

Both modes: re-running preserves existing config (flags/env override). To remove: captain-memo uninstall`);
    return 0;
  }

  // Parse flags + env once; threaded through both the Windows and Linux paths.
  const opts = parseInstallOptions(args);

  // Windows fork — the whole Linux flow below this point is systemd/sudo/POSIX
  // and stays byte-for-byte untouched. Native Windows takes its own path.
  if (isWindows) return installWindows(args, opts);

  printMiniBanner();

  // Mode: explicit flag wins; otherwise auto-detect (root → ask, non-root → user)
  let mode: InstallMode;
  if (args.includes('--system')) mode = 'system';
  else if (args.includes('--user')) mode = 'user';
  else if (process.getuid && process.getuid() === 0 && opts.nonInteractive) {
    // Root, no explicit flag, can't prompt — default to system-wide (the only
    // mode that makes sense for root; user-level would install into /root).
    mode = 'system';
  } else if (process.getuid && process.getuid() === 0) {
    // Running as root without an explicit flag — ask once.
    console.log('\n\x1b[1;36mCaptain Memo install wizard\x1b[0m\n───────────────────────────');
    mode = ask('Install as user-level (recommended for personal use) or system-wide (headless server / multi-user)?', [
      { value: 'user', label: 'User-level — installs to ~/.captain-memo/, no further sudo needed', recommended: true },
      { value: 'system', label: 'System-wide — installs to /opt + /etc, runs as a system daemon' },
    ]) as InstallMode;
    // If user picked 'user' while running as root, we can't proceed (would install to /root/.captain-memo).
    if (mode === 'user' && process.getuid() === 0) {
      fail('You ran with sudo but picked user-level install. Re-run WITHOUT sudo for user-level install.');
    }
  } else {
    mode = 'user';
  }

  ensureSudoFor(mode);
  { const r = rootForeignHomeRefusal(mode, process.getuid?.() ?? null, process.env.SUDO_USER); if (r) fail(r); }
  const paths = resolvePaths(mode);

  const bunPath = whichBun();
  info(`mode:   ${mode}`);
  info(`bun:    ${bunPath}`);
  info(`source: ${REPO_ROOT}`);

  let existing: Partial<WizardConfig> | undefined;
  { const bak = restoreWorkerEnvBackup(paths.envFile); if (bak) info(`restored your settings from ${bak}`); }   // after an uninstall
  if (existsSync(paths.envFile)) {
    info(`detected existing config: ${paths.envFile}`);
    // Re-installing: load the existing config as the fallback so an upgrade NEVER
    // drops the user's settings (API key, models, endpoints, watch paths) — flags
    // and env still override. (Passing {} here was the bug: `install --yes` rewrote
    // worker.env from defaults and silently produced a keyless, non-embedding file.)
    if (opts.nonInteractive || askYesNo('Reconfigure (re-ask all questions)?', true)) existing = loadExistingConfig(paths.envFile);
    else info('keeping current config; re-running setup steps only.');
  }

  const cfg = gatherConfig(existing, opts, undefined, await probeSummarizerLogins());

  console.log();
  header('Summary');
  info(`mode:        ${mode}`);
  info(`summarizer:  ${cfg.summarizer} (model=${cfg.summarizerModel})`);
  info(`embedder:    ${cfg.embedder} ${cfg.embedder === 'local-sidecar' ? '' : `(${cfg.embedderEndpoint})`}`);
  info(`watch:       ${cfg.watchMemory || '(none)'}`);
  { const w = rootServiceWarning(mode, process.getuid?.() ?? null, process.env.SUDO_USER); if (w) warn(w); }

  const pf = preflight({ wantLocalEmbedder: cfg.embedder === 'local-sidecar' });
  const pfOk = printPreflight(pf);
  if (!pfOk) {
    console.log();
    // Non-interactive: a failing pre-flight check is fatal — there's nobody to
    // confirm "continue anyway", and silently proceeding could install broken.
    if (opts.nonInteractive) {
      fail('pre-flight checks failed (non-interactive mode aborts rather than guess). Fix the FAIL items above, or re-run interactively to override.');
    }
    if (!askYesNo('Some checks failed. Continue anyway?', false)) {
      info('aborted.');
      return 1;
    }
  }

  console.log();
  // Non-interactive: proceed without the confirmation prompt.
  if (!opts.nonInteractive && !askYesNo('Proceed with install?', true)) {
    info('aborted; nothing changed.');
    return 0;
  }

  if (cfg.embedder === 'local-sidecar') {
    header('Installing embedder sidecar');
    installEmbedder(paths);
  }

  header('Writing worker config');
  writeWorkerEnv(cfg, paths);

  header('Installing worker service');
  if (isMac) {
    // launchd, via the ServiceManager. NOT installWorkerService(): that writes a systemd
    // unit and shells out to systemctl, which does not exist here. Doing it anyway is
    // what produced "worker service enabled + started" on a Mac with no systemd at all.
    await getServiceManager().install({
      name: 'captain-memo-worker',
      description: 'Captain Memo worker',
      exec: [bunPath, 'src/worker/index.ts'],
      workingDir: REPO_ROOT,
      envFile: paths.envFile,
      autostart: true,
      restartOnFailure: true,
      logDir: LOGS_DIR,
    });
    // NO restart() here. install() has already bootstrapped the agent, and RunAtLoad
    // started it; a further launch lands inside launchd's ThrottleInterval, where
    // kickstart BLOCKS instead of obeying. That third call is what timed out in the
    // field. install() verifies the job is actually running before returning.
    ok('worker LaunchAgent installed + started (~/Library/LaunchAgents/com.captainmemo.worker.plist)');
  } else {
    installWorkerService(paths, bunPath);
  }

  header('Registering Claude Code plugin');
  registerPlugin(mode);
  grantMcpPermissions(opts, join(realUserAndGroup().home, '.claude', 'settings.json'));

  header('Linking CLI shim');
  installCliShim(mode);

  header('Health probe');
  probeHealth();

  header('Wiring other AI tools (shared memory)');
  wireCrossAi(opts);

  console.log();
  ok('Captain Memo installed.');
  console.log();
  info('What now:');
  info('  • Restart any open Claude Code sessions for plugin hooks to take effect.');
  info('  • Other AI tools share the SAME memory — re-run wiring anytime: captain-memo connect');
  info('  • Check status:  captain-memo doctor');
  info('  • View config:   captain-memo config show');
  info('  • Roll back:     captain-memo uninstall' + (mode === 'system' ? ' --system' : ''));
  if (mode === 'user' && !isMac && !isWindows) {
    console.log();
    info('Tip: to keep services running after you log out, enable lingering ONCE:');
    info('     sudo loginctl enable-linger $USER');
  }
  if (isMac) {
    console.log();
    info('The worker runs as a LaunchAgent:');
    info('     ~/Library/LaunchAgents/com.captainmemo.worker.plist');
    info('     logs: ~/.captain-memo/logs/   (worker.log / worker.err.log)');
    info('     state: launchctl print gui/$(id -u)/com.captainmemo.worker');
  }
  return 0;
}
