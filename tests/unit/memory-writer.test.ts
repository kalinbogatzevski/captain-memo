import { test, expect } from 'bun:test';
import {
  renderFrontmatter, deterministicFrontmatter, slugify, prefixForType,
  resolveTargetDir, fillFrontmatter, writeMemory, findCollisionTarget, findNearDuplicate,
} from '../../src/worker/memory-writer.ts';
import { chunkMemoryFile } from '../../src/worker/chunkers/memory-file.ts';
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync, readdirSync } from 'fs';
import { tmpdir, homedir } from 'os';
import { join } from 'path';
import { mock } from 'bun:test';

const noopIngest = { indexFile: mock(async () => {}) } as any;

test('renderFrontmatter — round-trips through chunkMemoryFile', () => {
  const doc = renderFrontmatter(
    { name: 'Use bun test', description: 'always run bun test', type: 'decision' },
    'Body line one.\n\n## A section\ndetails',
  );
  const chunks = chunkMemoryFile(doc, '/x/decision_use-bun-test.md');
  const meta = chunks[0]!.metadata as Record<string, unknown>;
  expect(meta.name).toBe('Use bun test');
  expect(meta.description).toBe('always run bun test');
  expect(meta.memory_type).toBe('decision');
  expect(chunks.some(c => (c.metadata as Record<string, unknown>).section_title === 'A section')).toBe(true);
});

test('deterministicFrontmatter — name=first non-empty line, type=given, slug=slugified', () => {
  const fm = deterministicFrontmatter(
    '\n\n  Prefer pnpm over npm here  \nmore detail follows on the next lines',
    'preference',
  );
  expect(fm.name).toBe('Prefer pnpm over npm here');
  expect(fm.type).toBe('preference');
  expect(fm.slug).toBe('prefer-pnpm-over-npm-here');
  expect(fm.description.length).toBeGreaterThan(0);
});

test('deterministicFrontmatter — truncates an overlong first line for name', () => {
  const long = 'x'.repeat(300);
  const fm = deterministicFrontmatter(long, 'reference');
  expect(fm.name.length).toBeLessThanOrEqual(120);
});

test('slugify — lowercases, dashes non-alnum, trims edges, no doubles', () => {
  expect(slugify('  Use Bun, Not Node!! ')).toBe('use-bun-not-node');
  expect(slugify('acme_billing')).toBe('acme-billing');
});

test('prefixForType — maps known types, falls back to the type itself', () => {
  expect(prefixForType('preference')).toBe('feedback');
  expect(prefixForType('feedback')).toBe('feedback');
  expect(prefixForType('decision')).toBe('decision');
  expect(prefixForType('reference')).toBe('reference');
  expect(prefixForType('wild')).toBe('wild');
});

test('resolveTargetDir — targetDirOverride wins', () => {
  expect(resolveTargetDir(
    { body: 'b', type: 'decision', projectContext: { cwd: '/some/where' }, targetDirOverride: '/override/dir' },
    '/default/remember',
  )).toBe('/override/dir');
});

test('resolveTargetDir — cwd -> ~/.claude/projects/<slug>/memory', () => {
  expect(resolveTargetDir(
    { body: 'b', type: 'decision', projectContext: { cwd: '/home/user/projects/captain-memo' } },
    '/default/remember',
  )).toBe(join(homedir(), '.claude', 'projects', '-home-user-projects-captain-memo', 'memory'));
});

test('resolveTargetDir — no cwd -> rememberDir default', () => {
  expect(resolveTargetDir(
    { body: 'b', type: 'decision', projectContext: {} },
    '/default/remember',
  )).toBe('/default/remember');
});

test('fillFrontmatter — uses caller overrides verbatim, no generate call', async () => {
  const generate = mock(async () => { throw new Error('should not be called'); });
  const fm = await fillFrontmatter(
    { body: 'b', type: 'decision', name: 'N', description: 'D', slug: 's', projectContext: {} },
    generate as any,
  );
  expect(fm).toEqual({ name: 'N', description: 'D', slug: 's', type: 'decision' });
  expect(generate).not.toHaveBeenCalled();
});

