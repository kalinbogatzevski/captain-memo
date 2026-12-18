// src/services/backup/space.ts — free-space checks for backup create / restore, on the vacuum's own figures.
import { Database } from 'bun:sqlite';
import { fmtBytes } from '../../shared/format.ts';
import { freeBytesOn, vacuumRoom } from '../../cli/commands/vacuum.ts';

/** Bytes a hot snapshot of these databases (VACUUM INTO) plus the archive of it can take: vacuumRoom's figure per file
 *  (2.2 x live pages, measured against VACUUM in vacuum.ts; a snapshot holds 1 x and its gzip at most 1 x, so it over-asks,
 *  the safe side). Files missing from disk count 0. */
export function snapshotNeed(dbPaths: string[]): number {
  let need = 0;
  for (const p of dbPaths) {
    let db: Database;
    try { db = new Database(p, { readonly: true }); } catch { continue; }
    try { need += vacuumRoom(db, NaN).need; } finally { db.close(); }
  }
  return need;
}

/** null when `dir`'s file system has `need` bytes (or the platform gives no figure: statfs missing, NaN compares false), else
 *  the sentence to refuse with. `free` is injectable for tests. */
export function roomShortfall(dir: string, need: number, free?: number): string | null {
  if (free === undefined) { try { free = freeBytesOn(dir); } catch { free = NaN; } }
  return free < need ? `not enough free space on ${dir}: this needs about ${fmtBytes(need)} and ${fmtBytes(free)} is free` : null;
}
