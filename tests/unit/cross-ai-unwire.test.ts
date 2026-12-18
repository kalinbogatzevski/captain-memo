// `captain-memo uninstall` must take Captain Memo back out of every other AI tool's config (cross-ai.ts connect wrote it there),
// and nothing else: the user's own servers, hooks, providers and settings stay byte-for-byte meaningful.
import { test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { connectCrossAi, ADAPTERS, vscodeUserDir, type Runner } from '../../src/cli/cross-ai.ts';
import {
  unwireCrossAi, removeJsonKeys, removeManagedHooks, removeVibeServer, removeCodexServer, removeKimiPieces, removeMarkedBlock,
} from '../../src/cli/cross-ai-unwire.ts';

const MCP = '/repo/plugin/dist/mcp-server.js';
let home: string, srcDir: string, skillSource: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cm-unwire-home-'));
  srcDir = mkdtempSync(join(tmpdir(), 'cm-unwire-src-'));
  skillSource = join(srcDir, 'SKILL.md'); writeFileSync(skillSource, '# skill\n');
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); rmSync(srcDir, { recursive: true, force: true }); });

const run: Runner = (cmd, args) => {
  if (cmd === 'codex' && args[0] === 'features') return { status: 0, stdout: 'hooks stable true\n' };
  if (cmd === 'gemini' && args[0] === 'hooks') return { status: 0, stdout: 'Manage Gemini CLI hooks' };
  if (cmd === 'gemini' && args[0] === '--version') return { status: 0, stdout: '0.61.0' };
  if (cmd === 'kimi' && args[0] === '--version') return { status: 0, stdout: 'kimi-cli 1.48.0' };
  if (cmd === 'ollama') return { status: 0, stdout: 'NAME ID SIZE\nqwen3:8b abc 5GB\n' };
  return { status: 0, stdout: '', stderr: '' };
};
const put = (rel: string, text: string) => { const p = join(home, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); return p; };
const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? walk(p) : [p]; });

test('every adapter has an unwire, and unwire has no stranger', () => {
  const ids = ADAPTERS.map((a) => a.id).sort();
  const wired = unwireCrossAi({ home }).map((r) => r.tool).sort();
  expect(wired).toEqual(ids);
});

