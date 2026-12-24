// src/shared/worker-auth.ts — the worker's local HTTP API is authenticated with a per-install secret (#229).
//
// The worker binds 127.0.0.1 only, but loopback is not the owner: any process on the host that can reach the
// port (another local user, a sandboxed tool that keeps the host network) could POST /homework/add or
// /worknote/set with plain curl. Every legitimate caller runs as the owner and reads the secret from
// CONFIG_DIR/worker.token (0600, owner-only ACL on Windows).
//
// Kept OUT of worker.env on purpose: loadWorkerEnv copies worker.env into process.env, and from there it is
// inherited by every child the worker spawns.
//
// Two modes. Every in-repo caller (hooks, MCP server, CLI, service managers, statusline) has sent the token
// since 0.52.0, so enforce is the default:
//   enforce (default): a missing or WRONG token is refused; refused tokenless calls are counted per route, logged once
//                      an hour per route, and shown in /stats and `captain-memo doctor` with how to fix the caller.
//   warn             : the escape hatch (CAPTAIN_MEMO_WORKER_AUTH=warn in worker.env): a wrong token is still refused, a
//                      MISSING token is served, counted and logged the same way.
// Whatever the mode, GET /health is always open (every liveness probe and the hooks' fail-open check need it),
// and a route in alwaysEnforced() never accepts a missing token: no released client calls it tokenless.
//
// BROWSERS. A web page can POST to 127.0.0.1 without reading the answer: a "simple" request (text/plain, form or no
// body) needs no CORS preflight. Whatever the mode, the gate refuses any request carrying an Origin header (browsers
// send one on every cross-site fetch, form POST and WebSocket; no local client does), and any POST that is not
// application/json (a JSON POST from a page needs a preflight, which carries Origin).
import { randomBytes, timingSafeEqual } from 'crypto';
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { CONFIG_DIR, exemptWorkerFromProxy } from './paths.ts';
import { lockWorkerEnvFile } from './worker-env.ts';

export const WORKER_TOKEN_HEADER = 'x-captain-memo-worker-token';
export const WORKER_TOKEN_PATH = join(CONFIG_DIR, 'worker.token');

/** Create the secret if it does not exist yet (atomic: the first of several racing workers wins, the rest read
 *  it), tighten a file that is readable by others, and return it. Throws when it can neither create nor read it. */