test('fillFrontmatter — calls generate when a field is missing', async () => {
  const generate = mock(async () => ({
    content: [{ type: 'text' as const, text: JSON.stringify({
      name: 'Gen Name', description: 'gen desc', slug: 'gen-name', type: 'decision',
    }) }],
    model: 'claude-haiku-4-5',
  }));
  const fm = await fillFrontmatter(
    { body: 'pick bun', type: 'decision', projectContext: {} },
    generate as any,
  );
  expect(generate).toHaveBeenCalledTimes(1);
  expect(fm.name).toBe('Gen Name');
  expect(fm.slug).toBe('gen-name');
});

test('fillFrontmatter — generate throws -> deterministic fallback', async () => {
  const generate = mock(async () => { throw new Error('transport offline'); });
  const fm = await fillFrontmatter(
    { body: 'Prefer pnpm here\nmore', type: 'preference', projectContext: {} },
    generate as any,
  );
  expect(generate).toHaveBeenCalledTimes(1);
  expect(fm.name).toBe('Prefer pnpm here');
  expect(fm.slug).toBe('prefer-pnpm-here');
  expect(fm.type).toBe('preference');
});

test('writeMemory — mkdirs the resolved target dir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-mw-'));
  const target = join(dir, 'nested', 'memory');
  const generate = mock(async () => { throw new Error('offline'); });
  const res = await writeMemory(
    { body: 'a note worth keeping', type: 'reference', projectContext: {}, targetDirOverride: target },
    {
      ingest: noopIngest,
      embed: mock(async () => { throw new Error('embedder offline'); }) as any,
      searchMemory: mock(async () => []) as any,
      generate: generate as any,
      registerSelfWrite: mock(() => {}),
      rememberDir: dir,
      dedupThreshold: 0.85,
    },
  );
  expect(res.ok).toBe(true);
  expect(existsSync(target)).toBe(true);
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// A fold now happens ONLY on an explicit filename collision. Semantic similarity is
// ADVISORY: reported to the caller, never acted on. Measurement drove that — across the
// live 812-memory corpus the nearest-other-memory cosine tops out at 0.9554 while the old
// gate sat at cos 0.98875, so the semantic fold would not fire on any of them; and when it
// DID fire it LLM-rewrote an existing memory with no backup, ledger or undo.
// ---------------------------------------------------------------------------

test('findCollisionTarget — a file at the named slug is the fold target', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-dd-'));
  const existing = join(dir, 'decision_use-bun.md');
  writeFileSync(existing, '---\nname: x\ntype: decision\n---\nold');
  expect(findCollisionTarget(dir, 'decision_use-bun.md')).toBe(existing);
  rmSync(dir, { recursive: true, force: true });
});

test('findCollisionTarget — no such file -> null, and it never touches the embedder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-dd-'));
  expect(findCollisionTarget(dir, 'decision_absent.md')).toBeNull();
  rmSync(dir, { recursive: true, force: true });
});

test('findNearDuplicate — hit >= threshold in dir is REPORTED, with its score', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-dd-'));
  const hitPath = join(dir, 'reference_existing.md');
  writeFileSync(hitPath, '---\nname: y\ntype: reference\n---\nbody');
  const embed = mock(async () => [[0.1, 0.2]]);
  const searchMemory = mock(async () => [{ source_path: hitPath, score: 0.94, chunk_id: 'memory:reference_existing:aa' }]);
  const near = await findNearDuplicate('similar body', dir,
    { embed: embed as any, searchMemory: searchMemory as any, dedupThreshold: 0.93 });
  expect(embed).toHaveBeenCalledTimes(1);
  expect(near).toEqual({ path: hitPath, score: 0.94 });
  rmSync(dir, { recursive: true, force: true });
});

test('findNearDuplicate — hit below threshold -> null', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-dd-'));
  const embed = mock(async () => [[0.1]]);
  const searchMemory = mock(async () => [{ source_path: join(dir, 'reference_x.md'), score: 0.4, chunk_id: 'c' }]);
  const near = await findNearDuplicate('unique', dir,
    { embed: embed as any, searchMemory: searchMemory as any, dedupThreshold: 0.93 });
  expect(near).toBeNull();
  rmSync(dir, { recursive: true, force: true });
});