test('connect then unwire: our entries go, the user\'s servers, hooks, providers and settings stay', () => {
  // The user's own content, in every file connect writes into.
  put('.codex/config.toml', 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "node"\n\n[mcp_servers.captain-memo]\ncommand = "bun"\nargs = ["/old/mcp-server.js"]\n');
  put('.codex/hooks.json', JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'my-own-stop' }] }] } }));
  put('.gemini/settings.json', JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'x' }, 'captain-memo': { command: 'bun', args: ['/old'] } }, hooks: { AfterTool: [{ matcher: '*', hooks: [{ type: 'command', command: 'my-own-aftertool' }] }] } }));
  put('.gemini/config/mcp_config.json', JSON.stringify({ mcpServers: { other: { command: 'y' } } }));
  put('.cursor/mcp.json', JSON.stringify({ mcpServers: { other: { command: 'z' } } }));
  put('.config/opencode/opencode.json', JSON.stringify({ model: 'x/y', mcp: { other: { type: 'local', command: ['q'] } }, provider: { openrouter: { options: { apiKey: 'mine' } } } }));
  put('.vibe/config.toml', 'active_model = "devstral"\n\n[[mcp_servers]]\nname = "other"\ntransport = "stdio"\ncommand = "node"\nargs = ["/o.js"]\n\n[tools.other_thing]\npermission = "ask"\n');
  put('.kimi/config.toml', 'default_model = "mine"\n\n[models.mine]\nprovider = "p"\nmodel = "m"\nmax_context_size = 200000\n');
  put('.kimi-code/mcp.json', JSON.stringify({ mcpServers: { other: { command: 'k' } } }));
  put('.kimi-code/config.toml', 'theme = "dark"\n\n[[hooks]]\nevent = "Stop"\ncommand = "my-kimi-hook"\ntimeout = 5\n');
  put(join(vscodeUserDir(home).slice(home.length + 1), 'mcp.json'), JSON.stringify({ inputs: [], servers: { other: { command: 'v' } } }));
  put('.config/Claude/claude_desktop_config.json', JSON.stringify({ mcpServers: { other: { command: 'cd' } }, globalShortcut: 'x' }));
  put('.config/goose/config.yaml', 'GOOSE_PROVIDER: openai\nextensions:\n  other:\n    name: other\n    cmd: node\n    args:\n      - /g.js\n    enabled: true\n    envs: {}\n    type: stdio\n    timeout: 300\n');
  mkdirSync(join(home, '.config', 'JetBrains'), { recursive: true });

  const connected = connectCrossAi({ only: ADAPTERS.map((a) => a.id), mcpCommand: ['bun', MCP], skillSource, home, run });
  expect(connected.filter((c) => c.mcp === 'failed').map((c) => `${c.tool}: ${c.detail}`)).toEqual([]);
  const ours = (s: string) => /captain-memo/.test(s);
  expect(walk(home).filter((p) => ours(readFileSync(p, 'utf-8')) || ours(p)).length).toBeGreaterThan(10);   // connect really wrote them

  const results = unwireCrossAi({ home });

  // Nothing of ours is left in any file or path, except what unwire names as left.
  const leftovers = walk(home).filter((p) => ours(readFileSync(p, 'utf-8')) || ours(p));
  expect(leftovers.map((p) => p.slice(home.length + 1).replaceAll('\\', '/'))).toEqual(['.kimi/config.toml']);   // kimi's provider block: left on purpose, and reported
  expect(results.find((r) => r.tool === 'kimi')!.left.join(' ')).toContain('provider block');
  expect(results.find((r) => r.tool === 'opencode')!.left.join(' ')).toContain('provider blocks');
  expect(results.find((r) => r.tool === 'gemini')!.left.join(' ')).toContain('enableHooks');

  // The user's own content is intact.
  const rd = (rel: string) => readFileSync(join(home, rel), 'utf-8');
  expect(rd('.codex/config.toml')).toContain('model = "gpt-5"');
  expect(rd('.codex/config.toml')).toContain('[mcp_servers.other]\ncommand = "node"');
  expect(JSON.parse(rd('.codex/hooks.json')).hooks.Stop[0].hooks[0].command).toBe('my-own-stop');
  const gem = JSON.parse(rd('.gemini/settings.json'));
  expect(gem.theme).toBe('dark');
  expect(gem.mcpServers).toEqual({ other: { command: 'x' } });
  expect(gem.hooks.AfterTool[0].hooks[0].command).toBe('my-own-aftertool');
  expect(JSON.parse(rd('.gemini/config/mcp_config.json')).mcpServers).toEqual({ other: { command: 'y' } });
  expect(JSON.parse(rd('.cursor/mcp.json')).mcpServers).toEqual({ other: { command: 'z' } });
  const oc = JSON.parse(rd('.config/opencode/opencode.json'));
  expect(oc.mcp).toEqual({ other: { type: 'local', command: ['q'] } });
  expect(oc.provider.openrouter).toBeDefined();   // connect rewrote its options; the block may be the user's, so it stays
  expect(oc.agent ?? {}).toEqual({});
  expect(rd('.vibe/config.toml')).toContain('name = "other"');
  expect(rd('.vibe/config.toml')).toContain('[tools.other_thing]\npermission = "ask"');
  expect(rd('.kimi/config.toml')).toContain('[models.mine]');
  expect(rd('.kimi/config.toml')).toContain('max_context_size = 200000');
  expect(JSON.parse(rd('.kimi-code/mcp.json')).mcpServers).toEqual({ other: { command: 'k' } });
  expect(rd('.kimi-code/config.toml')).toContain('my-kimi-hook');
  expect(JSON.parse(rd(join(vscodeUserDir(home).slice(home.length + 1), 'mcp.json'))).servers).toEqual({ other: { command: 'v' } });
  const cd = JSON.parse(rd('.config/Claude/claude_desktop_config.json'));
  expect(cd.mcpServers).toEqual({ other: { command: 'cd' } });
  expect(cd.globalShortcut).toBe('x');
  expect(rd('.config/goose/config.yaml')).toContain('other:');
  expect(rd('.config/goose/config.yaml')).toContain('GOOSE_PROVIDER');

  // A second run finds nothing to do.
  expect(unwireCrossAi({ home }).flatMap((r) => r.removed)).toEqual([]);
});

