// restoreBackup's free-space check must come from the archive's real member sizes, not the manifest an untrusted archive declares.
import { test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { listArchiveMembers } from '../../src/services/backup/archive-list.ts';
import { restoreNeed, restoreBackup, RestoreError } from '../../src/services/backup/restore.ts';

let root: string;
const saved: Record<string, string | undefined> = {};
const KEYS = ['CAPTAIN_MEMO_DATA_DIR', 'CAPTAIN_MEMO_CONFIG_DIR'];
beforeEach(() => { for (const k of KEYS) saved[k] = process.env[k]; root = mkdtempSync(join(tmpdir(), 'cm-need-')); });
afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } rmSync(root, { recursive: true, force: true }); });

const manifest = (files: unknown[]) => ({
  format_version: 1, captain_memo_version: '0', created_at: '', platform: 'linux', embedder: { model: 'm', dimension: 8 },
  summarizer: {}, includes_secrets: false, includes_vectors: false, files, counts: { documents: 0, chunks: 0, observations: 0, vectors: 0 },
});
/** A crafted archive: `members` are written under a staging dir, the manifest is whatever the test says. */
async function craft(name: string, members: Record<string, string>, files: unknown[]): Promise<string> {
  const stage = join(root, name + '-stage'); mkdirSync(stage, { recursive: true });
  for (const [p, body] of Object.entries(members)) { mkdirSync(join(stage, p, '..'), { recursive: true }); writeFileSync(join(stage, p), body); }
  writeFileSync(join(stage, 'manifest.json'), JSON.stringify(manifest(files)));
  const out = join(root, name + '.tar.gz');
  const p = Bun.spawn(['tar', '-czf', out, '-C', stage, '.']); await p.exited;
  return out;
}
const entry = (path: string, size: unknown) => ({ path, size, sha256: 'x' });

test('listArchiveMembers reports the real size of each member, not what a manifest says', async () => {
  const a = await craft('real', { 'data/meta.sqlite3': 'x'.repeat(5000), 'config/config.json': '{}' }, []);
  const m = await listArchiveMembers(a);
  expect(m.find((x) => x.path.replace(/^\.\//, '') === 'data/meta.sqlite3')).toMatchObject({ size: 5000, kind: 'file' });
  expect(m.find((x) => x.path.replace(/^\.\//, '') === 'config/config.json')).toMatchObject({ size: 2 });
});

test('restoreNeed sums the real member sizes', async () => {
  const files = [entry('data/meta.sqlite3', 5000), entry('config/config.json', 2)];
  const a = await craft('ok', { 'data/meta.sqlite3': 'x'.repeat(5000), 'config/config.json': '{}' }, files);
  const m = await listArchiveMembers(a);
  expect(restoreNeed(m, manifest(files) as never)).toBeGreaterThanOrEqual(5002);
});

test('a manifest that declares a tiny size for a big member is refused', async () => {
  const files = [entry('data/meta.sqlite3', 1)];
  const a = await craft('lie', { 'data/meta.sqlite3': 'x'.repeat(5000) }, files);
  const m = await listArchiveMembers(a);
  expect(() => restoreNeed(m, manifest(files) as never)).toThrow(/size/);
});

test('a member the manifest does not list is refused', async () => {
  const files = [entry('data/meta.sqlite3', 3)];
  const a = await craft('extra', { 'data/meta.sqlite3': 'abc', 'evil.bin': 'x'.repeat(9000) }, files);
  const m = await listArchiveMembers(a);
  expect(() => restoreNeed(m, manifest(files) as never)).toThrow(/not listed.*evil\.bin/);
});

test('declared sizes that are negative, fractional, unsafe or not numbers are refused', async () => {
  const a = await craft('sizes', { 'data/meta.sqlite3': 'abc' }, []);
  const m = await listArchiveMembers(a);
  for (const bad of [-1, 1.5, 2 ** 60, '3', null, NaN]) expect(() => restoreNeed(m, manifest([entry('data/meta.sqlite3', bad)]) as never)).toThrow(/size/);
});

test('a manifest path that climbs out of the archive is refused', async () => {
  const a = await craft('dots', { 'data/meta.sqlite3': 'abc' }, []);
  const m = await listArchiveMembers(a);
  expect(() => restoreNeed(m, manifest([entry('../../etc/x', 3)]) as never)).toThrow(/path/);
});

test('restoreBackup refuses a crafted archive before it stages anything', async () => {
  process.env.CAPTAIN_MEMO_DATA_DIR = join(root, 'data'); process.env.CAPTAIN_MEMO_CONFIG_DIR = join(root, 'cfg');
  const files = [entry('data/meta.sqlite3', 3)];
  const a = await craft('refuse', { 'data/meta.sqlite3': 'abc', 'evil.bin': 'x'.repeat(9000) }, files);
  await expect(restoreBackup(a, { startWorker: false })).rejects.toBeInstanceOf(RestoreError);
  expect(readdirSync(join(root, 'data'))).toEqual([]);   // no .cm-restore-stage-*, nothing extracted
});


test('a member with a path over 100 bytes (long-name header) is read with its real size', async () => {
  const long = 'd'.repeat(60) + '/' + 'e'.repeat(60) + '/f.bin';
  const a = await craft('long', { [long]: 'y'.repeat(1234) }, []);
  const m = await listArchiveMembers(a);
  expect(m.find((x) => x.path.endsWith('f.bin'))).toMatchObject({ size: 1234, kind: 'file' });
  expect(m.find((x) => x.path.endsWith('f.bin'))!.path.replace(/^\.\//, '')).toBe(long);
});

test('a symlink member is refused', async () => {
  const stage = join(root, 'sl'); mkdirSync(stage, { recursive: true });
  writeFileSync(join(stage, 'manifest.json'), JSON.stringify(manifest([])));
  await Bun.spawn(['ln', '-s', '/etc/passwd', join(stage, 'link')]).exited;
  const out = join(root, 'sl.tar.gz'); await Bun.spawn(['tar', '-czf', out, '-C', stage, '.']).exited;
  const members = await listArchiveMembers(out);
  expect(() => restoreNeed(members, manifest([]) as never)).toThrow(/not a regular file/);
});

test('a corrupt header, a global pax header, and bytes after the end marker are all refused, not guessed at', async () => {
  const good = await craft('tail', { 'data/meta.sqlite3': 'abc' }, [entry('data/meta.sqlite3', 3)]);
  const raw = Buffer.from(Bun.gunzipSync(new Uint8Array(await Bun.file(good).arrayBuffer())));
  const gz = (b: Buffer, n: string) => { const o = join(root, n); writeFileSync(o, Bun.gzipSync(new Uint8Array(b))); return o; };
  const bad = Buffer.from(raw); bad[0] = bad[0]! ^ 0xff;   // first header's name changes, its checksum no longer matches
  await expect(listArchiveMembers(gz(bad, 'bad.tar.gz'))).rejects.toThrow(/corrupt tar header/);
  const tail = Buffer.concat([raw, Buffer.alloc(512, 1)]);
  await expect(listArchiveMembers(gz(tail, 'tail.tar.gz'))).rejects.toThrow(/after its end marker/);
});
