// Claude Code subprocess transport for Summarizer.
//
// Lets Max-plan users skip ANTHROPIC_API_KEY entirely — the `claude` CLI
// authenticates via OAuth/keychain and counts against the user's Max quota.
//
// Trade-offs vs the default Anthropic SDK transport:
//   - +1-2s latency per call (subprocess + Claude Code boot).
//   - Counts against Max session rate limits, not API billing.
//   - Errors come back as `{is_error: true, result: "<message>"}` rather
//     than HTTP 4xx; the parser maps "model_not_found"/"not_found" into a
//     synthetic `Error` with `status: 404` so the existing fallback chain
//     in Summarizer continues to walk.

import { promptForSubprocess, type SummarizerTransport, type SummarizerTransportArgs, type SummarizerTransportResult } from './summarizer.ts';
import { killTree } from '../shared/kill-tree.ts';
import { ACCOUNT_DEFAULT_MODEL } from '../shared/paths.ts';

/**
 * Sentinel model meaning "don't pass --model; let the CLI use its configured default".
 *
 * Same role as CODEX_ACCOUNT_DEFAULT / AGY_ACCOUNT_DEFAULT: the terminal fallback that cannot
 * name a model that has since been retired. Unlike api.anthropic.com — which resolves FULL ids
 * only, so no alias can serve as a last resort (probed 2026-08-09, see paths.ts) — the `claude`
 * CLI takes family ALIASES and maps them to the current release, which is why the default here
 * is the alias `haiku` rather than a dated id (paths.ts:DEFAULT_CLAUDE_CODE_MODEL).
 *
 * A real string (not '') because Summarizer drops falsy entries from the fallback chain.
 */
export const CLAUDE_CODE_ACCOUNT_DEFAULT = ACCOUNT_DEFAULT_MODEL;

/**
 * Subset of the JSON envelope returned by `claude -p --output-format json`.
 * Fields we don't use are intentionally omitted to keep the contract narrow.
 */
interface ClaudeCodeEnvelope {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  api_error_status?: string | null;
  result: string;
}

/**
 * Minimal shape of `Bun.spawn` we depend on. Tests inject a stub.
 */
export type SpawnFn = (args: {
  cmd: string[];
  stdin?: Uint8Array;   // the user prompt, written to the child's stdin and closed
  stdout: 'pipe';
  stderr: 'pipe';
}) => {
  stdout: ReadableStream;
  stderr: ReadableStream;
  exited: Promise<number>;
  // Bun.Subprocess exposes kill(); keep optional so tests can stub a
  // simpler shape without implementing it.
  kill?: (signal?: string | number) => void;
};

/**
 * Flags that cut a `claude -p` call down to what a summary needs: the batch in, one JSON object out.
 *
 * Without them every call boots a whole working session: the user's settings (so every SessionStart
 * and UserPromptSubmit hook runs, Captain Memo's own included), every plugin, every MCP server, the
 * skill listing and the built-in tools. Measured 2026-12-24 on a workstation with a dozen plugins,
 * same one-line prompt: 54,922 input tokens and 6.7 s as a full session, 4,743 tokens and 1.8 s with
 * these. The login is not a setting, so it survives (`--bare` is the flag that drops it).
 *
 * The two '' values are real arguments ("no sources", "no tools"); they survive Bun.spawn and the
 * win32 `claude.cmd` shim (both probed).
 *
 * Opt out with CAPTAIN_MEMO_CLAUDE_CODE_FULL_SESSION=1 on a machine whose `claude` only works through
 * its settings file (an `apiKeyHelper`, a proxy or a gateway under `env`), which `--setting-sources ''`
 * stops it reading. A lean call that fails on the login is also retried without that one flag, and a flag an older
 * `claude` does not know is left out; what worked is kept until the worker restarts. `--tools ''` is never dropped by
 * a retry: the batch is untrusted text, and the session that reads it gets no tools unless the owner opts out above.
 */
export const LEAN_SESSION_FLAGS: readonly (readonly string[])[] = [
  ['--setting-sources', ''],
  ['--strict-mcp-config'],
  ['--disable-slash-commands'],
  ['--tools', ''],
];

export interface ClaudeCodeTransportOptions {
  spawn?: SpawnFn;
  /** Override the binary name; defaults to `claude`. */
  bin?: string;
  /** Extra CLI flags appended after `-p`. Tests may pass `--bare` here. */
  extraArgs?: string[];
}

/**
 * Build a SummarizerTransport that shells out to `claude -p` with the
 * configured model and prompt. JSON output is parsed and re-shaped into
 * the same `{ content, model }` form the SDK transport returns, so the
 * rest of Summarizer is unchanged.
 */
