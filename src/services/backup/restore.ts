// src/services/backup/restore.ts
import { existsSync, mkdtempSync, mkdirSync, renameSync, rmSync, copyFileSync, statSync, readdirSync, lstatSync } from 'fs';
import { join } from 'path';
import {
  extractArchive, readManifestFromArchive, readVecDimension, countRows, backupStamp,
} from './snapshot.ts';
import { fileSha256, vectorsCompatible, type BackupManifest, type EmbedderIdentity } from './manifest.ts';
import { resolveDataDir, resolveConfigDir } from './create.ts';
import { getServiceManager } from '../service-manager/index.ts';
import { workerPost, workerGetOptional, WorkerCallError } from '../../cli/client.ts';
import { DEFAULT_WORKER_PORT } from '../../shared/paths.ts';
import { acquireVacuumLock, releaseVacuumLock, VACUUM_PAUSED_LINE } from '../../shared/vacuum-lock.ts';
import { roomShortfall } from './space.ts';
import { listArchiveMembers, type ArchiveMember } from './archive-list.ts';

const WORKER_SERVICE = 'captain-memo-worker';

export class RestoreError extends Error {}

export interface RestoreOptions { force?: boolean; reindex?: boolean; startWorker?: boolean }
export interface RestoreResult {
  restored: BackupManifest;
  vectorsRebuilt: boolean;
  reindexStarted: boolean;
  preRestoreDir: string | null;
  workerEnvDest: string | null;
  counts: { chunks: number; observations: number };
}

const DURABLE_NAMES = ['meta.sqlite3', 'observations.db'];

function targetIsNonEmpty(dataDir: string): boolean {
  return existsSync(join(dataDir, 'meta.sqlite3'))
    || existsSync(join(dataDir, 'observations.db'))
    || existsSync(join(dataDir, 'vector-db', 'embeddings.db'));
}

/** The target install's CURRENT embedder identity (for the vector decision). */
async function targetEmbedder(dataDir: string): Promise<EmbedderIdentity> {
  const stats = (await workerGetOptional('/stats', 800)) as { embedder?: { model?: string } } | null;
  const model = stats?.embedder?.model
    ?? process.env.CAPTAIN_MEMO_EMBEDDER_MODEL ?? 'voyageai/voyage-4-nano';
  const vecDb = join(dataDir, 'vector-db', 'embeddings.db');
  const dimension = (existsSync(vecDb) ? readVecDimension(vecDb) : null)
    ?? (Number(process.env.CAPTAIN_MEMO_EMBEDDING_DIM) || 2048);
  return { model, dimension };
}

/** Does anything still hold `port`? Any HTTP answer counts, a 503 too, and so does a connection that is accepted but never
 *  answered (an orphaned socket holder); only a refused connection means the port is free. */
async function portAnswers(port: number): Promise<boolean> {
  try { await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3_000) }); return true; }
  catch (e) { return (e as Error).name === 'TimeoutError'; }
}

/** Stop the worker before its files are swapped, then make sure it is really gone: `stop` returning is not proof (Windows
 *  Stop-ScheduledTask does not reliably end a detached worker, see StopOptions.force), so the port is probed after EVERY stop
 *  attempt, a few seconds' grace for a worker still draining. A stop that threw is fine when nothing answers (unit absent,
 *  already down). Anything still answering means swapping databases under it would corrupt them: refuse. */
export async function stopWorkerForSwap(stop: () => Promise<void>, answers: () => Promise<boolean>, port: number, settleMs = 500): Promise<void> {
  let failed: unknown = null;
  try { await stop(); } catch (e) { failed = e; }
  for (let i = 0; await answers(); i++) {
    if (i >= 6) {
      throw new RestoreError(`could not stop the worker (${failed ? (failed as Error).message : 'it was asked to stop'}) and :${port} still answers; refusing to replace its databases under it. `
        + 'Stop it (systemctl --user stop captain-memo-worker; on Windows end the captain-memo-worker Scheduled Task), then re-run the restore.');
    }
    await new Promise((r) => setTimeout(r, settleMs));
  }
}