export function ensureWorkerToken(path: string = WORKER_TOKEN_PATH): string {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(path, randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 });
    if (process.platform === 'win32') lockWorkerEnvFile(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    if (process.platform !== 'win32' && (statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
  }
  const t = readFileSync(path, 'utf8').trim();
  if (!t) throw new Error(`${path} is empty`);
  return t;
}

/** The secret as a client reads it, or null when the file is missing or unreadable. Read on every call (a few
 *  microseconds): a long-lived MCP server that started before the worker created it picks it up on its next call. */
export function readWorkerToken(path: string = WORKER_TOKEN_PATH): string | null {
  try { return readFileSync(path, 'utf8').trim() || null; } catch { return null; }
}

/** The header every local caller sends; {} when there is no secret to send (the worker then decides). */
export function workerAuthHeaders(path: string = WORKER_TOKEN_PATH): Record<string, string> {
  exemptWorkerFromProxy();   // every request that carries the token gets its headers here, so none of them leaves through a proxy
  const t = readWorkerToken(path);
  return t ? { [WORKER_TOKEN_HEADER]: t } : {};
}

export type WorkerAuthMode = 'warn' | 'enforce';

/** Only an explicit `warn` loosens it: a typo must not leave the API open. */
export function workerAuthMode(env: Record<string, string | undefined> = process.env): WorkerAuthMode {
  return env.CAPTAIN_MEMO_WORKER_AUTH?.trim().toLowerCase() === 'warn' ? 'warn' : 'enforce';
}

/** Routes that never accept a missing token, whatever the mode: internal routes (`/_…`), which no client calls
 *  over HTTP, and any route added after this release that no old client calls. */
export function alwaysEnforced(pathname: string): boolean {
  return pathname.includes('/_');
}

export interface TokenlessRow { count: number; last_at: number }

export interface WorkerAuthGate {
  /** null = let the request through; a Response = the refusal to send. */
  check(req: Request): Response | null;
  /** Tokenless requests since boot, by "METHOD /path": served (warn mode) and refused (enforce, or an alwaysEnforced route). */
  report(): { mode: WorkerAuthMode; armed: boolean; tokenless: Record<string, TokenlessRow>; refused: Record<string, TokenlessRow> };
}

const isJson = (req: Request): boolean =>
  (req.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase() === 'application/json';

const LOG_EVERY_MS = 3_600_000;
/** The route key is the caller's method and path: any local process (or a page's no-cors GET, which carries no
 *  Origin) picks it. Past this many routes, new ones count under one `other` row, so a flood of distinct paths can
 *  neither grow the maps without end nor write one log line per path; a key is cut to KEY_MAX characters. */
const MAX_ROUTES = 64;
/** Every local client calls http://127.0.0.1:<port> (workerBaseUrl), older ones localhost (an ssh -L tunnel keeps that Host too). A page on a
 *  DNS-rebound name reaches the loopback port same-origin, so its GET carries no Origin and it can read the answer;
 *  only its Host header gives it away. Matters for tokenless calls in warn mode only: enforce needs the token. */
const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const KEY_MAX = 200;

export function makeWorkerAuthGate(o: {
  token: string | null; mode: WorkerAuthMode; tokenPath?: string;
  log?: (line: string) => void; now?: () => number;
}): WorkerAuthGate {
  const path = o.tokenPath ?? WORKER_TOKEN_PATH;
  const log = o.log ?? ((l: string) => console.warn(l));
  const now = o.now ?? Date.now;
  const expected = o.token ? Buffer.from(o.token) : null;
  type Row = TokenlessRow & { logged_at: number };
  const tokenless = new Map<string, Row>();
  const refusedTokenless = new Map<string, Row>();
  /** Count a tokenless call under its route; true when its once-an-hour log line is due. */
  const bump = (m: Map<string, Row>, key: string): boolean => {
    if (!m.has(key) && m.size >= MAX_ROUTES) key = 'other';
    const t = now();
    const row = m.get(key) ?? { count: 0, last_at: 0, logged_at: -Infinity };
    row.count++; row.last_at = t;
    m.set(key, row);
    if (t - row.logged_at < LOG_EVERY_MS) return false;
    row.logged_at = t;
    return true;
  };
  const rows = (m: Map<string, Row>): Record<string, TokenlessRow> =>
    Object.fromEntries([...m].map(([k, v]) => [k, { count: v.count, last_at: v.last_at }]));

  const refuse = (status: number, error: string, detail: string) => Response.json({ error, detail }, { status });
  const notJson = (req: Request): Response | null => req.method === 'POST' && !isJson(req)
    ? refuse(415, 'worker_json_required', 'the worker accepts a POST only with Content-Type: application/json')
    : null;

  return {
    check(req) {
      if (req.headers.has('origin')) {
        return refuse(403, 'worker_origin_refused', 'the worker API serves local tools only; a request with an Origin header comes from a web page');
      }
      const { pathname } = new URL(req.url);
      if (req.method === 'GET' && pathname === '/health') return null;
      const sent = req.headers.get(WORKER_TOKEN_HEADER);
      if (sent !== null) {
        if (!expected) return refuse(503, 'worker_token_unavailable', `the worker has no token (${path} could not be created or read); see its log`);
        const got = Buffer.from(sent.trim());
        if (got.length === expected.length && timingSafeEqual(got, expected)) return notJson(req);
        return refuse(401, 'worker_auth_failed', `wrong worker token. Callers read it from ${path}; it changes only when that file is deleted and the worker restarts, so restart this session or tool.`);
      }
      const key = `${req.method} ${pathname}`.slice(0, KEY_MAX);
      if (o.mode === 'enforce' || alwaysEnforced(pathname)) {
        if (bump(refusedTokenless, key)) log(`[worker-auth] refused a tokenless ${key}. Its caller does not send the token from ${path}: restart the session or tool that makes it (run \`captain-memo doctor\`).`);
        return refuse(401, 'worker_auth_required', `this request carried no worker token (header ${WORKER_TOKEN_HEADER}, read from ${path}, owner-only). A session started before worker auth sends none: restart it. A machine that reaches this worker through a tunnel needs a copy of that file at the same path.`);
      }
      const host = req.headers.get('host');
      if (host !== null && !LOOPBACK_HOST.test(host)) {
        return refuse(403, 'worker_host_refused', `a tokenless call must name a loopback Host (localhost or 127.0.0.1), not ${host.slice(0, KEY_MAX)}`);
      }
      const bad = notJson(req);
      if (bad) return bad;
      if (bump(tokenless, key)) log(`[worker-auth] served a tokenless ${key} (CAPTAIN_MEMO_WORKER_AUTH=warn). Its caller does not send the token from ${path}: restart the session or tool that makes it, then remove the warn setting once \`captain-memo doctor\` shows none.`);
      return null;
    },
    report() {
      return { mode: o.mode, armed: !!expected, tokenless: rows(tokenless), refused: rows(refusedTokenless) };
    },
  };
}

/** The single-process listener answers /stats from the engine, which knows nothing of the gate: add its report
 *  on the way out, as threaded main does, so `captain-memo doctor` sees tokenless callers on either path. */
export async function withAuthReport(req: Request, res: Response, gate: WorkerAuthGate): Promise<Response> {
  if (req.method !== 'GET' || new URL(req.url).pathname !== '/stats' || !res.ok) return res;
  try {
    const body = await res.clone().json() as Record<string, unknown>;
    return Response.json({ ...body, worker_auth: gate.report() }, { status: res.status });
  } catch { return res; }
}

/** Boot helper for both serve paths: the secret (or null with the reason logged) + the gate. */
export function bootWorkerAuthGate(env: Record<string, string | undefined> = process.env): WorkerAuthGate {
  let token: string | null = null;
  try { token = ensureWorkerToken(); }
  catch (e) { console.error(`[worker-auth] could not create or read ${WORKER_TOKEN_PATH}: ${(e as Error).message}. Callers that send a token get 503; tokenless calls follow the mode.`); }
  return makeWorkerAuthGate({ token, mode: workerAuthMode(env) });
}
