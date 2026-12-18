// src/shared/platform.ts — tiny cross-platform probes.
//
// This is the "C" half of the B+C design: trivial OS facts that don't warrant a
// full interface live here as plain helpers. The heavy, multi-step divergences
// (service supervision, embedder install) get real interfaces instead — see
// src/services/service-manager and src/services/embedder-installer.
import os from 'os';
import { spawnSync } from 'child_process';

export const isWindows = process.platform === 'win32';
export const isMac = process.platform === 'darwin';
export const isLinux = process.platform === 'linux';

/** Total physical RAM in GiB. */
export function totalMemGb(): number {
  return os.totalmem() / 2 ** 30;
}

/** Logical CPU count. */
export function cpuCount(): number {
  return os.cpus().length;
}

/** Free disk space at `path` in GiB. Best-effort: returns Infinity when the
 *  platform/runtime can't answer, so callers treat it as "skip the check"
 *  rather than failing a hosted install that never touches local disk. */
export async function diskFreeGb(path: string): Promise<number> {
  try {
    const { statfs } = await import('fs');
    return await new Promise<number>((resolve) => {
      // statfs is available in Node ≥18.15 and Bun. bavail/bsize are POSIX-ish
      // but Bun also fills them on Windows.
      (statfs as unknown as (p: string, cb: (e: unknown, s: { bavail: number; bsize: number }) => void) => void)(
        path,
        (err, stats) => {
          if (err || !stats) return resolve(Infinity);
          resolve((stats.bavail * stats.bsize) / 2 ** 30);
        },
      );
    });
  } catch {
    return Infinity;
  }
}

/** Absolute path to the Bun executable to bake into a service definition.
 *  process.execPath is the exact Bun currently running (most reliable for a
 *  Scheduled Task / systemd unit); Bun.which is the PATH fallback. */
export function whichBun(): string {
  const bun = (globalThis as { Bun?: { which?: (cmd: string) => string | null } }).Bun;
  return bun?.which?.('bun') ?? process.execPath;
}

/**
 * Home directory of a named user, without assuming `getent`.
 *
 * `getent` is a glibc tool. macOS has no usable one (there is a shell shim, but it does
 * not answer `passwd`), so `getent passwd $USER` returned empty there and the install
 * wizard resolved every path against "" — reported from the field on macOS 2026-07-28.
 *
 * The subprocess is only ever needed to resolve a DIFFERENT user than the one running
 * (the `sudo` install case, where SUDO_USER names the real owner). For the current user
 * the runtime already knows the answer, so the common path shells out to nothing at all.
 */
export function homeOf(user?: string): string {
  const me = (() => { try { return os.userInfo().username; } catch { return process.env.USER ?? ''; } })();
  if (!user || user === me) return os.homedir();
  // Another user: ask the platform's directory service. With no answer, the conventional layout beats returning an empty
  // string that silently poisons paths (getent absent, LDAP misconfig, a container).
  return passwdHome(user) || (isMac ? `/Users/${user}` : isWindows ? os.homedir() : `/home/${user}`);
}

/** `user`'s home from the directory service (dscl on macOS, getent elsewhere: a name, or a uid), '' when it has none or on
 *  Windows. Never reads the environment: Bun's os.userInfo() and os.homedir() both echo $USER/$HOME. */
export function passwdHome(user: string): string {
  if (isMac) {
    // dscl is the macOS equivalent; output is "NFSHomeDirectory: /Users/name".
    const r = spawnSync('dscl', ['.', '-read', `/Users/${user}`, 'NFSHomeDirectory'], { encoding: 'utf-8' });
    return r.status === 0 ? (r.stdout.split(':')[1] ?? '').trim() : '';
  }
  if (isWindows) return '';
  const r = spawnSync('getent', ['passwd', user], { encoding: 'utf-8' });
  return r.status === 0 ? (r.stdout.split(':')[5] ?? '').trim() : '';
}

/** Every home the directory service lists (getent passwd / dscl), '' entries dropped; [] on Windows. */
export function passwdHomes(): string[] {
  if (isWindows) return [];
  const r = isMac ? spawnSync('dscl', ['.', '-list', '/Users', 'NFSHomeDirectory'], { encoding: 'utf-8' })
    : spawnSync('getent', ['passwd'], { encoding: 'utf-8' });
  if (r.status !== 0) return [];
  return r.stdout.split('\n').map((l) => (isMac ? l.trim().split(/\s+/).slice(1).join(' ') : l.split(':')[5] ?? '').trim()).filter(Boolean);
}

/** Root acting for the user who ran `sudo` (SUDO_USER set and not root). Only then is SUDO_USER trusted. */
export const actsForSudoUser = (uid: number | null, sudoUser: string | undefined): sudoUser is string =>
  uid === 0 && !!sudoUser && sudoUser !== 'root';

/** The account a privileged command acts for, gate and target from one identity: root under sudo -> SUDO_USER; root without
 *  it -> root's own passwd entry, never $USER or $HOME (`su` keeps the caller's, and a root write into that home follows
 *  whatever symlinks its owner planted); anyone else -> their own account. */
export function invokingAccount(
  uid: number | null = typeof process.getuid === 'function' ? process.getuid() : null,
  sudoUser: string | undefined = process.env.SUDO_USER,
): { name: string; home: string } {
  if (actsForSudoUser(uid, sudoUser)) return { name: sudoUser, home: passwdHome(sudoUser) || homeOf(sudoUser) };
  if (uid === 0) return { name: 'root', home: passwdHome(isMac ? 'root' : '0') || (isMac ? '/var/root' : '/root') };
  return { name: os.userInfo().username, home: os.homedir() };
}
