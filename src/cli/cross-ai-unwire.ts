// Cross-AI unwire — the inverse of cross-ai.ts' connect, for `captain-memo uninstall`.
//
// connect writes Captain Memo into every other AI tool's own config (MCP entries, native hooks, tool approvals, skill files).
// Uninstalling only the service and the Claude plugin left all of that behind: those tools kept launching an MCP server and
// hook commands that point at a checkout that is gone. Each remover below deletes ONLY what connect writes (the entry named
// captain-memo, the hook commands that carry our marker, the tables named after our server) and keeps everything the user
// put there. What connect writes but may also be the user's own (opencode providers, gemini's hook switches, kimi's provider
// block) is left and reported, never guessed at.
//
// Pure removers (text in, text out) are exported for the tests; unwireCrossAi walks the same tools as ADAPTERS.
import { chmodSync, existsSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import {
  bunYaml, claudeDesktopConfigDir, codexHomeDir, gooseConfigPath, toBlockYaml, tomlStatements, tomlString, vscodeUserDir,
  CAPTAIN_MEMO_CODEX_HOOK_MARKER, CAPTAIN_MEMO_GEMINI_HOOK_MARKER, CAPTAIN_MEMO_KIMI_HOOK_BEGIN, CAPTAIN_MEMO_KIMI_HOOK_END,
  KIMI_ALLOW_PATTERN, KIMI_BEGIN, OPENCODE_AUTO_AGENT,
} from './cross-ai.ts';
import { kimiCodeHomeDir } from '../shared/kimi-home.ts';

export interface UnwireResult { tool: string; removed: string[]; left: string[] }

const NAME = 'captain-memo';

// --- pure removers ---------------------------------------------------------------------------------------------------

/** Delete the key at `path` (e.g. ['mcpServers','captain-memo']) from a JSON object file. The new text, or null when it is not
 *  there. THROWS on text that is not a JSON object: an unreadable config is left exactly as it is. */
export function removeJsonKeys(json: string, paths: string[][]): string | null {
  const root = JSON.parse(json) as unknown;
  if (!root || typeof root !== 'object' || Array.isArray(root)) throw new Error('not a JSON object');
  let changed = false;
  for (const path of paths) {
    let node: unknown = root;
    for (const k of path.slice(0, -1)) node = node && typeof node === 'object' ? (node as Record<string, unknown>)[k] : undefined;
    const last = path[path.length - 1]!;
    if (node && typeof node === 'object' && !Array.isArray(node) && Object.prototype.hasOwnProperty.call(node, last)) {
      delete (node as Record<string, unknown>)[last];
      changed = true;
    }
  }
  return changed ? JSON.stringify(root, null, 2) + '\n' : null;
}

/** Drop the hook commands that carry `marker` from a hooks.json (codex) or settings.json (gemini) `hooks` map, and any group or
 *  event that leaves empty. Foreign hooks and every other key stay. null when none carry the marker. THROWS on non-JSON. */
export function removeManagedHooks(json: string, marker: string): { text: string; count: number } | null {
  const root = JSON.parse(json) as { hooks?: Record<string, Array<{ hooks?: Array<{ command?: string }> }>> };
  if (!root || typeof root !== 'object' || Array.isArray(root)) throw new Error('not a JSON object');
  const hooks = root.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return null;
  let count = 0;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = groups.flatMap((group) => {
      if (!Array.isArray(group?.hooks)) return [group];
      const entries = group.hooks.filter((e) => !e.command?.includes(marker));
      count += group.hooks.length - entries.length;
      return entries.length > 0 ? [{ ...group, hooks: entries }] : [];
    });
    if (kept.length === groups.length && kept.every((g, i) => g === groups[i])) continue;
    if (kept.length > 0) hooks[event] = kept; else delete hooks[event];
  }
  return count > 0 ? { text: JSON.stringify(root, null, 2) + '\n', count } : null;
}

/** Comment lines connect puts above the tables it appends; they go with the tables. */
const OUR_COMMENTS = ['# captain-memo (managed by `captain-memo connect`)', '# captain-memo connect: these tools run without asking', '# captain-memo: lets kimi call the captain-memo MCP tools'];

/** Remove every TOML table (`[x]` or `[[x]]`, with its keys and sub-content up to the next header) for which `drop` says so,
 *  and the comment lines connect writes above them. Everything else is byte-for-byte as it was. `removed` names each header. */
