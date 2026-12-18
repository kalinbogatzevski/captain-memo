// src/services/backup/archive-list.ts — what a backup archive REALLY holds, read from its tar headers.
// A restore's free-space check used to sum the sizes its manifest declares, and the manifest is part of the (untrusted)
// archive. `tar -tv` prints a different column layout on GNU tar and bsdtar (Windows ships the latter), so the headers
// are read directly: gunzip the stream, walk the 512-byte blocks, skip the data. Nothing is written to disk.
import { createReadStream } from 'fs';
import { createGunzip } from 'zlib';

export interface ArchiveMember { path: string; size: number; kind: 'file' | 'dir' | 'other' }

const BLOCK = 512;
const MAX_META = 1024 * 1024;   // an L/K name or an x (pax) header: ours are a few hundred bytes
const cstr = (b: Buffer): string => { const i = b.indexOf(0); return b.subarray(0, i < 0 ? b.length : i).toString('utf8'); };

/** A numeric header field in octal text: optional leading spaces, the digits, then only spaces/NULs (an all-NUL field is 0).
 *  Anything else is null. A looser parse can size a member differently from the tar that extracts it: GNU tar skips a
 *  leading NUL and reads the digits after it (`tar -tv` lists 3 bytes for "\0" + "00000000003", which cutting at the NUL
 *  read as 0), and parseInt took trailing junk. */
function octalField(f: Buffer): number | null {
  const t = f.toString('latin1');
  if (/^\0+$/.test(t)) return 0;
  const m = /^ *([0-7]+)[ \0]*$/.exec(t);
  return m ? parseInt(m[1]!, 8) : null;
}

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
    const o = octalField(f);
    if (o === null) throw new Error('archive has an unreadable member size');
    n = o;
  }
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('archive member size is not a safe integer');
  return n;
}

/** The header's own checksum: the sum of its bytes with the checksum field read as spaces. A mismatch means this is not a
 *  header (tar itself would refuse it), so the walk must not guess at a size from it. */
function checksumOk(h: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]!;
  return octalField(h.subarray(148, 156)) === sum;
}

/** pax extended header records `<len> <key>=<value>\n`: the path and size they override. Fails closed: a record this does
 *  not read exactly as POSIX defines it throws, rather than ending the parse where tar's own parser would read on. */
export function paxFields(data: Buffer): { path?: string; size?: number } {
  const out: { path?: string; size?: number } = {};
  let i = 0;
  while (i < data.length) {
    const head = /^([1-9][0-9]{0,15}) /.exec(data.subarray(i, i + 17).toString('latin1'));
    if (!head) throw new Error('archive has a pax record without a valid length');
    const len = Number(head[1]);
    if (i + len > data.length) throw new Error('archive has a pax record longer than its header');
    if (data[i + len - 1] !== 0x0a || len <= head[0].length) throw new Error('archive has a pax record not ending in a newline');
    const rec = data.subarray(i + head[0].length, i + len - 1);
    const eq = rec.indexOf(0x3d);
    if (eq < 0) throw new Error('archive has a pax record without "="');
    const key = rec.subarray(0, eq).toString('utf8'), val = rec.subarray(eq + 1).toString('utf8');
    // tar ends a name at its first NUL: "a/\0x" is the directory "a/" to it, a file to listArchiveMembers' trailing-'/' check.
    if ((key === 'path' || key === 'linkpath') && val.includes('\0')) throw new Error(`archive has a pax ${key} with a NUL byte`);
    if (key.startsWith('GNU.sparse.') || key === 'realsize' || key === 'linkpath') throw new Error(`archive uses a pax key (${key}) this check cannot size`);
    if (key === 'path') out.path = val;
    if (key === 'size') {
      const n = /^[0-9]+$/.test(val) ? Number(val) : NaN;
      if (!Number.isSafeInteger(n)) throw new Error('archive has a pax size that is not a non-negative safe integer');
      out.size = n;
    }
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
        if (flag === 'L' || flag === 'K' || flag === 'x') {
          // Buffered whole, so capped at the header: a 0.5 MB gzip declaring 512 MiB of pax took 1.1 GB RSS before paxFields threw.
          if (size > MAX_META) throw new Error(`archive has a ${flag} header too large to be a name or pax record (${size} bytes)`);
          want = { kind: flag, left: size, chunks: [], pad }; continue;
        }
        if (flag === 'g') { members.push({ path: '(global pax header)', size: 0, kind: 'other' }); skip = size + pad; continue; }   // not made by this tool: the restore refuses it
        let name = cstr(h.subarray(0, 100));
        if (cstr(h.subarray(257, 262)) === 'ustar') { const prefix = cstr(h.subarray(345, 500)); if (prefix) name = prefix + '/' + name; }
        name = pax.path ?? longName ?? name;
        const real = pax.size ?? size;
        // A regular-file flag on a name ending in '/' is a directory to GNU tar, which then reads the member's "data" as further
        // headers (hidden symlinks, FIFOs, devices). Not a file this walk can vouch for: 'other', which the restore refuses.
        const kind = flag === '5' ? 'dir' : (flag === '0' || flag === '\0' || flag === '7') && !name.endsWith('/') ? 'file' : 'other';
        members.push({ path: name, size: kind === 'file' ? real : 0, kind });
        longName = null; pax = {};
        skip = (flag === '1' || flag === '2' || flag === '5') ? 0 : real + (BLOCK - (real % BLOCK)) % BLOCK;   // links and directories carry no data
      }
      if (ended) { if (buf.some((b) => b !== 0)) throw new Error('archive has data after its end marker'); }
    }
  } finally { gz.destroy(); }
  return members;
}