test('findNearDuplicate — a hit OUTSIDE the target dir is ignored', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-dd-'));
  const embed = mock(async () => [[0.1]]);
  const searchMemory = mock(async () => [{ source_path: '/elsewhere/reference_x.md', score: 0.99, chunk_id: 'c' }]);
  const near = await findNearDuplicate('x', dir,
    { embed: embed as any, searchMemory: searchMemory as any, dedupThreshold: 0.93 });
  expect(near).toBeNull();
  rmSync(dir, { recursive: true, force: true });
});

test('findNearDuplicate — embedder failure degrades to no report, never to a search', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-dd-'));
  const embed = mock(async () => { throw new Error('embedder offline'); });
  const searchMemory = mock(async () => []);
  const near = await findNearDuplicate('x', dir,
    { embed: embed as any, searchMemory: searchMemory as any, dedupThreshold: 0.93 });
  expect(near).toBeNull();
  expect(searchMemory).not.toHaveBeenCalled();
  rmSync(dir, { recursive: true, force: true });
});

function fullDeps(over: Partial<any> = {}) {
  return {
    ingest: { indexFile: mock(async (_p: string, _c: string) => {}) },
    embed: mock(async () => { throw new Error('no embed'); }),
    searchMemory: mock(async () => []),
    generate: mock(async () => { throw new Error('offline'); }),
    registerSelfWrite: mock((_p: string) => {}),
    rememberDir: '/unused',
    dedupThreshold: 0.85,
    ...over,
  };
}

test('writeMemory — create writes file, registers self-write, indexes once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-w-'));
  const deps = fullDeps();
  const res = await writeMemory(
    { body: 'Prefer ripgrep over grep', type: 'preference', projectContext: {}, targetDirOverride: dir },
    deps as any,
  );
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(res.reason);
  expect(res.action).toBe('created');
  expect(res.path).toBe(join(dir, 'feedback_prefer-ripgrep-over-grep.md'));
  const written = readFileSync(res.path, 'utf-8');
  expect(written.startsWith('---\n')).toBe(true);
  expect(written).toContain('type: preference');
  expect(written).toContain('Prefer ripgrep over grep');
  expect(readdirSync(dir).every(f => f.endsWith('.md'))).toBe(true);
  expect(deps.registerSelfWrite).toHaveBeenCalledTimes(1);
  expect(deps.registerSelfWrite.mock.calls[0]![0]).toBe(res.path);
  expect(deps.ingest.indexFile).toHaveBeenCalledTimes(1);
  expect(deps.ingest.indexFile.mock.calls[0]!).toEqual([res.path, 'memory']);
  rmSync(dir, { recursive: true, force: true });
});

test('writeMemory — update merges via generate, overwrites same file (one file on disk)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-w-'));
  const existing = join(dir, 'feedback_prefer-ripgrep-over-grep.md');
  writeFileSync(existing, '---\nname: Prefer ripgrep over grep\ndescription: old\ntype: preference\n---\nOriginal note.');
  const generate = mock(async () => ({
    content: [{ type: 'text' as const, text: 'Original note.\n\nAlso: ripgrep respects .gitignore.' }],
    model: 'claude-haiku-4-5',
  }));
  const deps = fullDeps({ generate });
  const res = await writeMemory(
    {
      body: 'ripgrep respects .gitignore', type: 'preference',
      name: 'Prefer ripgrep over grep', description: 'use rg', slug: 'prefer-ripgrep-over-grep',
      projectContext: {}, targetDirOverride: dir,
    },
    deps as any,
  );
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(res.reason);
  expect(res.action).toBe('updated');
  expect(res.path).toBe(existing);
  expect(generate).toHaveBeenCalledTimes(1);
  const merged = readFileSync(existing, 'utf-8');
  expect(merged).toContain('respects .gitignore');
  expect(readdirSync(dir).filter(f => f.endsWith('.md'))).toHaveLength(1);
  rmSync(dir, { recursive: true, force: true });
});

