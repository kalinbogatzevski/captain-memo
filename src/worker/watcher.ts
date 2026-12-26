import chokidar, { type FSWatcher } from 'chokidar';
import { existsSync } from 'fs';
import { stat } from 'fs/promises';
import { dirname, join } from 'path';

export type WatcherEvent = 'add' | 'change' | 'unlink';

export interface FileWatcherOptions {
  paths: string[];
  debounceMs?: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onEvent: (type: WatcherEvent, path: string) => any;
}

interface WatchTarget {
  dir: string;
}

/**
 * Resolve a list of paths (which may include glob-like patterns such as
 * `/some/dir/*.md` or `~/.claude/projects/* /memory/*.md`) into concrete
 * { dir } watch targets.
 *
 * chokidar v4 removed glob support, so we expand `*` segments at start time
 * via Bun.Glob, then watch each concrete leaf dir directly. Caveat: dirs
 * created AFTER startup are not watched until the worker restarts.
 */
function resolveTargets(paths: string[]): WatchTarget[] {
  const targets: WatchTarget[] = [];
  for (const rawPath of paths) {
    // Bun.Glob patterns use forward slashes on every platform. `path.join()`
    // produces backslashes on Windows, and leaving them intact makes both the
    // wildcard-segment scan and Bun.Glob parse the pattern incorrectly.
    const p = process.platform === 'win32' ? rawPath.replace(/\\/g, '/') : rawPath;
    const dir = dirname(p);

    // If only the basename has a glob (e.g., "/some/dir/*.md"), the dirname is
    // already concrete — watch it directly. New files matching the pattern
    // will fire on chokidar's `add` event even if the dir was empty at start.
    if (!dir.includes('*')) {
      targets.push({ dir });
      continue;
    }

    // Otherwise (e.g., "~/.claude/projects/* /memory/*.md"), find the longest
    // non-glob ancestor as the scan root, then ask Bun.Glob to enumerate
    // matches under it. The matches' dirnames are the concrete directories
    // we hand to chokidar.
    const segments = p.split('/');
    const rootSegments: string[] = [];
    const patternSegments: string[] = [];
    for (const seg of segments) {
      if (patternSegments.length > 0 || seg.includes('*')) {
        patternSegments.push(seg);
      } else {
        rootSegments.push(seg);
      }
    }
    const root = rootSegments.join('/') || '/';
    const pattern = patternSegments.join('/');

    const dirs = new Set<string>();
    try {
      const glob = new Bun.Glob(pattern);
      // dot:true — see expandWatchPaths: hidden dirs (.claude/, .github/, .cursor/)
      // hold repo-level memory, and dot:false makes the watcher blind to them.
      for (const rel of glob.scanSync({ cwd: root, dot: true })) {
        dirs.add(dirname(join(root, rel)));
      }
    } catch (err) {
      console.error(`[FileWatcher] glob expansion failed for ${rawPath}:`, err);
      continue;
    }

    if (dirs.size === 0) {
      console.error(
        `[FileWatcher] glob ${rawPath} matched no files at startup — ` +
        `nothing to watch yet (will need a worker restart once files exist)`,
      );
      continue;
    }

    for (const d of dirs) targets.push({ dir: d });
  }
  return targets;
}

/** One stat answers for a burst of watch events: the folder is compared this long after the first of them. */
const CHECK_DELAY_MS = 250;
/** How often a folder that is gone is looked for. Also the least time between closing a watch and opening its next. */
const RETURN_POLL_MS = 1000;

interface WatchedDir {
  dir: string;
  /** null while the folder is gone, or was replaced and waits for its next watch. */
  watcher: FSWatcher | null;
  /** Which folder the watch was opened on; null if there was none at the path. */
  identity: string | null;
  /** Matching files reported and not yet reported gone. */
  files: Set<string>;
  checkTimer: ReturnType<typeof setTimeout> | null;
  /** Ends the wait for the first scan: a watch closed during it never emits 'ready'. */
  scanDone: (() => void) | null;
  attaching: boolean;
}

/** Tells a folder from a later one at the same path. null: no folder there. */
async function dirIdentity(dir: string): Promise<string | null> {
  try {
    const s = await stat(dir, { bigint: true });
    return s.isDirectory() ? `${s.dev}:${s.ino}:${s.birthtimeNs}` : null;
  } catch {
    return null;
  }
}

/**
 * Watches each directory with its own chokidar instance, so that one directory's watch can be closed and opened
 * again without the others reporting every file anew.
 *
 * That is needed when a watched folder is deleted, with or without being created again (Codex does it to each folder
 * of ~/.codex/skills/.system at every start). A watch stays on the folder it was opened on, not on the path. On
 * Windows, Bun's fs.watch then fires 'rename' for the deleted folder about 2,500 times a second until the watch is
 * closed, with no error and no close event, and chokidar reads the folder again for each: a worker held two cores for
 * hours (2026-12-26, Bun 1.4.5). Elsewhere the old watch goes quiet and the new folder is not watched. So after any
 * watch event the folder at the path is compared with the one the watch was opened on; if it is another one or none,
 * the watch is closed and a new one is opened once a folder is there.
 */
