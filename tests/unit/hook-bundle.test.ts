import { test, expect } from 'bun:test';
import { join } from 'path';
import { tmpdir } from 'os';
import { readFileSync, rmSync, mkdtempSync, mkdirSync, writeFileSync, cpSync } from 'fs';
import { NATIVE_PROMPT_HOOK_TIMEOUT_S } from '../../src/shared/paths.ts';

const ROOT = join(import.meta.dir, '../..');
const BUNDLE = join(ROOT, 'plugin/dist/captain-memo-hook.js');

// End-to-end proof that the committed hook bundle actually DISPATCHES to a
// handler — not merely that the file exists (that's covered elsewhere).
//
// Regression 8295f08 shipped a bundle whose dispatcher dynamic-imported handler
// SOURCES by a variable specifier; Bun left those as runtime imports resolving
// to non-existent `../hooks/*.ts` beside the bundle, so every hook failed
// `Cannot find module` and silently no-op'd — the SessionStart banner vanished
// and observations froze for hours before anyone noticed (fail-open exit 0 hid it).
//
// UserPromptSubmit is the ideal worker-free probe: regardless of whether the
// worker answers, the handler ALWAYS echoes the original prompt back on stdout
// (`writeStdout(prompt)` runs unconditionally). If the handler never executes,
// stdout is empty. We point the worker at a closed port so the fetch fails fast
// and the test stays hermetic (never touches a real running worker).
test('committed hook bundle dispatches end-to-end (UserPromptSubmit echoes the prompt)', async () => {
  const TOKEN = 'CAPTAIN_MEMO_DISPATCH_PROBE_42';
  const proc = Bun.spawn(['bun', BUNDLE, 'UserPromptSubmit'], {
    stdin: new TextEncoder().encode(JSON.stringify({ prompt: TOKEN })),
    env: {
      ...process.env,
      CAPTAIN_MEMO_WORKER_PORT: '1', // closed port → fetch fails fast, no real worker
      CAPTAIN_MEMO_HOOK_TIMEOUT_MS: '300',
      CAPTAIN_MEMO_DISABLE_SELF_HEAL: '1', // keep hermetic: don't let revival touch the real service
    },
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  expect(out).toContain(TOKEN);
});

// Degraded-banner contract (v0.2.13): when the worker is unreachable, SessionStart
// must no longer fall silent — it emits a "worker unreachable" banner so the user
// can tell "worker is down" from "the hook regressed" (the ambiguity that made the
// v0.2.3 outage so confusing). Closed worker port (1) forces /stats to fail fast.
// Installed (a worker.env exists) but nothing answers: the degraded banner. With no worker.env the hook says
// "not installed" instead (#1752), so each case gets its own config dir.
function runSessionStartAgainstClosedPort(configDir: string): Promise<string> {
  const proc = Bun.spawn(['bun', BUNDLE, 'SessionStart'], {
    stdin: new TextEncoder().encode(JSON.stringify({ source: 'startup' })),
    env: {
      ...process.env,
      CAPTAIN_MEMO_CONFIG_DIR: configDir,
      CAPTAIN_MEMO_WORKER_PORT: '1', // closed → /stats fails fast
      CAPTAIN_MEMO_SESSION_START_TIMEOUT_MS: '300',
      CAPTAIN_MEMO_DISABLE_SELF_HEAL: '1', // isolate the degraded-banner path (no self-heal)
    },
    stdout: 'pipe',
    stderr: 'ignore',
  });
  return new Response(proc.stdout).text().then(async (out) => { await proc.exited; return out; });
}

test('SessionStart emits a degraded banner (not silence) when the worker is unreachable', async () => {
  const cfg = mkdtempSync(join(tmpdir(), 'cm-installed-'));
  try {
    writeFileSync(join(cfg, 'worker.env'), 'CAPTAIN_MEMO_WORKER_PORT=1\n');
    const out = await runSessionStartAgainstClosedPort(cfg);
    expect(out).toContain('systemMessage');
    expect(out).toContain('worker unreachable');
  } finally { rmSync(cfg, { recursive: true, force: true }); }
});

test('SessionStart says "not installed" when nothing answers and there is no worker.env (#1752)', async () => {
  const cfg = mkdtempSync(join(tmpdir(), 'cm-not-installed-'));
  try {
    const out = await runSessionStartAgainstClosedPort(cfg);
    expect(out).toContain('not installed');
    expect(out).toContain('/captain-memo:setup');
    expect(out).not.toContain('worker unreachable');
  } finally { rmSync(cfg, { recursive: true, force: true }); }
});

// A GitHub-marketplace install runs this bundle from Claude Code's plugin cache: a copy of plugin/ at
// ~/.claude/plugins/cache/<m>/<p>/<ver>/, with no skills/ beside it. SessionStart must still refresh the
// captain-memo skill copies the other CLIs hold (it silently skipped them before plugin/portable/ existed).
test('SessionStart run from a plugin-cache copy refreshes the injected skill copies', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-cache-layout-'));
  try {
    const cache = join(root, 'cache', 'captain-memo', 'captain-memo', '0.0.0');
    cpSync(join(ROOT, 'plugin'), cache, { recursive: true });
    const home = join(root, 'home');
    const stale = join(home, '.codex', 'skills', 'captain-memo', 'SKILL.md');
    mkdirSync(join(stale, '..'), { recursive: true });
    writeFileSync(stale, 'stale snapshot from the day codex was connected\n');
    const proc = Bun.spawn(['bun', join(cache, 'dist', 'captain-memo-hook.js'), 'SessionStart'], {
      stdin: new TextEncoder().encode(JSON.stringify({ source: 'startup' })),
      env: {
        ...process.env,
        HOME: home, USERPROFILE: home,
        CAPTAIN_MEMO_DATA_DIR: join(root, 'data'),
        CAPTAIN_MEMO_WORKER_PORT: '1',
        CAPTAIN_MEMO_SESSION_START_TIMEOUT_MS: '300',
        CAPTAIN_MEMO_DISABLE_SELF_HEAL: '1',
      },
      stdout: 'ignore', stderr: 'ignore',
    });
    await proc.exited;
    expect(readFileSync(stale, 'utf-8')).toBe(readFileSync(join(ROOT, 'skills', 'captain-memo', 'SKILL.md'), 'utf-8'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('committed bundle dispatches exactly one native PostToolUse handler', async () => {
  const received: Array<{ path: string; body: Record<string, unknown> }> = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      received.push({ path: new URL(req.url).pathname, body: await req.json() as Record<string, unknown> });
      return Response.json({ id: 1, queued: true });
    },
  });
  try {
    const proc = Bun.spawn(['bun', BUNDLE, 'CodexPostToolUse'], {
      stdin: new TextEncoder().encode(JSON.stringify({
        session_id: 'native-bundle', turn_id: 'turn-1', cwd: ROOT,
        tool_name: 'apply_patch', tool_input: { patch: '*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch' },
        tool_response: { output: 'Done' },
      })),
      env: { ...process.env, CAPTAIN_MEMO_WORKER_PORT: String(server.port) },
      stdout: 'pipe', stderr: 'pipe',
    });
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    expect(await proc.exited).toBe(0);
    expect(stdout).toBe('');
    expect(stderr).toBe('');
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      path: '/observation/enqueue',
      body: { session_id: 'native-bundle', origin_agent: 'codex', source: 'hook:codex' },
    });
  } finally {
    server.stop();
  }
});

// Drift guard: the COMMITTED bundle could rot relative to src/hooks/dispatcher.ts
// if someone edits the source and forgets `bun run build:plugin`. The committed-
// bundle test catches a stale/broken artifact; this one catches a regressed
// SOURCE by building fresh from bin/captain-memo-hook.ts into a temp file and
// asserting the same self-contained invariants. It builds its own copy, so it is
// immune to CI's pre-test rebuild (which only runs on Linux) and runs identically
// on every OS. Together the two directions are covered without a brittle byte-for-
// byte comparison (bun's output varies across bun versions).
test('hook bundle built fresh from source is self-contained (guards source regression)', async () => {
  const out = join(tmpdir(), `cm-hook-build-${process.pid}.js`);
  const proc = Bun.spawn(
    ['bun', 'build', join(ROOT, 'bin/captain-memo-hook.ts'), '--target', 'bun', '--outfile', out],
    { cwd: ROOT, stdout: 'ignore', stderr: 'ignore' },
  );
  const code = await proc.exited;
  expect(code).toBe(0);
  try {
    const bundle = readFileSync(out, 'utf-8');
    expect(bundle).toContain('silent envelope on each prompt');
    expect(bundle).toContain('/observation/enqueue');
    expect(bundle).toContain('/inject/context');
    expect(bundle).not.toContain('../hooks/');
  } finally {
    rmSync(out, { force: true });
  }
});

// Codex / Gemini / Kimi kill the prompt hook NATIVE_PROMPT_HOOK_TIMEOUT_S after spawning it and throw its
// stdout away. Homework capture used to wait 6 s for the worker regardless, so a slow worker meant the model
// got the bare `todo:` prompt with no word that it was parked. Now the wait fits the budget and the
// "did not confirm" line arrives inside it.
for (const [alias, event] of [
  ['CodexUserPromptSubmit', 'UserPromptSubmit'],
  ['GeminiBeforeAgent', 'BeforeAgent'],
  ['KimiUserPromptSubmit', null],   // plain stdout
] as const) {
  test(`${alias}: homework capture answers inside the host's kill budget when the worker is slow`, async () => {
    const server = Bun.serve({ port: 0, fetch: async () => { await Bun.sleep(8_000); return Response.json({}); } });
    try {
      const started = performance.now();
      const proc = Bun.spawn(['bun', BUNDLE, alias], {
        stdin: new TextEncoder().encode(JSON.stringify({ session_id: 't', cwd: '/tmp', prompt: 'todo: x' })),
        env: { ...process.env, CAPTAIN_MEMO_WORKER_PORT: String(server.port) },
        stdout: 'pipe', stderr: 'ignore',
      });
      const out = await new Response(proc.stdout).text();
      await proc.exited;
      expect(performance.now() - started).toBeLessThan(NATIVE_PROMPT_HOOK_TIMEOUT_S * 1000);
      if (event) {
        const parsed = JSON.parse(out) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
        expect(parsed.hookSpecificOutput.hookEventName).toBe(event);
        expect(parsed.hookSpecificOutput.additionalContext).toMatch(/did not confirm/);
      } else {
        expect(out).toMatch(/did not confirm/);
      }
    } finally { server.stop(true); }
  }, 15_000);
}

// The 1.0 milestone line is built from the two versions alone, so the upgrade banner shows it first, right under the
// header, even when the worker cannot answer /whats-new. Run against the source entry AND the committed bundle: plugin
// installs run only the bundle, and a stale one (not rebuilt after a src change) silently drops the line.
for (const [label, entry] of [['source', join(ROOT, 'bin/captain-memo-hook.ts')], ['committed bundle', BUNDLE]] as const) {
  test(`SessionStart upgrade banner leads with the 1.0 milestone with the worker down (${label})`, async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cm-hook-milestone-'));
    try {
      writeFileSync(join(dataDir, '.install-version'), '0.66.5\n');
      writeFileSync(join(dataDir, 'worker.env'), '');                     // an install, so not the "not installed" banner
      const proc = Bun.spawn(['bun', entry, 'SessionStart'], {
        stdin: new TextEncoder().encode(JSON.stringify({ source: 'startup' })),
        env: {
          ...process.env,
          CAPTAIN_MEMO_DATA_DIR: dataDir,
          CAPTAIN_MEMO_WORKER_PORT: '1',
          CAPTAIN_MEMO_SESSION_START_TIMEOUT_MS: '300',
          CAPTAIN_MEMO_DISABLE_SELF_HEAL: '1',
        },
        stdout: 'pipe', stderr: 'ignore',
      });
      const out = await new Response(proc.stdout).text();
      await proc.exited;
      const lines = (JSON.parse(out).systemMessage as string).split('\n');
      expect(lines[0]).toStartWith('⚓ Captain Memo self-upgraded: v0.66.5 → v');
      expect(lines[1]).toBe('  ⚓ Captain Memo 1.0: the first stable release');
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });
}
