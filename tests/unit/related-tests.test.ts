// scripts/related-tests.ts (Kalin, 12 Dec 2026): the tests a change can reach, instead of the whole suite. Run against this repo.
import { test, expect } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { relatedTests, versionOnlyDiff, WORKER_SMOKE } from '../../scripts/related-tests.ts';

// Each call scans the repo (~2 s; more while the worker re-indexes), so a test making several calls needs more than bun's 5 s
// default: a plain `bun test` of this file timed out at 6.1 s on 12 Dec 2026 (the package.json scripts pass --timeout 15000).
const SLOW = 30_000;
const pick = (...f: string[]): string[] => { const r = relatedTests(f); if (r === 'ALL') throw new Error('ALL'); return r; };

test('an import chain reaches the tests of a source file, and only some of the suite', () => {
  const r = pick('src/shared/claude-account-pick.ts');
  expect(r).toContain('tests/unit/claude-account-pick.test.ts');
  expect(r).not.toContain('tests/unit/whats-new.test.ts');
}, SLOW);

test('a test that reads a file as text is picked: a skill by its path, a plugin skill by its folder, the changelog by name', () => {
  expect(pick('skills/captain-memo/SKILL.md')).toContain('tests/unit/hook-bundle.test.ts');                 // join(ROOT, 'skills', 'captain-memo', 'SKILL.md')
  expect(pick('plugin/skills/doctor/SKILL.md')).toContain('tests/unit/cross-ai.test.ts');                   // a test names the folder or file
  expect(pick('CHANGELOG.md')).toContain('tests/unit/whats-new.test.ts');                                  // new URL('../../CHANGELOG.md')
}, SLOW);

test('a module only the worker entry imports picks its own tests and the worker smoke tests, not every test that starts a worker', () => {
  const narrow = pick('src/worker/watcher.ts');
  for (const t of [...WORKER_SMOKE, 'tests/integration/watcher.test.ts']) expect(narrow).toContain(t);
  expect(narrow.length).toBeLessThan(20);
  for (const t of WORKER_SMOKE) expect(existsSync(join(import.meta.dir, '../..', t))).toBe(true);
  // Before a release, and when the entry itself changed, the chain goes through it.
  const other = 'tests/integration/worker-auth.test.ts';
  expect(relatedTests(['src/worker/watcher.ts'], { release: true })).toContain(other);
  expect(pick('src/worker/index.ts')).toContain(other);
}, SLOW);

test('a changed test runs itself', () => {
  expect(pick('tests/unit/whats-new.test.ts')).toContain('tests/unit/whats-new.test.ts');
}, SLOW);

test('build and setup files need the whole suite; shared core too, before a release', () => {
  expect(relatedTests(['package.json'])).toBe('ALL');
  expect(relatedTests(['tests/preload.ts'])).toBe('ALL');
  expect(relatedTests(['src/shared/claude-account-pick.ts'], { release: true })).toBe('ALL');
  expect(relatedTests(['plugin/skills/doctor/SKILL.md'], { release: true })).not.toBe('ALL');
}, SLOW);

test('a package.json diff that only bumps "version" is not a build change; deps or scripts still are', () => {
  const head = 'diff --git a/package.json b/package.json\n--- a/package.json\n+++ b/package.json\n@@ -1,4 +1,4 @@\n';
  expect(versionOnlyDiff(head + '-  "version": "0.66.4",\n+  "version": "0.66.5",\n')).toBe(true);
  expect(versionOnlyDiff(head + '-  "version": "0.66.4",\n+  "version": "0.66.5",\n+    "left-pad": "1.0.0",\n')).toBe(false);
  expect(versionOnlyDiff(head + '-    "test": "bun test",\n+    "test": "bun test --bail",\n')).toBe(false);
  expect(versionOnlyDiff('')).toBe(false);
});