/** Staged paths restoreBackup renames or copies into the live install: each must be a regular file when present. */
const RESTORED_FILES = new Set(['data/meta.sqlite3', 'data/observations.db', 'data/vector-db/embeddings.db', 'config/config.json', 'config/worker.env']);

const memberName = (p: string): string => p.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
const safeMemberName = (n: string): boolean => n !== '' && !n.includes('\0') && !n.startsWith('/') && !/^[A-Za-z]:/.test(n) && !n.split(/[\\/]/).includes('..');

/** Bytes the restore will extract, from the archive's REAL member sizes. The manifest is part of the untrusted archive, so
 *  it is only checked against them: every file member must be one it lists (manifest.json aside), every declared size
 *  must be a non-negative safe integer and equal the member's real size, and no path may leave the stage dir. */
export function restoreNeed(members: ArchiveMember[], manifest: BackupManifest): number {
  const declared = new Map<string, number>();
  for (const f of manifest.files) {
    const n = typeof f?.path === 'string' ? memberName(f.path) : '';
    if (!safeMemberName(n)) throw new RestoreError(`manifest lists an unsafe path: ${String((f as { path?: unknown })?.path)}`);
    if (typeof f.size !== 'number' || !Number.isSafeInteger(f.size) || f.size < 0) throw new RestoreError(`manifest size for ${n} is not a non-negative integer`);
    declared.set(n, f.size);
  }
  let need = 0;
  for (const m of members) {
    const n = memberName(m.path);
    if (m.kind === 'dir') continue;
    if (m.kind === 'other') throw new RestoreError(`archive member ${n} is not a regular file`);
    if (!safeMemberName(n)) throw new RestoreError(`archive member has an unsafe path: ${m.path}`);
    if (n !== 'manifest.json') {
      if (!declared.has(n)) throw new RestoreError(`archive member not listed in its manifest: ${n}`);
      if (declared.get(n) !== m.size) throw new RestoreError(`manifest size for ${n} is ${declared.get(n)} but the archive holds ${m.size} bytes`);
    }
    need += m.size;
  }
  return need;
}

/** What tar really extracted, checked against the listing restoreNeed vetted, before anything in the stage dir is read: every
 *  entry is a directory or a regular file (lstat, no symlink is followed), every file is a listed member with the listed size
 *  (the last of a repeated path wins, as in tar). Directories pass unlisted: tar creates a member's parents itself, and what
 *  they hold is checked here entry by entry, except at a path restoreBackup moves into place (a directory there, from a dir
 *  member or a listed file below it, swapped the corpus out and then failed mid-restore). Catches any case where the header
 *  walk and the extracting tar read differently. */
export function verifyStaged(stageDir: string, members: ArchiveMember[]): void {
  const sizes = new Map<string, number>();
  for (const m of members) if (m.kind === 'file') sizes.set(memberName(m.path), m.size);
  const walk = (dir: string, rel: string): void => {
    for (const name of readdirSync(dir)) {
      const r = rel ? `${rel}/${name}` : name;
      const st = lstatSync(join(dir, name));
      if (st.isDirectory()) {
        if (RESTORED_FILES.has(r)) throw new RestoreError(`extracted ${r} is a directory, not the file the restore puts in place`);
        walk(join(dir, name), r); continue;
      }
      if (!st.isFile()) throw new RestoreError(`extracted ${r} is not a regular file`);
      if (!sizes.has(r)) throw new RestoreError(`extracted ${r}, which the archive listing does not hold`);
      if (sizes.get(r) !== st.size) throw new RestoreError(`extracted ${r} is ${st.size} bytes, the archive listing says ${sizes.get(r)}`);
    }
  };
  walk(stageDir, '');
}