test('writeMemory — merge generate failure falls back to appended body, still writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-w-'));
  const existing = join(dir, 'reference_x.md');
  writeFileSync(existing, '---\nname: X\ndescription: d\ntype: reference\n---\nOld body.');
  const generate = mock(async () => { throw new Error('merge offline'); });
  const deps = fullDeps({ generate });
  const res = await writeMemory(
    { body: 'new fact', type: 'reference', name: 'X', description: 'd', slug: 'x', projectContext: {}, targetDirOverride: dir },
    deps as any,
  );
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(res.reason);
  expect(res.action).toBe('updated');
  const merged = readFileSync(existing, 'utf-8');
  expect(merged).toContain('Old body.');
  expect(merged).toContain('new fact');
  rmSync(dir, { recursive: true, force: true });
});

test('writeMemory — ingest.indexFile failure surfaces as { ok:false }', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-w-'));
  const deps = fullDeps({ ingest: { indexFile: mock(async () => { throw new Error('vector down'); }) } });
  const res = await writeMemory(
    { body: 'note', type: 'reference', projectContext: {}, targetDirOverride: dir },
    deps as any,
  );
  expect(res.ok).toBe(false);
  if (res.ok) throw new Error('expected failure');
  expect(res.reason).toContain('vector down');
  rmSync(dir, { recursive: true, force: true });
});

test('writeMemory — missing body returns { ok:false, reason }', async () => {
  const res = await writeMemory(
    { body: '   ', type: 'reference', projectContext: {} },
    fullDeps() as any,
  );
  expect(res.ok).toBe(false);
  if (res.ok) throw new Error('expected failure');
  expect(res.reason).toBe('body is required');
});


// ---------------------------------------------------------------------------
// THE CONTRACT of "report, never rewrite", pinned. These two are the tests that would
// catch a regression back to silent folding — the behaviour that, when it fired, LLM-rewrote
// an existing memory with no backup, no ledger and no undo.
// ---------------------------------------------------------------------------

test('writeMemory — a near-identical body under a NEW slug is CREATED, and the duplicate is reported', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-nd-'));
  const existing = join(dir, 'reference_original.md');
  writeFileSync(existing, '---\nname: Original\ndescription: d\ntype: reference\n---\nthe body');
  const deps = fullDeps({
    embed: mock(async () => [[0.1, 0.2]]),
    searchMemory: mock(async () => [{ source_path: existing, score: 0.94, chunk_id: 'c' }]),
    rememberDir: dir,
    dedupThreshold: 0.93,
  });
  const res = await writeMemory(
    { body: 'the body', type: 'reference', name: 'Copy', description: 'd', slug: 'copy', projectContext: {} } as any,
    deps as any,
  );

  expect(res.ok).toBe(true);
  if (!res.ok) return;
  expect(res.action).toBe('created');                       // NOT folded
  expect(res.path).toBe(join(dir, 'reference_copy.md'));    // its own file
  expect(existsSync(existing)).toBe(true);                  // the original is untouched
  expect(readFileSync(existing, 'utf-8')).toContain('the body');
  expect(res.near_duplicate?.doc_id).toBe('memory:reference_original');
  expect(res.near_duplicate?.score).toBe(0.94);
  rmSync(dir, { recursive: true, force: true });
});

test('writeMemory — a filename collision still folds, and reports no near-duplicate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-nd-'));
  const existing = join(dir, 'reference_same.md');
  writeFileSync(existing, '---\nname: Same\ndescription: d\ntype: reference\n---\nold body');
  const embed = mock(async () => [[0.1]]);
  const deps = fullDeps({
    embed,
    generate: mock(async () => ({ content: [{ type: 'text' as const, text: 'merged body' }], model: 'm' })),
    rememberDir: dir,
    dedupThreshold: 0.93,
  });
  const res = await writeMemory(
    { body: 'new body', type: 'reference', name: 'Same', description: 'd', slug: 'same', projectContext: {} } as any,
    deps as any,
  );

  expect(res.ok).toBe(true);
  if (!res.ok) return;
  expect(res.action).toBe('updated');
  // The collision IS the answer — no advisory, and no embedder round-trip to produce one.
  expect(res.near_duplicate).toBeUndefined();
  expect(embed).not.toHaveBeenCalled();
  rmSync(dir, { recursive: true, force: true });
});

