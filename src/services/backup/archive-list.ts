// src/services/backup/archive-list.ts — what a backup archive REALLY holds, read from its tar headers.
// A restore's free-space check used to sum the sizes its manifest declares, and the manifest is part of the (untrusted)
// archive. `tar -tv` prints a different column layout on GNU tar and bsdtar (Windows ships the latter), so the headers
// are read directly: gunzip the stream, walk the 512-byte blocks, skip the data. Nothing is written to disk.
import { createReadStream } from 'fs';
import { createGunzip } from 'zlib';

export interface ArchiveMember { path: string; size: number; kind: 'file' | 'dir' | 'other' }

const BLOCK = 512;
const cstr = (b: Buffer): string => { const i = b.indexOf(0); return b.subarray(0, i < 0 ? b.length : i).toString('utf8'); };

/** A header size field: octal text, or base-256 when the high bit of its first byte is set (GNU, for >= 8 GiB). Always a
 *  non-negative safe integer, or a throw. */
function headerSize(f: Buffer): number {
  let n: number;
  if (f[0]! & 0x80) {
    if (f[0]! & 0x40) throw new Error('archive has a negative member size');
    let v = BigInt(f[0]! & 0x3f);
    for (let i = 1; i < f.length; i++) v = (v << 8n) | BigInt(f[i]!);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('archive member size is not a safe integer');
    n = Number(v);
  } else {
    const t = cstr(f).trim();
    if (t !== '' && !/^[0-7]+$/.test(t)) throw new Error('archive has an unreadable member size');
    n = t === '' ? 0 : parseInt(t, 8);
  }
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('archive member size is not a safe integer');
  return n;
}

/** The header's own checksum: the sum of its bytes with the checksum field read as spaces. A mismatch means this is not a
 *  header (tar itself would refuse it), so the walk must not guess at a size from it. */
function checksumOk(h: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]!;
  return parseInt(cstr(h.subarray(148, 156)).trim() || 'x', 8) === sum;
}

/** pax extended header records `<len> <key>=<value>\n`: the path and size they override. */
function paxFields(data: Buffer): { path?: string; size?: number } {
  const out: { path?: string; size?: number } = {};
  let i = 0;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    const len = Number(data.subarray(i, sp).toString('ascii'));
    if (sp < 0 || !Number.isInteger(len) || len <= 0) break;
    const rec = data.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    const key = rec.slice(0, eq), val = rec.slice(eq + 1);
    if (key.startsWith('GNU.sparse.') || key === 'realsize' || key === 'linkpath') throw new Error(`archive uses a pax key (${key}) this check cannot size`);
    if (key === 'path') out.path = val;
    if (key === 'size') { const n = Number(val); if (!Number.isSafeInteger(n) || n < 0) throw new Error('archive member size is not a safe integer'); out.size = n; }
    i += len;
  }
  return out;
}

export async function listArchiveMembers(archivePath: string): Promise<ArchiveMember[]> {
  const members: ArchiveMember[] = [];
  let buf: Buffer = Buffer.alloc(0);
  let skip = 0;                                   // data bytes of a member still to drop
  let want: { kind: 'L' | 'x' | 'K'; left: number; chunks: Buffer[]; pad: number } | null = null;   // a header whose data is read
  let longName: string | null = null;
  let pax: { path?: string; size?: number } = {};
  let ended = false;
  const gz = createReadStream(archivePath).pipe(createGunzip());
  try {
    for await (const chunk of gz as AsyncIterable<Buffer>) {
      if (ended) { if (chunk.some((b) => b !== 0)) throw new Error('archive has data after its end marker'); continue; }
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      for (;;) {
        if (skip > 0) { const d = Math.min(skip, buf.length); buf = buf.subarray(d); skip -= d; if (skip > 0) break; }
        if (want) {
          const d = Math.min(want.left, buf.length); want.chunks.push(buf.subarray(0, d)); buf = buf.subarray(d); want.left -= d;
          if (want.left > 0) break;
          const data = Buffer.concat(want.chunks);
          if (want.kind === 'L') longName = cstr(data);
          else if (want.kind === 'x') pax = paxFields(data);
          skip = want.pad; want = null;
          continue;
        }
        if (buf.length < BLOCK) break;
        const h = buf.subarray(0, BLOCK); buf = buf.subarray(BLOCK);
        if (h.every((b) => b === 0)) { ended = true; break; }
        if (!checksumOk(h)) throw new Error('archive has a corrupt tar header');
        const flag = String.fromCharCode(h[156]!);
        const size = headerSize(h.subarray(124, 136));
        const pad = (BLOCK - (size % BLOCK)) % BLOCK;
        if (flag === 'L' || flag === 'K' || flag === 'x') { want = { kind: flag, left: size, chunks: [], pad }; continue; }
        if (flag === 'g') { members.push({ path: '(global pax header)', size: 0, kind: 'other' }); skip = size + pad; continue; }   // not made by this tool: the restore refuses it
        let name = cstr(h.subarray(0, 100));
        if (cstr(h.subarray(257, 262)) === 'ustar') { const prefix = cstr(h.subarray(345, 500)); if (prefix) name = prefix + '/' + name; }
        name = pax.path ?? longName ?? name;
        const real = pax.size ?? size;
        const kind = flag === '5' ? 'dir' : (flag === '0' || flag === '\0' || flag === '7') ? 'file' : 'other';
        members.push({ path: name, size: kind === 'file' ? real : 0, kind });
        longName = null; pax = {};
        skip = (flag === '1' || flag === '2' || flag === '5') ? 0 : real + (BLOCK - (real % BLOCK)) % BLOCK;   // links and directories carry no data
      }
      if (ended) { if (buf.some((b) => b !== 0)) throw new Error('archive has data after its end marker'); }
    }
  } finally { gz.destroy(); }
  return members;
}