export async function restoreBackup(archivePath: string, opts: RestoreOptions = {}): Promise<RestoreResult> {
  const startWorker = opts.startWorker ?? true;
  const dataDir = resolveDataDir();
  const configDir = resolveConfigDir();

  // ── Phase A: validate everything BEFORE touching the target ──
  // Staged under the data dir, not os.tmpdir(): the corpus fits there by definition (it is what is being replaced), a /tmp
  // tmpfs need not hold it, and Phase B can then rename the databases into place instead of copying them across file systems.
  mkdirSync(dataDir, { recursive: true });
  const lockPath = join(dataDir, '.vacuum.lock');
  const manifest = await readManifestFromArchive(archivePath);   // throws on a non-archive
  const members = await listArchiveMembers(archivePath);
  const short = roomShortfall(dataDir, restoreNeed(members, manifest));
  if (short) throw new RestoreError(short);
  const tmp = mkdtempSync(join(dataDir, '.cm-restore-stage-'));
  try {
    await extractArchive(archivePath, tmp);
    verifyStaged(tmp, members);
    for (const f of manifest.files) {
      const abs = join(tmp, f.path);
      if (!existsSync(abs)) throw new RestoreError(`archive missing listed file: ${f.path}`);
      if ((await fileSha256(abs)) !== f.sha256) throw new RestoreError(`checksum mismatch: ${f.path}`);
    }

    // Capture target state BEFORE stopping the worker or moving any file.
    const wasNonEmpty = targetIsNonEmpty(dataDir);
    const currentEmbedder = await targetEmbedder(dataDir);

    if (wasNonEmpty && !opts.force) {
      throw new RestoreError(
        'Target already has memories. Re-run with --force to replace them ' +
        '(the existing corpus is moved aside to a recoverable .pre-restore-* dir).',
      );
    }

    // ── Phase B: mutate the target (worker down) ──
    // The vacuum lock is held for the whole swap: the self-heal / auto-update paths skip a start while it is live, and a worker
    // that does start waits for it before opening a database (shared/vacuum-lock.ts). Without it a restart between the stop
    // and the last rename opened half-swapped files. Released before Phase C, which starts the worker itself.
    const lock = acquireVacuumLock(lockPath);
    if (!lock.ok) throw new RestoreError(`${VACUUM_PAUSED_LINE} (pid ${lock.holder.pid} since ${lock.holder.started_at}): wait for it to finish, then re-run the restore.`);
    const sm = getServiceManager();
    const port = Number(process.env.CAPTAIN_MEMO_WORKER_PORT ?? DEFAULT_WORKER_PORT);
    if (startWorker) await stopWorkerForSwap(() => sm.stop(WORKER_SERVICE, { graceful: true, force: true, port }), () => portAnswers(port), port);

    mkdirSync(configDir, { recursive: true });

    // Move current durable files aside (recoverable rollback).
    let preRestoreDir: string | null = null;
    if (wasNonEmpty) {
      preRestoreDir = join(dataDir, `.pre-restore-${backupStamp()}`);
      mkdirSync(preRestoreDir, { recursive: true });
      for (const n of DURABLE_NAMES) moveIfExists(join(dataDir, n), join(preRestoreDir, n));
      if (existsSync(join(dataDir, 'vector-db'))) moveIfExists(join(dataDir, 'vector-db'), join(preRestoreDir, 'vector-db'));
      // Drop stale WAL sidecars of the replaced DBs.
      for (const n of DURABLE_NAMES) for (const s of ['-wal', '-shm']) rmIfExists(join(dataDir, n + s));
    }

    // Copy restored durable DBs into place.
    moveIfExists(join(tmp, 'data', 'meta.sqlite3'), join(dataDir, 'meta.sqlite3'));
    moveIfExists(join(tmp, 'data', 'observations.db'), join(dataDir, 'observations.db'));
    const restoredVec = join(tmp, 'data', 'vector-db', 'embeddings.db');
    const hasVec = existsSync(restoredVec);

    // Preserve the target's existing config + secrets recoverably before we overwrite
    // them — same "always recoverable" guarantee the durable DBs get. These are the
    // exact files the two copyFileSync calls below clobber.
    const oldConfig = join(dataDir, 'config.json');
    const oldWorkerEnv = join(configDir, 'worker.env');
    if (existsSync(oldConfig) || existsSync(oldWorkerEnv)) {
      if (!preRestoreDir) {
        preRestoreDir = join(dataDir, `.pre-restore-${backupStamp()}`);
        mkdirSync(preRestoreDir, { recursive: true });
      }
      moveIfExists(oldConfig, join(preRestoreDir, 'config.json'));
      moveIfExists(oldWorkerEnv, join(preRestoreDir, 'worker.env'));
    }

    // Apply config + secrets.
    if (existsSync(join(tmp, 'config', 'config.json'))) copyFileSync(join(tmp, 'config', 'config.json'), join(dataDir, 'config.json'));
    let workerEnvDest: string | null = null;
    if (existsSync(join(tmp, 'config', 'worker.env'))) {
      copyFileSync(join(tmp, 'config', 'worker.env'), join(configDir, 'worker.env'));
      workerEnvDest = join(configDir, 'worker.env');
    }

    // Vector decision: keep restored vectors only if the target embeds identically.
    let vectorsRebuilt = false;
    let reindexStarted = false;
    const compatible = hasVec && manifest.includes_vectors
      && vectorsCompatible(manifest.embedder, currentEmbedder);
    mkdirSync(join(dataDir, 'vector-db'), { recursive: true });
    if (compatible && !opts.reindex) {
      moveIfExists(restoredVec, join(dataDir, 'vector-db', 'embeddings.db'));
    } else {
      // Drop any stale vectors → they are rebuilt from chunk text + observations.
      rmIfExists(join(dataDir, 'vector-db', 'embeddings.db'));
      vectorsRebuilt = true;
    }

    releaseVacuumLock(lockPath);   // the swap is done: the worker may open the databases now

    // ── Phase C: bring the worker back; rebuild vectors if needed ──
    if (startWorker) {
      await sm.start(WORKER_SERVICE);
      if (vectorsRebuilt) {
        try { await workerPost('/reindex', { channel: 'all', force: true }); reindexStarted = true; }
        catch (e) { reindexStarted = e instanceof WorkerCallError && e.kind === 'unconfirmed'; }   // unconfirmed = still running
      }
    }

    return {
      restored: manifest,
      vectorsRebuilt,
      reindexStarted,
      preRestoreDir,
      workerEnvDest,
      counts: {
        chunks: countRows(join(dataDir, 'meta.sqlite3'), 'SELECT count(*) AS n FROM chunks'),
        observations: countRows(join(dataDir, 'observations.db'), 'SELECT count(*) AS n FROM observations'),
      },
    };
  } finally {
    releaseVacuumLock(lockPath);   // a throw mid-swap (no-op after the release above, or when another process holds it)
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}

function moveIfExists(from: string, to: string): void {
  if (!existsSync(from)) return;
  mkdirSync(join(to, '..'), { recursive: true });
  try {
    renameSync(from, to);
  } catch (err: unknown) {
    // EXDEV: cross-device link — fall back to copy + unlink
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    copyAndRemove(from, to);
  }
}

function copyAndRemove(from: string, to: string): void {
  if (statSync(from).isDirectory()) {
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(from)) {
      copyAndRemove(join(from, entry), join(to, entry));
    }
  } else {
    copyFileSync(from, to);
  }
  rmSync(from, { recursive: true, force: true });
}

function rmIfExists(p: string): void { if (existsSync(p)) { try { rmSync(p, { recursive: true, force: true }); } catch { /* best-effort */ } } }