test('a config that is not valid JSON is left exactly as it is and named', () => {
  const p = put('.cursor/mcp.json', '{ "mcpServers": { "captain-memo": ');
  const r = unwireCrossAi({ home }).find((x) => x.tool === 'cursor')!;
  expect(readFileSync(p, 'utf-8')).toBe('{ "mcpServers": { "captain-memo": ');
  expect(r.removed).toEqual([]);
  expect(r.left.join(' ')).toContain('not changed');
});

test('nothing installed: nothing removed, nothing created', () => {
  const results = unwireCrossAi({ home });
  expect(results.flatMap((r) => [...r.removed, ...r.left])).toEqual([]);
  expect(existsSync(join(home, '.codex'))).toBe(false);
});

test('removeJsonKeys / removeManagedHooks: absent means null, foreign keys survive', () => {
  expect(removeJsonKeys('{"mcpServers":{"a":1}}', [['mcpServers', 'captain-memo']])).toBeNull();
  expect(JSON.parse(removeJsonKeys('{"x":1,"mcpServers":{"a":1,"captain-memo":2}}', [['mcpServers', 'captain-memo']])!)).toEqual({ x: 1, mcpServers: { a: 1 } });
  expect(() => removeJsonKeys('[1]', [['a']])).toThrow();
  expect(removeManagedHooks('{"hooks":{"Stop":[{"hooks":[{"command":"mine"}]}]}}', 'M')).toBeNull();
  const o = removeManagedHooks('{"hooks":{"Stop":[{"hooks":[{"command":"a M"},{"command":"mine"}]},{"hooks":[{"command":"b M"}]}],"Start":[{"hooks":[{"command":"c M"}]}]}}', 'M')!;
  expect(o.count).toBe(3);
  expect(JSON.parse(o.text)).toEqual({ hooks: { Stop: [{ hooks: [{ command: 'mine' }] }] } });
});

test('TOML removers cut whole tables and only ours', () => {
  const codex = removeCodexServer('a = 1\n\n[mcp_servers.captain-memo]\ncommand = "bun"\n\n[mcp_servers.captain-memo.tools.stats]\napproval_mode = "approve"\n\n[mcp_servers.captain-memo-other]\ncommand = "keep"\n');
  expect(codex.text).toBe('a = 1\n\n[mcp_servers.captain-memo-other]\ncommand = "keep"\n');
  expect(codex.removed.length).toBe(2);
  const vibe = removeVibeServer('[[mcp_servers]]\nname = "captain-memo"\nargs = ["/x"]\n\n[[mcp_servers]]\nname = "mine"\n\n[tools.captain-memo_stats]\npermission = "always"\n');
  expect(vibe.text).toBe('[[mcp_servers]]\nname = "mine"\n');
  const kimi = removeKimiPieces('x = 1\n\n[[permission.rules]]\ndecision = "allow"\npattern = "mcp__captain-memo__*"\n\n[[permission.rules]]\ndecision = "deny"\npattern = "rm"\n');
  expect(kimi.text).toBe('x = 1\n\n[[permission.rules]]\ndecision = "deny"\npattern = "rm"\n');
  expect(removeMarkedBlock('a = 1\n', '# b', '# e')).toBeNull();
});

test('an edit goes through a temp file and a rename: no partial file, mode kept, no temp left, a symlinked config stays a symlink', () => {
  const real = put('dotfiles/mcp.json', JSON.stringify({ mcpServers: { 'captain-memo': { command: 'x' }, mine: { command: 'y' } } }));
  require('fs').chmodSync(real, 0o600);
  const mode = statSync(real).mode & 0o777;   // 0o600 on POSIX; Windows keeps only a read-only bit, so it reads 0o666 there
  mkdirSync(join(home, '.cursor'), { recursive: true });
  require('fs').symlinkSync(real, join(home, '.cursor', 'mcp.json'));
  const inode = statSync(real).ino;
  unwireCrossAi({ home });
  expect(JSON.parse(readFileSync(real, 'utf-8')).mcpServers).toEqual({ mine: { command: 'y' } });
  expect(require('fs').lstatSync(join(home, '.cursor', 'mcp.json')).isSymbolicLink()).toBe(true);
  expect(statSync(real).mode & 0o777).toBe(mode);
  expect(statSync(real).ino).not.toBe(inode);                       // renamed into place, not rewritten in place
  expect(walk(home).filter((p) => p.includes('.tmp'))).toEqual([]);
});