export function createClaudeCodeTransport(opts: ClaudeCodeTransportOptions = {}): SummarizerTransport {
  const spawnFn: SpawnFn = opts.spawn ?? (Bun.spawn as unknown as SpawnFn);
  const bin = opts.bin ?? 'claude';
  const extraArgs = opts.extraArgs ?? [];
  // A summarize call is never resumed, so its transcript is pure waste: each one is ~160 KB under
  // ~/.claude/projects/<worker cwd>/, and a busy day writes thousands of them.
  const NO_TRANSCRIPT = ['--no-session-persistence'];
  let learned: readonly (readonly string[])[] | null = null;   // the session flags this machine's `claude` turned out to accept

  const call = async (args: SummarizerTransportArgs, sessionArgs: readonly string[]): Promise<SummarizerTransportResult> => {
    const cmd = [
      bin, '-p',
      ...(args.model && args.model !== CLAUDE_CODE_ACCOUNT_DEFAULT ? ['--model', args.model] : []),
      '--append-system-prompt', promptForSubprocess(args.system),
      '--output-format', 'json',
      ...sessionArgs,
      ...extraArgs,
    ];
    // The user prompt (the event batch) goes over STDIN — `claude -p` reads it there when no positional is
    // given. As an argument it is capped at 32 K characters on Windows (a long batch loses its events) and a
    // NUL byte in a batch makes Bun.spawn refuse it; see the codex transport for the fleet case.
    const proc = spawnFn({ cmd, stdin: Buffer.from(promptForSubprocess(args.user), 'utf8'), stdout: 'pipe', stderr: 'pipe' });
    // Without a timeout, a hung claude-p subprocess (rare but real — slow
    // models, network blip, prompt edge cases) freezes the worker forever:
    // `await proc.exited` never resolves, `processBatch` never returns,
    // the in-flight guard stays set, the queue stops draining. Cap each
    // call at CAPTAIN_MEMO_SUMMARIZER_TIMEOUT_MS (default 60 s) and let
    // the surrounding catch handle it as a transient failure.
    const timeoutMs = Number(process.env.CAPTAIN_MEMO_SUMMARIZER_TIMEOUT_MS ?? 60_000);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // Tree kill: on win32 the CLI is usually a .cmd shim whose real child survives proc.kill() and keeps
      // the pipes open, so the awaited stdout read below would never resolve and the queue would wedge.
      if (!killTree(proc as { pid?: number })) { try { proc.kill?.(); } catch { /* already exited */ } }
    }, timeoutMs);
    const stderrRead = new Response(proc.stderr).text().catch(() => '');   // drained from the start, awaited only below, and briefly
    const stdoutText = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    clearTimeout(timer);
    if (timedOut) {
      throw new Error(`claude-code transport: timed out after ${timeoutMs}ms`);
    }

    if (!stdoutText.trim()) {
      // Bounded: a grandchild that inherited stderr can hold it open long after `claude` exited.
      const why = (await Promise.race([stderrRead, Bun.sleep(500).then(() => '')])).trim().slice(0, 300);
      throw new Error(`claude-code transport: empty stdout (exit ${exitCode})${why ? `: ${why}` : ''}`);
    }

    let envelope: ClaudeCodeEnvelope;
    try {
      envelope = JSON.parse(stdoutText) as ClaudeCodeEnvelope;
    } catch (err) {
      throw new Error(`claude-code transport: failed to parse JSON envelope: ${(err as Error).message}`);
    }

    if (envelope.is_error) {
      const message = envelope.result || `claude-code transport: error (exit ${exitCode})`;
      const e = new Error(message) as Error & { status?: number };
      // Map model-not-found-style errors to status=404 so the Summarizer's
      // fallback chain walker treats them the same way it treats SDK 404s.
      // The Claude Code CLI surfaces several phrasings for "this model isn't
      // available to you" — catch all of them.
      if (
        /model_not_found|not_found|invalid.*model/i.test(message) ||
        /issue with.*model/i.test(message) ||
        /model.*may not (exist|have access)/i.test(message) ||
        /pick a different model/i.test(message)
      ) {
        e.status = 404;
      }
      throw e;
    }

    if (typeof envelope.result !== 'string') {
      throw new Error(`claude-code transport: missing 'result' field in envelope`);
    }

    return {
      content: [{ type: 'text', text: envelope.result }],
      model: args.model,
    };
  };

  return async (args) => {
    let flags = learned
      ?? (process.env.CAPTAIN_MEMO_CLAUDE_CODE_FULL_SESSION === '1' ? [NO_TRANSCRIPT] : [NO_TRANSCRIPT, ...LEAN_SESSION_FLAGS]);
    for (;;) {
      try {
        const out = await call(args, flags.flat());
        learned = flags;
        return out;
      } catch (err) {
        const message = (err as Error).message;
        const refused = /unknown option '?(--[a-z-]+)/i.exec(message)?.[1];
        // The CLI's own answer about its login, not text off stderr (those messages start with our prefix).
        const login = !message.startsWith('claude-code transport:') && /not logged in|authenticat|invalid api key/i.test(message);
        const drop = refused ?? (login ? '--setting-sources' : null);
        const next = drop === '--tools' ? flags : flags.filter(([name]) => name !== drop);
        if (next.length === flags.length) throw err;
        console.error(`[summarizer] claude-code: retrying without ${drop} (${refused ? 'this `claude` does not know it' : 'the login may live in the settings file'})`);
        flags = next;
      }
    }
  };
}
