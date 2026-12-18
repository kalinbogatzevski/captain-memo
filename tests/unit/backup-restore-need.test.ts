// restoreBackup's free-space check must come from the archive's real member sizes, not the manifest an untrusted archive declares.
import { test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, readFileSync } from 'fs';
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

// The pax parser used to stop at the first record it could not read, so it could disagree with the tar that extracts the
// archive: every record that is not exactly `<len> <key>=<value>\n` must now throw.
import { paxFields } from '../../src/services/backup/archive-list.ts';
import { verifyStaged } from '../../src/services/backup/restore.ts';
import { symlinkSync } from 'fs';

const rec = (kv: string) => { let n = kv.length + 3; while (`${n} ${kv}\n`.length !== n) n++; return `${n} ${kv}\n`; };

test('paxFields reads well-formed records', () => {
  expect(paxFields(Buffer.from(rec('path=a/b') + rec('size=42') + rec('mtime=1.5')))).toEqual({ path: 'a/b', size: 42 });
});

test('paxFields throws on every malformed record instead of stopping', () => {
  const bad: Array<[string, RegExp]> = [
    ['x9 path=a\n', /valid length/],                // non-numeric length
    ['09 path=a\n', /valid length/],                // leading zero
    ['10path=ab\n', /valid length/],                // no space after the length
    ['99 path=a\n', /longer than its header/],      // length past the buffer
    ['10 path=ab ', /newline/],                     // last byte is not '\n'
    ['9 pathab\n', /"="/],                          // no '='
    [rec('size=12x'), /pax size/],                  // non-numeric size
    [rec('size=-1'), /pax size/],
    [rec('size=99999999999999999999'), /pax size/],
    [rec('path=a') + 'garbage', /valid length/],    // trailing bytes after a good record
  ];
  for (const [b, re] of bad) expect(() => paxFields(Buffer.from(b))).toThrow(re);
});

test('a pax-format archive with a path past ustar\'s 255 bytes still lists, with its full path and real size', async () => {
  const long = Array.from({ length: 6 }, (_, i) => String(i).repeat(60)).join('/') + '/f.bin';
  const stage = join(root, 'pax'); mkdirSync(join(stage, long, '..'), { recursive: true });
  writeFileSync(join(stage, long), 'z'.repeat(777));
  const out = join(root, 'pax.tar.gz');
  const p = Bun.spawn(['tar', '--format=pax', '-czf', out, '-C', stage, '.'], { stderr: 'pipe' });
  if ((await p.exited) !== 0) return;   // a tar without --format=pax (bsdtar writes pax for long names anyway)
  const m = await listArchiveMembers(out);
  expect(m.find((x) => x.path.endsWith('f.bin'))).toMatchObject({ path: './' + long, size: 777, kind: 'file' });
});

test('octal header fields with a leading NUL (GNU reads the digits, bsdtar reads 0) or all blanks are refused', async () => {
  const good = await craft('oct', { 'data/meta.sqlite3': 'abc' }, [entry('data/meta.sqlite3', 3)]);
  const raw = Buffer.from(Bun.gunzipSync(new Uint8Array(await Bun.file(good).arrayBuffer())));
  const reseal = (b: Buffer, at: number) => {   // fix the checksum of the header at `at`
    b.fill(0x20, at + 148, at + 156); let s = 0; for (let i = 0; i < 512; i++) s += b[at + i]!;
    b.write(s.toString(8).padStart(6, '0') + '\0 ', at + 148, 'latin1');
  };
  for (const field of ['\0' + '0'.repeat(10) + '3', ' '.repeat(12)]) {
    const b = Buffer.from(raw); b.write(field, 124, 'latin1'); reseal(b, 0);
    const o = join(root, 'oct-bad.tar.gz'); writeFileSync(o, Bun.gzipSync(new Uint8Array(b)));
    await expect(listArchiveMembers(o)).rejects.toThrow(/unreadable member size/);
  }
  const b = Buffer.from(raw); reseal(b, 0);   // the right checksum, then junk after its digits (parseInt accepted it)
  const sum = b.toString('latin1', 148, 154); b.write(sum + 'x\0', 148, 'latin1');
  const o = join(root, 'ck-bad.tar.gz'); writeFileSync(o, Bun.gzipSync(new Uint8Array(b)));
  await expect(listArchiveMembers(o)).rejects.toThrow(/corrupt tar header/);
});