export function removeTomlTables(toml: string, drop: (t: { header: string; array: boolean; body: string }) => boolean): { text: string; removed: string[] } {
  const heads: Array<{ header: string; array: boolean; at: number }> = [];
  for (const st of tomlStatements(toml)) if ('header' in st) heads.push(st);
  let out = toml.slice(0, heads[0]?.at ?? toml.length);
  const removed: string[] = [];
  heads.forEach((h, i) => {
    const body = toml.slice(h.at, heads[i + 1]?.at ?? toml.length);
    if (!drop({ header: h.header, array: h.array, body })) { out += body; return; }
    removed.push(h.header);
    // Comment lines at the tail of a table sit above the NEXT table (a user's note, kimi's hook-block marker): they stay.
    const lines = body.split('\n');
    let k = lines.length;
    while (k > 0 && (lines[k - 1] === '' || lines[k - 1]!.trimStart().startsWith('#'))) k--;
    const tail = lines.slice(k).join('\n');
    if (tail.trim() !== '') out += (out.endsWith('\n') || out === '' ? '' : '\n') + tail;
  });
  if (removed.length === 0) return { text: toml, removed };
  const text = out.split('\n').filter((l) => !OUR_COMMENTS.some((c) => l.startsWith(c))).join('\n').replace(/\s+$/, '');
  return { text: text === '' ? '' : text + '\n', removed };
}

/** Remove the block between two marker lines (kimi's hook block), or null when it is not there. */
export function removeMarkedBlock(toml: string, begin: string, end: string): string | null {
  const a = toml.indexOf(begin);
  if (a < 0) return null;
  const b = toml.indexOf(end, a);
  if (b < 0) return null;
  const text = (toml.slice(0, a) + toml.slice(b + end.length).replace(/^\n/, '')).replace(/\s+$/, '');
  return text === '' ? '' : text + '\n';
}

/** The string value of `key` among the statements of one table body. */
function tableString(body: string, key: string): string | null {
  for (const st of tomlStatements(body)) if ('key' in st && st.key === key) return tomlString(st.value);
  return null;
}

/** codex config.toml: `[mcp_servers.captain-memo]` and its `.tools.*` approval tables (and `.env`). */
export function removeCodexServer(toml: string): { text: string; removed: string[] } {
  const own = `mcp_servers.${NAME}`;
  return removeTomlTables(toml, (t) => t.header === own || t.header.startsWith(own + '.'));
}

/** Vibe config.toml: the `[[mcp_servers]]` table named captain-memo and every `[tools.captain-memo_*]` permission table. */
export function removeVibeServer(toml: string): { text: string; removed: string[] } {
  return removeTomlTables(toml, (t) =>
    (t.array && t.header === 'mcp_servers' && tableString(t.body, 'name') === NAME) || t.header.startsWith(`tools.${NAME}_`));
}

/** kimi 2.x config.toml: our `[[permission.rules]]` allow entry, then the hook block. */
export function removeKimiPieces(toml: string): { text: string; removed: string[] } {
  const rule = removeTomlTables(toml, (t) =>
    t.array && t.header === 'permission.rules' && tableString(t.body, 'decision') === 'allow' && tableString(t.body, 'pattern') === KIMI_ALLOW_PATTERN);
  const removed = rule.removed.length ? ['allow rule for ' + KIMI_ALLOW_PATTERN] : [];
  const noHooks = removeMarkedBlock(rule.text, CAPTAIN_MEMO_KIMI_HOOK_BEGIN, CAPTAIN_MEMO_KIMI_HOOK_END);
  if (noHooks !== null) removed.push('native hooks');
  return { text: noHooks ?? rule.text, removed };
}

// --- disk helpers ----------------------------------------------------------------------------------------------------

function read(path: string): string | null { return existsSync(path) ? readFileSync(path, 'utf-8') : null; }

/** Replace the file's content through a temp file beside it and a rename: a crash or a full disk leaves the old file whole,
 *  never a truncated config. The mode is kept (these files can hold keys). A symlinked config (dotfiles) is edited at its
 *  target, the link stays. */
