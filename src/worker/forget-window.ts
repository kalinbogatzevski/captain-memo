// FORGET BY TIME WINDOW: the limits a window must meet, shared by the worker (which enforces them) and the CLI (which
// builds the window). The window is in epoch seconds and covers EVENT time: when the turn happened, not when it was stored.

/** How far back a window may reach. A wider wipe is a job for deleting the data directory, not for one command. */
export const FORGET_MAX_WINDOW_SEC = 7 * 86_400;
/** How far past "now" the end of a window may sit: the CLI's clock and the worker's differ by a moment. */
export const FORGET_FUTURE_SLACK_SEC = 300;

/** Why a window is refused, or null when it is fine. */
export function forgetWindowError(since: number, until: number, nowEpoch: number = Math.floor(Date.now() / 1000)): string | null {
  if (!(since < until)) return 'the window is empty: it must start before it ends';
  if (since > nowEpoch) return 'the window starts in the future';
  if (until > nowEpoch + FORGET_FUTURE_SLACK_SEC) return 'the window ends in the future';
  if (nowEpoch - since > FORGET_MAX_WINDOW_SEC) return 'a window reaches back 7 days at most';
  return null;
}

export interface ForgetCounts {
  observations: number;   // observation rows (themes not counted)
  themes: number;         // themes built from them, which go with them
  queued: number;         // queued turns that still held raw text
}

/** The meta kv key holding the observation ids whose index documents are still to be dropped (worker/index.ts). */
export const FORGET_KV = 'forget_pending_ids';
interface KvPort { getKv(key: string): string | null; setKv(key: string, value: string): void; deleteKv(key: string): void }
/** The pending ids. A getKv that throws (DB busy, locked) PROPAGATES: it is not an empty list, and treating it as one made the
 *  next write replace the pending ids with the new ones only, or the cleanup delete the key. Only unreadable JSON is empty. */
export function readForgetPending(kv: Pick<KvPort, 'getKv'>): number[] {
  const raw = kv.getKv(FORGET_KV);
  if (raw === null) return [];
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v.filter((n): n is number => typeof n === 'number') : []; } catch { return []; }
}
/** Add `ids` to the pending list. Throws, writing nothing, when the list cannot be read. */
export function queueForgetIds(kv: Pick<KvPort, 'getKv' | 'setKv'>, ids: number[]): void {
  kv.setKv(FORGET_KV, JSON.stringify([...new Set([...readForgetPending(kv), ...ids])]));
}
/** Delete the key once a SUCCESSFUL read finds nothing pending. True when it is gone. */
export function clearForgetPendingIfEmpty(kv: KvPort): boolean {
  if (readForgetPending(kv).length > 0) return false;
  kv.deleteKv(FORGET_KV);
  return true;
}
