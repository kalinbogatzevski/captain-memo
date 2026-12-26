#!/usr/bin/env bun
// Which tests can depend on the changed files (Kalin, 12 Dec 2026: run only the tests a change can reach, not the whole suite).
//
//   bun scripts/related-tests.ts [--base <ref>] [--release] [--run] [--why] [file …]
//
// Changed files: the arguments, else everything that differs from the merge base with --base (default: the first of
// origin/master, master that exists), committed, staged, unstaged and untracked.
// A test is related when (1) its import chain reaches a changed file (static `from '…'`, `import('…')`, `require('…')`, relative
// specifiers, walked backwards through src/, tests/, scripts/ and plugin/ sources), or (2) it, or a file it imports, names a
// changed file as text (tests/ only): the file's path ending 'parent/name', or for a changed non-code file also its name and
// parent as separate strings, or a folder of it two levels deep or more ('plugin/skills'). (2) catches tests that read a file instead of importing it (skill text, docs, spawned scripts).
// src/worker/index.ts imports nearly every worker module and most integration tests start it, so a chain stops there and the few
// WORKER_SMOKE tests stand for it: they start a real worker. CI runs the whole suite after every push. The chain is followed
// through it when that file itself changed, and with --release.
// Prints ALL instead of a list when the change needs the whole suite: a build or test-setup file changed (package.json
// only when more than its "version" line changed, so a release bump alone does not); with --release, also a
// shared core file (src/shared/**, threaded-main.ts), where hand-picking missed the most. --run runs them;
// --why prints, on stderr, the chain that reached each test.
// ponytail: text scan over-selects (a test that merely mentions a path); under-selecting is the failure that matters.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, posix, relative, resolve, sep } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const SCAN = ['src', 'tests', 'scripts', 'plugin/hooks', 'plugin/scripts'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'fixtures', '.git']);
const SRC_EXT = /\.(ts|tsx|js|mjs|cjs)$/;
const ALWAYS_ALL = [/^package\.json$/, /^bun\.lock$/, /^tsconfig[^/]*\.json$/, /^bunfig\.toml$/, /^tests\/preload\.ts$/];
const RELEASE_ALL = [/^src\/shared\//, /^src\/worker\/threaded-main\.ts$/];
const WORKER_ENTRY = 'src/worker/index.ts';
export const WORKER_SMOKE = ['e2e', 'worker-ingest', 'worker-inject-context'].map((n) => `tests/integration/${n}.test.ts`);
const isTest = (f: string): boolean => /\.test\.(ts|tsx|js)$/.test(f);

function walk(dir: string, out: string[]): string[] {
  if (!existsSync(join(ROOT, dir))) return out;
  for (const name of readdirSync(join(ROOT, dir))) {
    const rel = posix.join(dir, name); // repo paths use '/' as git prints them, Windows too
    if (SKIP_DIRS.has(name)) continue;
    if (statSync(join(ROOT, rel)).isDirectory()) walk(rel, out);
    else if (SRC_EXT.test(name)) out.push(rel);
  }
  return out;
}

/** Repo-relative path a relative specifier points at, or null (a package, a builtin, or nothing there). */
function resolveSpec(from: string, spec: string, known: Set<string>): string | null {
  if (!spec.startsWith('.')) return null;
  const base = posix.join(posix.dirname(from), spec);
  for (const c of [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}/index.ts`, `${base}/index.js`]) if (known.has(c)) return c;
  return known.has(base) ? base : null;
}

/** Path-like tokens of a text, each also by every suffix after a '/' ('../../plugin/skills/x/SKILL.md' -> 'skills/x/SKILL.md', …). */
function tokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/[A-Za-z0-9_.\-/]+/g)) {
    const t = m[0]!.replace(/^\.?\/+|\/+$/g, '');
    let i = -1;
    do { out.add(t.slice(i + 1)); i = t.indexOf('/', i + 1); } while (i >= 0);
  }
  return out;
}
export function relatedTests(changed: string[], opts: { release?: boolean; why?: boolean } = {}): string[] | 'ALL' {
  if (changed.some((f) => ALWAYS_ALL.some((r) => r.test(f)) || (opts.release && RELEASE_ALL.some((r) => r.test(f))))) return 'ALL';
  const files = SCAN.flatMap((d) => walk(d, []));
  const known = new Set([...files, ...changed]);
  const text = new Map(files.map((f) => [f, readFileSync(join(ROOT, f), 'utf-8')]));
  const importers = new Map<string, Set<string>>();
  const SPEC = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g;
  // A type-only import is gone at run time; the typecheck covers it.
  const TYPE_ONLY = /^\s*(?:import|export)\s+type\s+[^'"]*?from\s+['"][^'"]+['"]/gm;
  for (const [f, t] of text) {
    for (const m of t.replace(TYPE_ONLY, '').matchAll(SPEC)) {
      const to = resolveSpec(f, m[1]!, known);
      if (to) (importers.get(to) ?? importers.set(to, new Set()).get(to)!).add(f);
    }
  }
  // Rule 2 as an index: token -> files whose text holds it. A file is named by its path suffix 'parent/name' (code run by path,
  // a test reading a file); a changed non-code file also by its name and parent as separate strings (join('…', 'SKILL.md')) and
  // by each folder of it two levels deep or more (a test reading every file under 'plugin/skills').
  const index = new Map<string, string[]>();
  // Only tests and their helpers count as readers: a source file naming another one is almost always a comment, and following
  // those links reached the whole suite from any file.
  for (const [f, t] of text) if (f.startsWith('tests/')) for (const k of tokens(t)) (index.get(k) ?? index.set(k, []).get(k)!).push(f);
  const has = (k: string): string[] => index.get(k) ?? [];
  const readers = (f: string, isChanged: boolean): string[] => {
    const parts = f.split('/'), name = parts.at(-1)!, parent = parts.at(-2);
    const out = [...has(f), ...(parent ? has(`${parent}/${name}`) : [])];
    if (isChanged && !SRC_EXT.test(f)) {
      if (parent) { const p = new Set(has(parent)); out.push(...has(name).filter((g) => p.has(g))); }
      for (let i = 2; i < parts.length; i++) out.push(...has(parts.slice(0, i).join('/')));
    }
    return out;
  };
  // A changed test counts too. via = which file reached each one, for --why.
  const reached = new Set<string>(changed), queue = [...changed], via = new Map<string, string>(), changedSet = new Set(changed);
  while (queue.length) {
    const f = queue.pop()!;
    const visit = (g: string): void => { if (g !== f && !reached.has(g)) { reached.add(g); queue.push(g); via.set(g, f); } };
    if (f === WORKER_ENTRY && !opts.release && !changedSet.has(f)) { WORKER_SMOKE.forEach(visit); continue; }
    for (const i of importers.get(f) ?? []) visit(i);
    for (const g of readers(f, changedSet.has(f))) visit(g);
  }
  if (opts.why) for (const t of [...reached].filter(isTest).sort()) {
    const chain = [t];
    for (let x = t; via.has(x); ) chain.push((x = via.get(x)!));
    console.error(chain.join(' <- '));
  }
  return [...reached].filter((f) => isTest(f) && text.has(f)).sort();
}

/** True when a `git diff` of package.json changes only its "version" line: a release bump, which reaches no test that
 *  the rest of the change does not (Kalin, 14 Dec 2026: every release ran the whole suite because of it). */
export function versionOnlyDiff(diff: string): boolean {
  const lines = diff.split('\n').filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---) /.test(l));
  return lines.length > 0 && lines.every((l) => /^[+-]\s*"version":\s*"[^"]*",?\s*$/.test(l));
}

function changedFiles(base: string | undefined): string[] {
  const git = (...a: string[]): string[] => {
    const r = Bun.spawnSync(['git', ...a], { cwd: ROOT });
    return r.exitCode === 0 ? r.stdout.toString().split('\n').filter(Boolean) : [];
  };
  const ref = base ?? ['origin/master', 'master'].find((b) => git('rev-parse', '--verify', '-q', b).length);
  const mb = ref ? git('merge-base', 'HEAD', ref)[0] : undefined;
  const all = [...new Set([...(mb ? git('diff', '--name-only', mb) : []), ...git('diff', '--name-only', 'HEAD'), ...git('ls-files', '--others', '--exclude-standard')])];
  // A version-only bump of package.json is not a build change; anything else in it (deps, scripts) still means ALL.
  return all.filter((f) => f !== 'package.json' || !versionOnlyDiff(git('diff', mb ?? 'HEAD', '--', 'package.json').join('\n')));
}

if (import.meta.main) {
  const argv = process.argv.slice(2), flag = (f: string): boolean => argv.includes(f);
  const bi = argv.indexOf('--base'), base = bi >= 0 ? argv[bi + 1] : undefined;
  const args = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--base').map((a) => relative(ROOT, resolve(a)).split(sep).join('/'));
  const changed = args.length ? args : changedFiles(base);
  if (!changed.length) { console.error('no changed files'); process.exit(0); }
  const tests = relatedTests(changed, { release: flag('--release'), why: flag('--why') });
  console.error(`${changed.length} changed file(s) -> ${tests === 'ALL' ? 'the whole suite' : `${tests.length} test file(s)`}`);
  if (!flag('--run')) { console.log(tests === 'ALL' ? 'ALL' : tests.join('\n')); process.exit(0); }
  if (tests !== 'ALL' && !tests.length) { console.error('no test reaches these files'); process.exit(0); }
  const r = Bun.spawnSync(['bun', 'test', '--timeout', '15000', ...(tests === 'ALL' ? [] : tests.map((t) => `./${t}`))], { cwd: ROOT, stdout: 'inherit', stderr: 'inherit' });
  process.exit(r.exitCode ?? 1);
}