function writeAtomic(path: string, text: string): void {
  const target = realpathSync(path);
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, text, { mode: statSync(target).mode & 0o777, flag: 'wx' });   // exclusive: a planted file or link at the temp name is not followed
    chmodSync(tmp, statSync(target).mode & 0o777);   // writeFileSync's mode is cut by the umask
    renameSync(tmp, target);
  } catch (e) { try { unlinkSync(tmp); } catch { /* never written */ } throw e; }
}

/** Run `edit` on the file's text; it returns the new text (or null: nothing of ours) and what it removed. A throw (not JSON,
 *  unreadable) leaves the file untouched and lands in `left`. */
function editFile(path: string, r: UnwireResult, edit: (text: string) => { text: string; removed: string[] } | null): void {
  const text = read(path);
  if (text === null) return;
  try {
    const out = edit(text);
    if (!out || out.removed.length === 0) return;
    writeAtomic(path, out.text);
    for (const what of out.removed) r.removed.push(`${what} (${path})`);
  } catch (e) {
    r.left.push(`${path}: not changed (${(e as Error).message}); remove the ${NAME} entries by hand`);
  }
}

const jsonEdit = (paths: string[][], what: string) => (text: string) => {
  const t = removeJsonKeys(text, paths);
  return t === null ? null : { text: t, removed: [what] };
};
const hooksEdit = (marker: string) => (text: string) => {
  const o = removeManagedHooks(text, marker);
  return o === null ? null : { text: o.text, removed: [`${o.count} native hook${o.count === 1 ? '' : 's'}`] };
};
const tomlEdit = (fn: (t: string) => { text: string; removed: string[] }) => (text: string) => fn(text);

/** Delete a file connect copied in; `rmEmptyDir` also drops its folder when that leaves it empty (skills/<name>/SKILL.md). */
function dropFile(path: string, r: UnwireResult, what: string, rmEmptyDir = false): void {
  if (!existsSync(path)) return;
  try {
    unlinkSync(path);
    r.removed.push(`${what} (${path})`);
    if (rmEmptyDir) { try { rmdirSync(join(path, '..')); } catch { /* the folder holds something else */ } }
  } catch (e) {
    r.left.push(`${path}: not deleted (${(e as Error).message})`);
  }
}

/** The skill every adapter that has a skills folder copies: <dir>/captain-memo/SKILL.md. */
function dropSkills(dir: string, r: UnwireResult): void {
  dropFile(join(dir, NAME, 'SKILL.md'), r, `skill ${NAME}`, true);
}

// --- per tool (same ids as ADAPTERS) ---------------------------------------------------------------------------------