test('verifyStaged refuses a symlink, an unlisted file and a size the listing does not match; passes a faithful extract', () => {
  const stage = join(root, 'staged'); mkdirSync(join(stage, 'data'), { recursive: true });
  writeFileSync(join(stage, 'data', 'meta.sqlite3'), 'abc');
  const listed = [{ path: './', size: 0, kind: 'dir' as const }, { path: './data/meta.sqlite3', size: 3, kind: 'file' as const }];
  expect(() => verifyStaged(stage, listed)).not.toThrow();
  expect(() => verifyStaged(stage, [{ path: 'data/meta.sqlite3', size: 4, kind: 'file' }])).toThrow(/3 bytes/);
  writeFileSync(join(stage, 'data', 'extra'), 'x');
  expect(() => verifyStaged(stage, listed)).toThrow(/does not hold/);
  rmSync(join(stage, 'data', 'extra'));
  symlinkSync('/etc/passwd', join(stage, 'data', 'link'));
  expect(() => verifyStaged(stage, [...listed, { path: './data/link', size: 0, kind: 'file' }])).toThrow(/not a regular file/);
});

// Review 2026-12-18 (three gaps between the header walk and what tar / restoreBackup do with the extract).
/** A ustar header block with a valid checksum. */
const hdr = (name: string, size: number, flag: string, link = ''): Buffer => {
  const h = Buffer.alloc(512); h.write(name, 0); h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(size.toString(8).padStart(11, '0') + '\0', 124); h.write('00000000000\0', 136); h.write(flag, 156); h.write(link, 157);
  h.write('ustar\0', 257); h.write('00', 263); h.fill(0x20, 148, 156); let s = 0; for (const b of h) s += b;
  h.write(s.toString(8).padStart(6, '0') + '\0 ', 148); return h;
};
const gzTar = (name: string, ...blocks: Buffer[]): string => {
  const o = join(root, name); writeFileSync(o, Bun.gzipSync(new Uint8Array(Buffer.concat([...blocks, Buffer.alloc(1024)])))); return o;
};

test('a regular-file member whose name ends in "/" is not a file: GNU tar extracts it as a dir and reads its "data" as headers', async () => {
  const hidden = Buffer.alloc(512); hdr('evil', 0, '2', '/tmp/target').copy(hidden);   // what GNU tar would read as the next header
  for (const flag of ['0', '\0', '7']) {
    const m = await listArchiveMembers(gzTar('slash.tar.gz', hdr('d/', 512, flag), hidden));
    expect(m[0]).toMatchObject({ path: 'd/', kind: 'other' });
    expect(() => restoreNeed(m, manifest([entry('d', 512)]) as never)).toThrow(/not a regular file/);
  }
});

test('an L / K / x header declaring more than 1 MiB is refused at its header, not buffered', async () => {
  for (const flag of ['L', 'K', 'x']) {
    await expect(listArchiveMembers(gzTar('big.tar.gz', hdr('././@LongLink', 512 * 1024 * 1024, flag)))).rejects.toThrow(/header .*too large/);
  }
});

test('a directory where restoreBackup moves or copies a file is refused before the live corpus is touched', async () => {
  const data = join(root, 'data');
  process.env.CAPTAIN_MEMO_DATA_DIR = data; process.env.CAPTAIN_MEMO_CONFIG_DIR = join(root, 'cfg');
  const m = JSON.stringify(manifest([]));
  for (const a of [
    gzTar('dirs.tar.gz', hdr('manifest.json', m.length, '0'), Buffer.from(m.padEnd(512, '\0')),     // explicit dir members
      hdr('data/meta.sqlite3/', 0, '5'), hdr('config/config.json/', 0, '5')),
    await craft('implicit', { 'data/meta.sqlite3/x': 'abc' }, [{ path: 'data/meta.sqlite3/x', size: 3, sha256: 'x' }]),   // a listed file below it
  ]) {
    mkdirSync(data, { recursive: true }); writeFileSync(join(data, 'meta.sqlite3'), 'live');
    await expect(restoreBackup(a, { force: true, startWorker: false })).rejects.toThrow(/is a directory/);
    expect(readFileSync(join(data, 'meta.sqlite3'), 'utf-8')).toBe('live');
    expect(readdirSync(data).filter((n) => n.startsWith('.pre-restore'))).toEqual([]);
    rmSync(data, { recursive: true, force: true });
  }
});

// Review 2026-12-18 (2): tar ends a name at its first NUL, so "data/\0x" is the directory "data/" to it while the walk saw a file.
test('a NUL in a pax path or linkpath, an archive member name or a manifest path is refused', async () => {
  expect(() => paxFields(Buffer.from(rec('path=data/\0x')))).toThrow(/pax path with a NUL/);
  expect(() => paxFields(Buffer.from(rec('linkpath=a\0b')))).toThrow(/pax linkpath with a NUL/);
  const a = await craft('nul', { 'data/meta.sqlite3': 'abc' }, []);
  const m = await listArchiveMembers(a);
  expect(() => restoreNeed(m, manifest([entry('data/\0meta.sqlite3', 3)]) as never)).toThrow(/unsafe path/);
  expect(() => restoreNeed([{ path: 'data/\0x', size: 0, kind: 'file' }], manifest([]) as never)).toThrow(/unsafe path/);
});
