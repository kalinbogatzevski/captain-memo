import { test, expect } from 'bun:test';
import { createClaudeCodeTransport, CLAUDE_CODE_ACCOUNT_DEFAULT, type SpawnFn } from '../../src/worker/summarizer-claude-code.ts';

function fakeSpawn(stdoutText: string, exitCode = 0): { spawn: SpawnFn; lastCmd: string[] | null; lastStdin: string | null } {
  let lastCmd: string[] | null = null;
  let lastStdin: string | null = null;
  const spawn: SpawnFn = ({ cmd, stdin }) => {
    lastCmd = cmd;
    lastStdin = stdin ? new TextDecoder().decode(stdin) : null;
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(stdoutText));
        controller.close();
      },
    });
    const stderr = new ReadableStream<Uint8Array>({
      start(controller) { controller.close(); },
    });
    return { stdout, stderr, exited: Promise.resolve(exitCode) };
  };
  return { spawn, get lastCmd() { return lastCmd; }, get lastStdin() { return lastStdin; } } as { spawn: SpawnFn; lastCmd: string[] | null; lastStdin: string | null };
}

test('claude-code transport — happy path returns content + echoes model', async () => {
  const fake = fakeSpawn(JSON.stringify({
    type: 'result', subtype: 'success', is_error: false,
    result: 'hello from claude-code',
  }));
  const t = createClaudeCodeTransport({ spawn: fake.spawn });
  const out = await t({
    model: 'claude-haiku-4-6',
    system: 'sys',
    user: 'usr',
    max_tokens: 200,
  });
  expect(out.content).toEqual([{ type: 'text', text: 'hello from claude-code' }]);
  expect(out.model).toBe('claude-haiku-4-6');
});

test('claude-code transport — passes correct CLI flags', async () => {
  const fake = fakeSpawn(JSON.stringify({ is_error: false, result: 'ok' }));
  const t = createClaudeCodeTransport({ spawn: fake.spawn });
  await t({ model: 'claude-haiku-4-6', system: 'SYS', user: 'USR', max_tokens: 200 });
  const cmd = fake.lastCmd!;
  expect(cmd).toContain('-p');
  expect(cmd).toContain('--model');
  expect(cmd[cmd.indexOf('--model') + 1]).toBe('claude-haiku-4-6');
  expect(cmd[cmd.indexOf('--append-system-prompt') + 1]).toBe('SYS');
  expect(cmd[cmd.indexOf('--output-format') + 1]).toBe('json');
  // a summarize call leaves no transcript behind (73,000 of them piled up on one workstation)
  expect(cmd).toContain('--no-session-persistence');
  // and boots no hooks, plugins, MCP servers, skills or tools: the two '' are real arguments
  expect(cmd[cmd.indexOf('--setting-sources') + 1]).toBe('');
  expect(cmd[cmd.indexOf('--tools') + 1]).toBe('');
  expect(cmd).toContain('--strict-mcp-config');
  expect(cmd).toContain('--disable-slash-commands');
  // user prompt is the last arg
  // the batch rides on STDIN, never as an argument (Windows' 32 K command-line cap; NUL bytes)
  expect(fake.lastStdin).toBe('USR');
  expect(cmd).not.toContain('USR');
});

test('claude-code transport — the account-default sentinel passes NO --model', async () => {
  const fake = fakeSpawn(JSON.stringify({ is_error: false, result: 'ok' }));
  const t = createClaudeCodeTransport({ spawn: fake.spawn });
  await t({ model: CLAUDE_CODE_ACCOUNT_DEFAULT, system: 's', user: 'u', max_tokens: 200 });
  expect(fake.lastCmd!).not.toContain('--model');
  expect(fake.lastCmd!).not.toContain(CLAUDE_CODE_ACCOUNT_DEFAULT);
});

test('claude-code transport — is_error throws with descriptive message', async () => {
  const fake = fakeSpawn(JSON.stringify({
    is_error: true,
    result: 'something went wrong',
  }));
  const t = createClaudeCodeTransport({ spawn: fake.spawn });
  await expect(t({
    model: 'claude-haiku-4-6', system: '', user: '', max_tokens: 200,
  })).rejects.toThrow(/something went wrong/);
});