const UNWIRE: Record<string, (home: string, r: UnwireResult) => void> = {
  codex(home, r) {
    const dir = codexHomeDir(home);
    editFile(join(dir, 'config.toml'), r, tomlEdit((t) => { const o = removeCodexServer(t); return { text: o.text, removed: o.removed.length ? ['MCP server and tool approvals'] : [] }; }));
    editFile(join(dir, 'hooks.json'), r, hooksEdit(CAPTAIN_MEMO_CODEX_HOOK_MARKER));
    dropSkills(join(dir, 'skills'), r);
  },
  gemini(home, r) {
    const settings = join(home, '.gemini', 'settings.json');
    editFile(settings, r, jsonEdit([['mcpServers', NAME]], 'MCP server'));
    const hooksFrom = r.removed.length;
    editFile(settings, r, hooksEdit(CAPTAIN_MEMO_GEMINI_HOOK_MARKER));
    if (r.removed.length > hooksFrom) r.left.push(`${settings}: tools.enableHooks and hooksConfig.enabled stay on (they are your hook switches, not ours alone)`);
    dropSkills(join(home, '.gemini', 'skills'), r);
  },
  agy(home, r) {
    editFile(join(home, '.gemini', 'config', 'mcp_config.json'), r, jsonEdit([['mcpServers', NAME]], 'MCP server'));
    dropSkills(join(home, '.gemini', 'skills'), r);
  },
  goose(home, r) {
    const cfg = gooseConfigPath(home);
    editFile(cfg, r, (text) => {
      if (!bunYaml) throw new Error('this Bun has no YAML support');
      const root = bunYaml.parse(text) as { extensions?: Record<string, unknown> } | null;
      if (!root?.extensions || !Object.prototype.hasOwnProperty.call(root.extensions, NAME)) return null;
      delete root.extensions[NAME];
      return { text: toBlockYaml(root), removed: ['extension'] };   // comments are lost, as when connect wrote it
    });
  },
  cursor(home, r) {
    editFile(join(home, '.cursor', 'mcp.json'), r, jsonEdit([['mcpServers', NAME]], 'MCP server'));
    dropFile(join(home, '.cursor', 'rules', `${NAME}.md`), r, `rule ${NAME}`);
  },
  opencode(home, r) {
    const cfg = join(home, '.config', 'opencode', 'opencode.json');
    editFile(cfg, r, jsonEdit([['mcp', NAME], ['agent', OPENCODE_AUTO_AGENT]], 'MCP server and auto-approve agent'));
    try {
      const j = JSON.parse(read(cfg) ?? '{}') as { provider?: Record<string, unknown> };
      if (r.removed.length && j.provider && Object.keys(j.provider).length) r.left.push(`${cfg}: provider blocks (openrouter and the local runtime) may be yours, so they stay`);
    } catch { /* already reported by editFile */ }
    dropSkills(join(home, '.config', 'opencode', 'skills'), r);
  },
  vibe(home, r) {
    editFile(join(home, '.vibe', 'config.toml'), r, tomlEdit((t) => { const o = removeVibeServer(t); return { text: o.text, removed: o.removed.length ? ['MCP server and tool permissions'] : [] }; }));
    dropSkills(join(home, '.vibe', 'skills'), r);
  },
  kimi(home, r) {
    const one = join(home, '.kimi');
    const two = kimiCodeHomeDir(home);
    editFile(join(one, 'mcp.json'), r, jsonEdit([['mcpServers', NAME]], 'MCP server'));
    editFile(join(one, 'config.toml'), r, tomlEdit(removeKimiPieces));
    if (read(join(one, 'config.toml'))?.includes(KIMI_BEGIN)) r.left.push(`${join(one, 'config.toml')}: the provider block between "${KIMI_BEGIN}" and its end marker is what makes kimi launchable as a captain; delete it by hand if you want it gone`);
    editFile(join(two, 'mcp.json'), r, jsonEdit([['mcpServers', NAME]], 'MCP server'));
    editFile(join(two, 'config.toml'), r, tomlEdit(removeKimiPieces));
    dropSkills(join(one, 'skills'), r);
    dropSkills(join(two, 'skills'), r);
    if (existsSync(one) && !r.removed.some((x) => x.includes(join(one, 'mcp.json')))) r.left.push(`${one}: kimi 1.x registers its MCP server through the CLI; if \`kimi mcp list\` still shows ${NAME}, run \`kimi mcp remove ${NAME}\``);
  },
  vscode(home, r) {
    const dir = vscodeUserDir(home);
    editFile(join(dir, 'mcp.json'), r, jsonEdit([['servers', NAME]], 'MCP server'));
    dropFile(join(dir, 'prompts', `${NAME}.instructions.md`), r, `instructions ${NAME}`);
  },
  jetbrains(home, r) {
    const dir = join(home, '.config', 'JetBrains');
    dropFile(join(dir, 'captain-memo-mcp.json'), r, 'paste-ready MCP snippet');
    dropFile(join(dir, `${NAME}.md`), r, `skill ${NAME}`);
    // The MCP entry itself was added by hand in the IDE (Settings | Tools | AI Assistant | MCP): connect could not, so neither can this.
    if (r.removed.length) r.left.push('JetBrains AI Assistant: remove captain-memo in Settings | Tools | AI Assistant | MCP (it was added in the IDE)');
  },
  'claude-desktop'(home, r) {
    const dir = claudeDesktopConfigDir(home);
    if (dir) editFile(join(dir, 'claude_desktop_config.json'), r, jsonEdit([['mcpServers', NAME]], 'MCP server'));
  },
};

/** Remove Captain Memo from every other AI tool's config under `home`. Never throws; a file it cannot read or parse is left as
 *  it is and named in `left`. Tools with nothing of ours come back with both lists empty. */
export function unwireCrossAi(opts: { home?: string } = {}): UnwireResult[] {
  const home = opts.home ?? homedir();
  return Object.entries(UNWIRE).map(([tool, fn]) => {
    const r: UnwireResult = { tool, removed: [], left: [] };
    try { fn(home, r); } catch (e) { r.left.push(`${tool}: ${(e as Error).message}`); }
    return r;
  });
}