export class FileWatcher {
  private dirs: WatchedDir[] = [];
  private returnTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private debounceMs = 500;
  private matchesFilter: (path: string) => boolean = () => false;
  private opts: FileWatcherOptions;

  constructor(opts: FileWatcherOptions) {
    this.opts = opts;
  }

  async start(): Promise<void> {
    this.debounceMs = this.opts.debounceMs ?? 500;
    const targets = resolveTargets(this.opts.paths);

    // An event is ours only when one of the configured patterns matches the file itself. The directories
    // are watched whole, and the old filter pooled every pattern's extension: `AGENTS*.md` gave none,
    // so a host with only such patterns indexed every file in ~/.codex (logs_2.sqlite-wal, models_cache.json).
    const globs = this.opts.paths.map(p => new Bun.Glob(p.replace(/\\/g, '/')));
    this.matchesFilter = (p: string) => {
      const file = p.replace(/\\/g, '/');
      return globs.some(g => g.match(file));
    };

    // Deduplicate dirs
    this.dirs = [...new Set(targets.map(t => t.dir))].map(dir => ({
      dir, watcher: null, identity: null, files: new Set<string>(), checkTimer: null, scanDone: null, attaching: false,
    }));
    await Promise.all(this.dirs.map(entry => this.attach(entry)));
  }

  /** Opens the watch on the folder now at the path and waits for its first scan. */
  private async attach(entry: WatchedDir): Promise<void> {
    entry.identity = await dirIdentity(entry.dir);
    if (this.closed) return;
    const watcher = chokidar.watch(entry.dir, {
      ignoreInitial: false,
      awaitWriteFinish: {
        stabilityThreshold: this.debounceMs,
        pollInterval: 50,
      },
      persistent: true,
      depth: 0,
    });
    entry.watcher = watcher;

    watcher.on('add', path => {
      if (!this.matchesFilter(path)) return;
      entry.files.add(path);
      this.dispatch('add', path);
    });
    watcher.on('change', path => {
      if (this.matchesFilter(path)) this.dispatch('change', path);
    });
    watcher.on('unlink', path => {
      if (!this.matchesFilter(path)) return;
      entry.files.delete(path);
      this.dispatch('unlink', path);
    });
    watcher.on('raw', () => this.scheduleCheck(entry));
    // chokidar reports the lost folder as an error only when another one is already at the path.
    watcher.on('error', () => this.scheduleCheck(entry));

    await new Promise<void>(resolve => {
      entry.scanDone = resolve;
      watcher.once('ready', () => resolve());
    });
  }

  private scheduleCheck(entry: WatchedDir): void {
    if (this.closed || entry.checkTimer) return;
    entry.checkTimer = setTimeout(() => {
      entry.checkTimer = null;
      void this.check(entry);
    }, CHECK_DELAY_MS);
  }

  /** Closes the watch when the folder it was opened on is no longer the one at the path. */
  private async check(entry: WatchedDir): Promise<void> {
    if (this.closed || !entry.watcher) return;
    const now = await dirIdentity(entry.dir);
    const stale = entry.watcher;
    if (this.closed || !stale || now === entry.identity) return;
    entry.watcher = null;
    entry.scanDone?.();
    console.error(`[FileWatcher] ${entry.dir} is not the folder its watch was opened on (deleted, replaced or new): the watch is closed and opens again once a folder is there`);
    await stale.close();
    this.reportVanished(entry);
    this.scheduleReturn();
  }

  /** The closed watch can no longer report these: files it had reported that are not there now. */
  private reportVanished(entry: WatchedDir): void {
    for (const file of [...entry.files]) {
      if (existsSync(file)) continue;
      entry.files.delete(file);
      this.dispatch('unlink', file);
    }
  }

  private scheduleReturn(): void {
    if (this.closed || this.returnTimer) return;
    this.returnTimer = setTimeout(() => {
      this.returnTimer = null;
      void this.watchReturned();
    }, RETURN_POLL_MS);
  }

  /** Opens a watch for each folder that is there again. The new watch reports the files in it as 'add'. */
  private async watchReturned(): Promise<void> {
    for (const entry of this.dirs) {
      if (entry.watcher || entry.attaching) continue;
      entry.attaching = true;
      try {
        if ((await dirIdentity(entry.dir)) === null || this.closed) continue;
        this.reportVanished(entry);
        await this.attach(entry);
      } finally {
        entry.attaching = false;
      }
    }
    if (this.dirs.some(entry => !entry.watcher)) this.scheduleReturn();
  }

  private async dispatch(type: WatcherEvent, path: string): Promise<void> {
    try {
      await this.opts.onEvent(type, path);
    } catch (err) {
      console.error(`[FileWatcher] handler error for ${type} ${path}:`, err);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.returnTimer) clearTimeout(this.returnTimer);
    this.returnTimer = null;
    const open: FSWatcher[] = [];
    for (const entry of this.dirs) {
      if (entry.checkTimer) clearTimeout(entry.checkTimer);
      entry.checkTimer = null;
      if (entry.watcher) open.push(entry.watcher);
      entry.watcher = null;
      entry.scanDone?.();
    }
    this.dirs = [];
    await Promise.all(open.map(w => w.close()));
  }
}
