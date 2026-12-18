// Backup/restore robustness: staging lives on the file system that must hold the result (not a small /tmp), a restore
// refuses a full disk before touching anything, holds the vacuum lock while it swaps files, and a worker that could not be
// stopped but still answers stops the swap.
import { test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { tmpdir, hostname } from 'os';
import { Database } from 'bun:sqlite';
import { createBackup } from '../../src/services/backup/create.ts';
import { restoreBackup, RestoreError, stopWorkerForSwap } from '../../src/services/backup/restore.ts';
import { roomShortfall, snapshotNeed } from '../../src/services/backup/space.ts';

let root: string, dataDir: string, configDir: string, outDir: string;
const saved: Record<string, string | undefined> = {};
const KEYS = ['CAPTAIN_MEMO_DATA_DIR', 'CAPTAIN_MEMO_CONFIG_DIR', 'CAPTAIN_MEMO_WORKER_PORT', 'TMPDIR'];

function seedCorpus(dir: string, chunks: number) {
  mkdirSync(dir, { recursive: true });
  const meta = new Database(join(dir, 'meta.sqlite3'));
  meta.exec('PRAGMA journal_mode = WAL;');
  meta.exec('CREATE TABLE documents(id INTEGER PRIMARY KEY);');
  meta.exec('CREATE TABLE chunks(id INTEGER PRIMARY KEY, text TEXT);');
  for (let i = 0; i < chunks; i++) meta.exec("INSERT INTO chunks(text) VALUES ('x');");
  meta.close();
  const o = new Database(join(dir, 'observations.db'));
  o.exec('PRAGMA journal_mode = WAL;');
  o.exec('CREATE TABLE observations(id INTEGER PRIMARY KEY);');
  o.close();
}
function useDataDir(name: string) {
  dataDir = join(root, name); configDir = join(root, name + '-cfg');
  mkdirSync(configDir, { recursive: true });
  process.env.CAPTAIN_MEMO_DATA_DIR = dataDir;
  process.env.CAPTAIN_MEMO_CONFIG_DIR = configDir;
}
beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  process.env.CAPTAIN_MEMO_WORKER_PORT = '1';
  root = mkdtempSync(join(tmpdir(), 'cm-space-'));
  outDir = join(root, 'out'); mkdirSync(outDir, { recursive: true });
});
afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

test('create and restore stage beside their result, not in os.tmpdir(), and clean up', async () => {
  useDataDir('src');
  seedCorpus(dataDir, 4);
  const out = join(outDir, 'b.tar.gz');
  process.env.TMPDIR = join(root, 'no-such-tmp');   // a tmpdir that cannot be used: the old staging died here
  await createBackup({ outPath: out, includeVectors: false });
  expect(readdirSync(outDir)).toEqual(['b.tar.gz']);

  useDataDir('dst');
  const res = await restoreBackup(out, { startWorker: false });
  expect(res.counts.chunks).toBe(4);
  expect(readdirSync(dataDir).filter((n) => n.startsWith('.cm-restore-stage'))).toEqual([]);
}, 20000);

test('restore refuses while a live vacuum holds the lock, and leaves no lock behind after its own swap', async () => {
  useDataDir('src2');
  seedCorpus(dataDir, 3);
  const out = join(outDir, 'c.tar.gz');
  await createBackup({ outPath: out, includeVectors: false });

  useDataDir('dst2');
  seedCorpus(dataDir, 9);
  const lock = join(dataDir, '.vacuum.lock');
  writeFileSync(lock, JSON.stringify({ pid: process.ppid, started_at: new Date().toISOString(), host: hostname() }));
  await expect(restoreBackup(out, { force: true, startWorker: false })).rejects.toThrow(/vacuum/);
  const meta = new Database(join(dataDir, 'meta.sqlite3'), { readonly: true });
  expect((meta.query('SELECT count(*) AS n FROM chunks').get() as { n: number }).n).toBe(9);   // untouched
  meta.close();

  (await import('fs')).unlinkSync(lock);
  await restoreBackup(out, { force: true, startWorker: false });
  expect(existsSync(lock)).toBe(false);   // released
}, 20000);

test('roomShortfall: refuses when free < need, passes when enough or when the platform gives no figure', () => {
  expect(roomShortfall('/data', 1000, 500)).toMatch(/not enough free space on \/data/);
  expect(roomShortfall('/data', 1000, 1000)).toBeNull();
  expect(roomShortfall('/data', 1000, NaN)).toBeNull();
});

test('snapshotNeed sums the live pages of each database (vacuumRoom factor)', () => {
  useDataDir('need');
  seedCorpus(dataDir, 50);
  const one = snapshotNeed([join(dataDir, 'meta.sqlite3')]);
  expect(one).toBeGreaterThan(0);
  expect(snapshotNeed([join(dataDir, 'meta.sqlite3'), join(dataDir, 'observations.db')])).toBeGreaterThan(one);
});

test('stopWorkerForSwap: refuses while the port answers, whether stop threw or reported success; proceeds once it is quiet', async () => {
  const boom = async () => { throw new Error('systemctl exploded'); };
  const ok = async () => {};
  await expect(stopWorkerForSwap(boom, async () => true, 39888, 0)).rejects.toBeInstanceOf(RestoreError);
  await expect(stopWorkerForSwap(ok, async () => true, 39888, 0)).rejects.toBeInstanceOf(RestoreError);   // a "successful" stop is not trusted
  await expect(stopWorkerForSwap(boom, async () => false, 39888, 0)).resolves.toBeUndefined();   // unit absent / worker already down
  let n = 0;   // a worker still draining after stop(): answers twice, then goes quiet
  await expect(stopWorkerForSwap(ok, async () => ++n <= 2, 39888, 0)).resolves.toBeUndefined();
  expect(n).toBe(3);
});