test('claude-code transport — model_not_found error maps to status=404', async () => {
  const fake = fakeSpawn(JSON.stringify({
    is_error: true,
    result: 'Error: model_not_found — claude-haiku-9-9 is not a valid model',
  }));
  const t = createClaudeCodeTransport({ spawn: fake.spawn });
  try {
    await t({ model: 'claude-haiku-9-9', system: '', user: '', max_tokens: 200 });
    throw new Error('should have thrown');
  } catch (err) {
    const e = err as Error & { status?: number };
    expect(e.status).toBe(404);
  }
});

test('claude-code transport — empty stdout throws cleanly', async () => {
  const fake = fakeSpawn('', 1);
  const t = createClaudeCodeTransport({ spawn: fake.spawn });
  await expect(t({
    model: 'claude-haiku-4-6', system: '', user: '', max_tokens: 200,
  })).rejects.toThrow(/empty stdout/);
});

test('claude-code transport — invalid JSON throws cleanly', async () => {
  const fake = fakeSpawn('not json at all');
  const t = createClaudeCodeTransport({ spawn: fake.spawn });
  await expect(t({
    model: 'claude-haiku-4-6', system: '', user: '', max_tokens: 200,
  })).rejects.toThrow(/parse JSON/);
});

/** A `claude` that answers per call from `reply(cmd)`; records every command line. */
function scriptedSpawn(reply: (cmd: string[]) => { out?: string; err?: string; exit?: number }) {
  const cmds: string[][] = [];
  const spawn: SpawnFn = ({ cmd }) => {
    cmds.push(cmd);
    const r = reply(cmd);
    return { stdout: new Response(r.out ?? '').body!, stderr: new Response(r.err ?? '').body!, exited: Promise.resolve(r.exit ?? 0) };
  };
  return { spawn, cmds };
}
const CALL = { model: 'haiku', system: 's', user: 'u', max_tokens: 10 };
const OK = { out: JSON.stringify({ is_error: false, result: 'ok' }) };

test('an older `claude` that refuses a flag is called without that flag only, and that is remembered', async () => {
  const s = scriptedSpawn((cmd) => (cmd.includes('--no-session-persistence') ? { err: "error: unknown option '--no-session-persistence'", exit: 1 } : OK));
  const t = createClaudeCodeTransport({ spawn: s.spawn });
  await t(CALL); await t(CALL);
  expect(s.cmds.map((c) => c.includes('--no-session-persistence'))).toEqual([true, false, false]);
  expect(s.cmds.every((c) => c.includes('--tools') && c.includes('--setting-sources'))).toBe(true);
});

test('a `claude` too old to run without tools is not given them: the call fails', async () => {
  const s = scriptedSpawn((cmd) => (cmd.includes('--tools') ? { err: "error: unknown option '--tools'", exit: 1 } : OK));
  await expect(createClaudeCodeTransport({ spawn: s.spawn })(CALL)).rejects.toThrow("unknown option '--tools'");
  expect(s.cmds.length).toBe(1);
});

test('a login that lives in the settings file still works: one retry that reads settings, still without tools', async () => {
  const s = scriptedSpawn((cmd) => (cmd.includes('--setting-sources') ? { out: JSON.stringify({ is_error: true, result: 'Not logged in · Please run /login' }), exit: 1 } : OK));
  const t = createClaudeCodeTransport({ spawn: s.spawn });
  await t(CALL); await t(CALL);
  expect(s.cmds.map((c) => c.includes('--setting-sources'))).toEqual([true, false, false]);
  expect(s.cmds.every((c) => c[c.indexOf('--tools') + 1] === '' && c.includes('--strict-mcp-config'))).toBe(true);
});

test('a child that keeps stderr open does not hold up the error', async () => {
  const spawn: SpawnFn = () => ({ stdout: new Response('').body!, stderr: new ReadableStream({ start() {} }), exited: Promise.resolve(1) });
  await expect(createClaudeCodeTransport({ spawn })(CALL)).rejects.toThrow('empty stdout (exit 1)');
});

test('a login that is really gone fails after the one retry, with its own message', async () => {
  const s = scriptedSpawn(() => ({ out: JSON.stringify({ is_error: true, result: 'Not logged in · Please run /login' }), exit: 1 }));
  await expect(createClaudeCodeTransport({ spawn: s.spawn })(CALL)).rejects.toThrow('Not logged in');
  expect(s.cmds.length).toBe(2);
});

test('any other failure is not retried here', async () => {
  const s = scriptedSpawn(() => ({ err: 'segfault', exit: 139 }));
  await expect(createClaudeCodeTransport({ spawn: s.spawn })(CALL)).rejects.toThrow('empty stdout (exit 139): segfault');
  expect(s.cmds.length).toBe(1);
});