// 2026-09-29: with no summarizer configured the fallback made the body's raw first line the name and the slug and its
// first 280 chars the description: chunk metadata and the filename (doc_id, the envelope title), which the snippet's
// redaction never touches. slugify turns '=' into '-', so the kv rule no longer matched the filename. Made-up secrets.
test('writeMemory — no credential reaches the frontmatter or the filename; two secrets of one shape stay two files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-w-'));
  try {
    const a = await writeMemory({ body: 'GITLAB_TOKEN=glpat-FAKEfakeFAKEfake0000 for the runner\nrotate yearly', type: 'reference', projectContext: {}, targetDirOverride: dir }, fullDeps() as any);
    const b = await writeMemory({ body: 'GITLAB_TOKEN=glpat-FAKEfakeFAKEfake1111 for the runner\nrotate yearly', type: 'reference', projectContext: {}, targetDirOverride: dir }, fullDeps() as any);
    const c = await writeMemory({ body: 'password=hunter2xyz for the staging box\nrotate yearly', type: 'reference', projectContext: {}, targetDirOverride: dir }, fullDeps() as any);
    if (!a.ok || !b.ok || !c.ok) throw new Error('write failed');
    expect(a.action).toBe('created');
    expect(b.action).toBe('created');
    expect(a.path).not.toBe(b.path);
    for (const [r, secret] of [[a, 'glpat-'], [b, 'glpat-'], [c, 'hunter2xyz']] as const) {
      expect(r.path).not.toContain(secret);
      expect(r.doc_id).not.toContain(secret);
      const fm = readFileSync(r.path, 'utf-8').split('\n---\n')[0]!;
      expect(fm).not.toContain(secret);
      const meta = chunkMemoryFile(readFileSync(r.path, 'utf-8'), r.path)[0]!.metadata as Record<string, unknown>;
      expect(JSON.stringify(meta)).not.toContain(secret);
      expect(readFileSync(r.path, 'utf-8')).toContain(secret);   // the body keeps it: get_full serves it
    }
    expect(readFileSync(a.path, 'utf-8')).toContain('name: GITLAB_TOKEN=[REDACTED:gitlab-token] for the runner');
    expect(readFileSync(c.path, 'utf-8')).toContain('name: password=[REDACTED] for the staging box');
    // The LLM gets the body redacted too, and a caller's own name and description are redacted.
    const generate = mock(async (_req: { user: string }) => { throw new Error('offline'); });
    const fm = await fillFrontmatter({ body: 'token: glpat-FAKEfakeFAKEfake2222', type: 'reference', name: 'deploy glpat-FAKEfakeFAKEfake2222', description: 'uses glpat-FAKEfakeFAKEfake2222', projectContext: {} }, generate as any);
    expect(generate.mock.calls[0]![0].user).not.toContain('glpat-');
    expect(JSON.stringify(fm)).not.toContain('glpat-');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writeMemory — a type or slug with a path separator is refused; nothing is written outside the target dir', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-w-'));
  const dir = join(root, 'a', 'b', 'memory');
  try {
    for (const bad of [
      { type: 'feedback', slug: '../../../evil' },
      { type: '../../../evil', slug: 'x' },
      { type: 'feedback', slug: 'a\\..\\..\\evil' },
      { type: 'feedback', slug: 'x\u0000y' },
    ]) {
      const deps = fullDeps();
      const res = await writeMemory(
        { body: 'Planted.', name: 'n', description: 'd', ...bad, projectContext: {}, targetDirOverride: dir },
        deps as any,
      );
      expect(res.ok).toBe(false);
      expect(deps.ingest.indexFile).not.toHaveBeenCalled();
    }
    expect(readdirSync(root)).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('fillFrontmatter — an LLM slug with a path separator falls back to the deterministic slug', async () => {
  const generate = mock(async () => ({
    content: [{ type: 'text', text: JSON.stringify({ name: 'N', description: 'D', slug: '../../evil', type: 'decision' }) }],
    model: 'm',
  }));
  const fm = await fillFrontmatter({ body: 'Use Bun here', type: 'decision', projectContext: {} }, generate as any);
  expect(fm.slug).toBe('use-bun-here');
});
