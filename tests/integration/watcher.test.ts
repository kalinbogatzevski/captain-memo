import { test, expect, beforeEach, afterEach } from 'bun:test';
import { FileWatcher } from '../../src/worker/watcher.ts';
import { writeFileSync, mkdtempSync, mkdirSync, rmSync, unlinkSync } from 'fs';
import { basename, dirname, join } from 'path';
import { tmpdir } from 'os';
import { rmWorkDir } from '../support/worker-temp.ts';

let workDir: string;
let watcher: FileWatcher;
let events: Array<{ type: string; path: string }>;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'captain-memo-watch-'));
  events = [];
});

afterEach(async () => {
  if (watcher) await watcher.close();
  rmWorkDir(workDir);
});

test('FileWatcher — fires on file create', async () => {
  watcher = new FileWatcher({
    paths: [join(workDir, '*.md')],
    debounceMs: 50,
    onEvent: (type, path) => events.push({ type, path }),
  });
  await watcher.start();
  // Wait briefly for watcher to be ready
  await new Promise(r => setTimeout(r, 100));

  writeFileSync(join(workDir, 'new.md'), 'content');
  await new Promise(r => setTimeout(r, 300));

  expect(events.some(e => e.type === 'add' && e.path.endsWith('new.md'))).toBe(true);
});

test('FileWatcher — fires on file change', async () => {
  const filePath = join(workDir, 'existing.md');
  writeFileSync(filePath, 'v1');
  watcher = new FileWatcher({
    paths: [join(workDir, '*.md')],
    debounceMs: 50,
    onEvent: (type, path) => events.push({ type, path }),
  });
  await watcher.start();
  await new Promise(r => setTimeout(r, 100));
  events.length = 0; // ignore initial add

  writeFileSync(filePath, 'v2');
  await new Promise(r => setTimeout(r, 300));

  expect(events.some(e => e.type === 'change' && e.path.endsWith('existing.md'))).toBe(true);
});

test('FileWatcher — fires on file delete', async () => {
  const filePath = join(workDir, 'deletable.md');
  writeFileSync(filePath, 'will be deleted');
  watcher = new FileWatcher({
    paths: [join(workDir, '*.md')],
    debounceMs: 50,
    onEvent: (type, path) => events.push({ type, path }),
  });
  await watcher.start();
  await new Promise(r => setTimeout(r, 100));
  events.length = 0;

  unlinkSync(filePath);
  await new Promise(r => setTimeout(r, 300));

  expect(events.some(e => e.type === 'unlink' && e.path.endsWith('deletable.md'))).toBe(true);
});

// #234: a captain indexed ~/.codex/logs_2.sqlite-wal and models_cache.json as memory. `AGENTS*.md` has
// neither a leading-star extension nor an exact name, so the old pooled filter was empty and let through
// every file of the watched directory.
test('FileWatcher — a pattern with the wildcard inside the name matches only its own files', async () => {
  for (const f of ['AGENTS.md', 'logs_2.sqlite-wal', 'models_cache.json', 'auth.json', 'notes.md']) {
    writeFileSync(join(workDir, f), 'x');
  }
  watcher = new FileWatcher({
    paths: [join(workDir, 'AGENTS*.md')],
    debounceMs: 50,
    onEvent: (type, path) => events.push({ type, path }),
  });
  await watcher.start();
  writeFileSync(join(workDir, 'logs_2.sqlite-wal'), 'changed');
  writeFileSync(join(workDir, 'AGENTS.override.md'), 'new');
  await new Promise(r => setTimeout(r, 400));

  expect([...new Set(events.map(e => basename(e.path)))].sort()).toEqual(['AGENTS.md', 'AGENTS.override.md']);
});

test('FileWatcher — one pattern does not widen another directory', async () => {
  const other = mkdtempSync(join(tmpdir(), 'captain-memo-watch2-'));
  writeFileSync(join(other, 'README.md'), 'x');
  writeFileSync(join(other, 'SKILL.md'), 'x');
  writeFileSync(join(workDir, 'a.md'), 'x');
  watcher = new FileWatcher({
    paths: [join(workDir, '*.md'), join(other, 'SKILL.md')],
    debounceMs: 50,
    onEvent: (type, path) => events.push({ type, path }),
  });
  await watcher.start();
  await new Promise(r => setTimeout(r, 300));
  rmWorkDir(other);

  expect(events.map(e => basename(e.path)).sort()).toEqual(['SKILL.md', 'a.md']);
});

// A watched folder that is deleted, with or without being created again: Codex does it to every folder of
// ~/.codex/skills/.system at each start. On Windows Bun's fs.watch then fires 'rename' for the deleted folder about
// 2,500 times a second until that watcher is closed, with no error and no close event, and chokidar reads the
// folder again for each one: a worker held two cores from 01:14 until its restart (2026-12-26, Bun 1.4.5).
const onWindows = process.platform === 'win32';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Cores this process used over `ms`, the watcher's threads included. */
async function coresOver(ms: number): Promise<number> {
  const cpu = process.cpuUsage();
  const t0 = performance.now();
  await sleep(ms);
  const used = process.cpuUsage(cpu);
  return (used.user + used.system) / ((performance.now() - t0) * 1000);
}

function makeSkillDirs(names: string[]): string[] {
  return names.map(n => {
    const dir = join(workDir, n);
    mkdirSync(dir);
    writeFileSync(join(dir, 'SKILL.md'), 'v1');
    return dir;
  });
}

test.skipIf(!onWindows)('FileWatcher — a folder deleted and created again does not leave the process spinning', async () => {
  const dirs = makeSkillDirs(['a', 'b', 'c']);
  watcher = new FileWatcher({
    paths: dirs.map(d => join(d, 'SKILL.md')),
    debounceMs: 50,
    onEvent: (type, path) => events.push({ type, path }),
  });
  await watcher.start();

  for (const d of dirs) {
    rmSync(d, { recursive: true, force: true });
    mkdirSync(d);
    writeFileSync(join(d, 'SKILL.md'), 'v2');
  }
  await sleep(2500);

  expect(await coresOver(1500)).toBeLessThan(0.5);
}, 15000);

test.skipIf(!onWindows)('FileWatcher — a folder deleted for good does not leave the process spinning', async () => {
  const dirs = makeSkillDirs(['a', 'b', 'c']);
  watcher = new FileWatcher({
    paths: dirs.map(d => join(d, 'SKILL.md')),
    debounceMs: 50,
    onEvent: (type, path) => events.push({ type, path }),
  });
  await watcher.start();

  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  await sleep(2500);

  expect(await coresOver(1500)).toBeLessThan(0.5);
  expect(events.filter(e => e.type === 'unlink').map(e => basename(dirname(e.path))).sort()).toEqual(['a', 'b', 'c']);
}, 15000);

test.skipIf(!onWindows)('FileWatcher — a change in a folder that was deleted and created again is reported', async () => {
  const [dir] = makeSkillDirs(['skill']);
  watcher = new FileWatcher({
    paths: [join(dir!, 'SKILL.md')],
    debounceMs: 50,
    onEvent: (type, path) => events.push({ type, path }),
  });
  await watcher.start();

  rmSync(dir!, { recursive: true, force: true });
  mkdirSync(dir!);
  writeFileSync(join(dir!, 'SKILL.md'), 'v2');
  await sleep(2500);
  events.length = 0;
  writeFileSync(join(dir!, 'SKILL.md'), 'v3, written after the folder came back');
  await sleep(1000);

  expect(events.map(e => `${e.type} ${basename(e.path)}`)).toEqual(['change SKILL.md']);
}, 15000);

test.skipIf(!onWindows)('FileWatcher — a folder that comes back later is watched again', async () => {
  const [dir] = makeSkillDirs(['skill']);
  watcher = new FileWatcher({
    paths: [join(dir!, 'SKILL.md')],
    debounceMs: 50,
    onEvent: (type, path) => events.push({ type, path }),
  });
  await watcher.start();

  rmSync(dir!, { recursive: true, force: true });
  await sleep(2500);
  events.length = 0;
  mkdirSync(dir!);
  writeFileSync(join(dir!, 'SKILL.md'), 'back');
  await sleep(2500);
  writeFileSync(join(dir!, 'SKILL.md'), 'back, then changed');
  await sleep(1000);

  expect(events.map(e => `${e.type} ${basename(e.path)}`)).toEqual(['add SKILL.md', 'change SKILL.md']);
}, 15000);

// chokidar never emits 'ready' for a watch that is closed during its first scan. The worker starts its watchers one
// after another, so a start() that waits for it leaves the later ones unopened and the status at 'indexing'.
test('FileWatcher — start() ends when a folder is replaced during its first scan', async () => {
  const dir = join(workDir, 'big');
  const fill = () => {
    mkdirSync(dir);
    for (let i = 0; i < 4000; i++) writeFileSync(join(dir, `f${i}.md`), 'x');
  };
  fill();
  watcher = new FileWatcher({
    paths: [join(dir, '*.md')],
    debounceMs: 50,
    onEvent: (type, path) => events.push({ type, path }),
  });
  const started = watcher.start().then(() => 'started');
  await sleep(100);
  rmSync(dir, { recursive: true, force: true });
  fill();

  expect(await Promise.race([started, sleep(8000).then(() => 'still waiting')])).toBe('started');

  // Opened again on the new folder: a file written now is reported.
  writeFileSync(join(dir, 'new.md'), 'written after the replacement');
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !events.some(e => basename(e.path) === 'new.md')) await sleep(100);
  expect(events.map(e => `${e.type} ${basename(e.path)}`)).toContain('add new.md');
}, 30000);
