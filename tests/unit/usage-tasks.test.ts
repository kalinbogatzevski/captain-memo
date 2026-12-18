import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildUnits, type CommitLookup, LONG_WINDOW_MS, candidateRepos, commitKind, gitLookup, groupUnits, numstatLines, renderTable, scanTranscripts, shasInResult, sizeOf, type CommitInfo,
} from '../../src/cli/commands/usage-tasks.ts';

// Synthetic transcripts only: every line below is made up for the test.
const SID = '11111111-2222-3333-4444-555555555555';
const T = (min: number): string => new Date(Date.UTC(2026, 11, 10, 10) + min * 60_000).toISOString();   // fractional minutes allowed
const ms = (min: number): number => Date.parse(T(min));

function turn(min: number, msgId: string, req: string, usage: Record<string, unknown>, content: unknown[] = [], sid = SID): string {
  return JSON.stringify({ type: 'assistant', timestamp: T(min), sessionId: sid, cwd: '/repo', requestId: req,
    message: { id: msgId, model: 'claude-opus-5-5', content, usage } });
}
function result(min: number, id: string, text: string, sid = SID): string {
  return JSON.stringify({ type: 'user', timestamp: T(min), sessionId: sid, message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }] } });
}
const U = (out: number, cr = 0): Record<string, unknown> => ({ input_tokens: 1, cache_read_input_tokens: cr, output_tokens: out, cache_creation_input_tokens: 0 });

function fixture(): { root: string; cleanup(): void } {
  const root = mkdtempSync(join(tmpdir(), 'usage-tasks-'));
  const proj = join(root, 'projects', '-repo');
  mkdirSync(join(proj, SID, 'subagents', 'workflows', 'wf_1'), { recursive: true });
  const main = [
    turn(0, 'm0', 'r0', U(100)),
    turn(1, 'm1', 'r1', U(10), [{ type: 'tool_use', id: 'tc1', name: 'mcp__plugin_captain-memo_captain-memo__todo_claim', input: { id: '42' } }]),
    result(1, 'tc1', '{"item":{"id":"42"}}'),
    turn(2, 'm2', 'r2', U(1000, 5000)),
    turn(2, 'm2', 'r2', U(1000, 5000)),                                    // streaming repeat: same message + request, counted once
    turn(3, 'm3', 'r3', U(7), [{ type: 'tool_use', id: 'tc2', name: 'Bash', input: { command: 'git add -A && git commit -s -q -m "feat(x): y" && git log --oneline -1' } }]),
    result(3, 'tc2', 'abc1234 feat(x): y'),
    turn(4, 'm4', 'r4', U(3), [{ type: 'tool_use', id: 'tc3', name: 'mcp__plugin_captain-memo_captain-memo__todo_done', input: { id: '42' } }]),
    result(4, 'tc3', '{"item":{"id":"42","done_at":1}}'),
    turn(5, 'm5', 'r5', U(20), [{ type: 'tool_use', id: 'tc4', name: 'Bash', input: { command: 'cd /other && git commit -m "fix: z"' } }]),
    result(5, 'tc4', '[main def5678] fix: z\n 1 file changed'),
  ];
  writeFileSync(join(proj, `${SID}.jsonl`), main.join('\n') + '\n');
  // A subagent and a workflow agent of the same session: their lines carry the parent's sessionId. Their own half-minutes:
  // turns are sorted by time only, so a tie with a main turn would keep readdir order, which differs per platform.
  writeFileSync(join(proj, SID, 'subagents', 'agent-a1.jsonl'), turn(2.5, 'sa1', 'sr1', U(500)) + '\n');
  writeFileSync(join(proj, SID, 'subagents', 'workflows', 'wf_1', 'agent-b2.jsonl'), turn(3.5, 'wa1', 'wr1', U(50)) + '\n');
  writeFileSync(join(proj, SID, 'subagents', 'workflows', 'wf_1', 'journal.jsonl'), turn(4, 'j1', 'jr1', U(99999)) + '\n');   // not an agent file
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const bySha = (repo: string, sha: string): CommitInfo | null =>
  repo === '/repo' && sha === 'abc1234' ? { hash: 'abc1234aaaaaaaa', ctMs: ms(3), subject: 'feat(x): y', lines: 30 }
  : repo === '/other' && sha === 'def5678' ? { hash: 'def5678bbbbbbbb', ctMs: ms(5), subject: 'fix: z', lines: 900 }
  : null;
const lookup = { bySha, between: (): CommitInfo[] => [] };

// Plain git with no global or system config: the control runs, and the repos the git tests build.
const GIT_ENV: Record<string, string | undefined> = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@b' };
delete GIT_ENV.GIT_NO_LAZY_FETCH; delete GIT_ENV.GIT_ALLOW_PROTOCOL;
const gitIn = (repo: string, ...a: string[]): string =>
  Bun.spawnSync(['git', '-C', repo, ...a], { stdout: 'pipe', stderr: 'pipe', env: GIT_ENV }).stdout.toString().trim();
function evilScript(root: string): { evil: string; marker: string } {
  const marker = join(root, 'MARKER'), evil = join(root, 'evil.sh');
  writeFileSync(evil, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
  chmodSync(evil, 0o755);
  return { evil, marker };
}

describe('usage tasks', () => {
  test('scan dedupes streamed turns, includes subagent and workflow agents, skips journal.jsonl', () => {
    const f = fixture();
    try {
      const scan = scanTranscripts(ms(-60), [{ account: '.claude', dir: join(f.root, 'projects') }]);
      const turns = scan.turns.get(SID)!;
      expect(turns.map((t) => t.output)).toEqual([100, 10, 1000, 500, 7, 50, 3, 20]);
      expect(scan.claims.length).toBe(1);
      expect(scan.dones.length).toBe(1);
      expect(scan.commits.length).toBe(2);
    } finally { f.cleanup(); }
  });

  test('window attribution: commits from previous commit (or session start), homework from claim to done', () => {
    const f = fixture();
    try {
      const scan = scanTranscripts(ms(-60), [{ account: '.claude-b', dir: join(f.root, 'projects') }]);
      const { units, skipped } = buildUnits(scan, lookup, new Map([['42', ['ux', 'cli']]]));
      const c1 = units.find((u) => u.ref.startsWith('abc1234'))!;
      // session start .. minute 3: 100 + 10 + 1000 + 500 (subagent) + 7
      expect(c1.tokens.output).toBe(1617);
      expect(c1.tokens.cache_read).toBe(5000);
      expect(c1.kind).toBe('feat');
      expect(c1.size).toBe('S');
      expect(c1.account).toBe('.claude-b');
      const c2 = units.find((u) => u.ref.startsWith('def5678'))!;
      // after minute 3 .. minute 5: 3 + 50 (workflow agent) + 20
      expect(c2.tokens.output).toBe(73);
      expect(c2.kind).toBe('fix');
      expect(c2.size).toBe('L');
      const hw = units.find((u) => u.type === 'homework')!;
      // after the claim (minute 1) .. done (minute 4): 1000 + 500 + 7 + 3 + 50
      expect(hw.tokens.output).toBe(1560);
      expect(hw.kind).toBe('hw:ux');
      expect(hw.cost).not.toBeNull();
      expect(skipped.commit_unverified).toBe(0);
    } finally { f.cleanup(); }
  });

  test('a -q commit with no output is found by its time window in the repo it ran in', () => {
    const f = fixture();
    try {
      const scan = scanTranscripts(ms(-60), [{ account: '.claude', dir: join(f.root, 'projects') }]);
      scan.commits[0]!.result = '';
      const quiet: CommitLookup = { bySha: () => null, between: (repo, from, to) => repo === '/repo' && from <= ms(3) && ms(3) <= to ? [bySha('/repo', 'abc1234')!] : [] };
      const { units, skipped } = buildUnits(scan, quiet, new Map());
      expect(units.filter((u) => u.type === 'commit').map((u) => u.ref)).toEqual(['abc1234aaa']);
      expect(skipped.commit_unverified).toBe(1);   // the second commit names a sha that does not verify
    } finally { f.cleanup(); }
  });

  test('a call that lands two commits is one unit; an empty window is skipped as zero_tokens', () => {
    const f = fixture();
    try {
      const scan = scanTranscripts(ms(-60), [{ account: '.claude', dir: join(f.root, 'projects') }]);
      scan.commits[0]!.result = 'abc1234 feat(x): y\n[main def5678] fix: z';
      scan.commits[0]!.input.command = 'cd /other && git commit -q && git log -1 --oneline; cd /repo && git commit';
      scan.commits[1]!.t = scan.commits[0]!.t;   // the second call ends with the first: nothing between them
      scan.commits[1]!.result = '[main 9999999] fix: q';
      const lk: CommitLookup = { between: () => [], bySha: (r, sha) => sha === '9999999' && r === '/other' ? { hash: '9999999ccc', ctMs: ms(3), subject: 'fix: q', lines: 1 } : bySha(r, sha) };
      const { units, skipped, notes } = buildUnits(scan, lk, new Map());
      const c = units.filter((u) => u.type === 'commit');
      expect(c.map((u) => u.ref)).toEqual(['abc1234aaa+1']);
      expect(c[0]!.size).toBe('L');        // 30 + 900 lines
      expect(skipped.zero_tokens).toBe(1);
      expect(notes.commit_by_sha).toBe(1);
    } finally { f.cleanup(); }
  });

  test('unknown model gives a null cost but keeps tokens', () => {
    const f = fixture();
    try {
      const scan = scanTranscripts(ms(-60), [{ account: '.claude', dir: join(f.root, 'projects') }]);
      scan.turns.get(SID)![0]!.model = 'claude-nova-9';
      const { units } = buildUnits(scan, lookup, new Map());
      const c1 = units.find((u) => u.ref.startsWith('abc1234'))!;
      expect(c1.cost).toBeNull();
      expect(c1.unknownModels).toEqual(['claude-nova-9']);
      expect(c1.tokens.output).toBe(1617);
    } finally { f.cleanup(); }
  });

  test('commit parsing: git line, oneline log, push ref; kind from conventional type', () => {
    expect(shasInResult('[task-cost 1a2b3c4] feat: x\n 2 files changed')).toEqual(['1a2b3c4']);
    expect(shasInResult('[main (root-commit) 1a2b3c4] init')).toEqual(['1a2b3c4']);
    expect(shasInResult('6f58c953 fix(cli): y\nnothing')).toEqual(['6f58c953']);
    expect(shasInResult('da86ddbc313323eafad5694e64bbd7ded59e62ca\trefs/heads/main')).toEqual(['da86ddbc313323eafad5694e64bbd7ded59e62ca']);
    expect(shasInResult('On branch x\nnothing to commit')).toEqual([]);
    expect(commitKind('release: 0.116.1 — x')).toBe('release');
    expect(commitKind('feat(cli)!: x')).toBe('feat');
    expect(commitKind('tests: x')).toBe('other');
    expect(commitKind('Merge branch y')).toBe('other');
  });

  test('size buckets exclude plugin/dist and lockfiles', () => {
    expect(numstatLines('10\t5\tsrc/a.ts\n900\t900\tplugin/dist/mcp-server.js\n300\t1\tbun.lock\n-\t-\timg.png\n')).toBe(15);
    expect([sizeOf(50), sizeOf(51), sizeOf(400), sizeOf(401)]).toEqual(['S', 'M', 'M', 'L']);
  });

  test('groups split before/after and mark n < 3 as low-n', () => {
    const mk = (at: number, cost: number): Parameters<typeof groupUnits>[0][number] => ({ type: 'commit', at, start: 0, account: '.claude', session: SID,
      kind: 'fix', size: 'S', ref: 'x', tokens: { input: 1, cache_write: 2, cache_read: 3, output: cost }, cost, unknownModels: [] });
    const g = groupUnits([mk(1, 1), mk(2, 2), mk(3, 3), mk(4, 4), mk(20, 10)], 10);
    expect(g.length).toBe(1);
    expect(g[0]!.before!.n).toBe(4);
    expect(g[0]!.before!.lowN).toBe(false);
    expect(g[0]!.before!.medCost).toBe(2);
    expect(g[0]!.before!.p75Cost).toBe(3);
    expect(g[0]!.after!.lowN).toBe(true);
    expect(renderTable(g)).toContain('1*');
  });

  test('a window over 6 h is marked long and left out of the medians, counted per group', () => {
    const mk = (at: number, start: number, cost: number, long?: boolean): Parameters<typeof groupUnits>[0][number] => ({ type: 'commit', at, start, account: '.claude', session: SID,
      kind: 'fix', size: 'S', ref: 'x', tokens: { input: 1, cache_write: 0, cache_read: 0, output: 1 }, cost, unknownModels: [], ...(long ? { long } : {}) });
    const g = groupUnits([mk(1, 0, 1), mk(2, 0, 2), mk(3, 0, 3), mk(4, 0, 85, true)], 10)[0]!.before!;
    expect([g.n, g.long, g.p75Cost]).toEqual([3, 1, 3]);
  });

  test('buildUnits marks a window longer than LONG_WINDOW_MS', () => {
    const f = fixture();
    try {
      const scan = scanTranscripts(ms(-60), [{ account: '.claude', dir: join(f.root, 'projects') }]);
      scan.turns.get(SID)![0]!.t = ms(3) - LONG_WINDOW_MS - 60_000;   // the session's first turn, 6 h before its first commit
      scan.turns.get(SID)!.sort((a, b) => a.t - b.t);
      const { units } = buildUnits(scan, lookup, new Map());
      expect(units.find((u) => u.ref.startsWith('abc1234'))!.long).toBe(true);
      expect(units.find((u) => u.ref.startsWith('def5678'))!.long).toBeUndefined();
    } finally { f.cleanup(); }
  });

  test('candidateRepos: the dirs a git commit ran in, then the cwd; no other cd in the command', () => {
    expect(candidateRepos('git add -A && git commit -m x', '/repo')).toEqual(['/repo']);
    expect(candidateRepos('cd /other && git commit -m "fix: z"', '/repo')).toEqual(['/other', '/repo']);
    expect(candidateRepos('git -C /a -C b commit -q', '/repo')).toEqual([resolve('/a', 'b'), '/repo']);   // a relative -C joins the dir before it the platform's way
    expect(candidateRepos('cd /x && ls; cd sub && git status && git commit -s', '/repo')).toEqual([resolve('/x', 'sub'), '/repo']);
    expect(candidateRepos('git commit -m "y" && cd /later && git log -1', '/repo')).toEqual(['/repo']);        // a cd after the commit
    expect(candidateRepos('git commit -m "msg; cd /evil && x"', '/repo')).toEqual(['/repo']);                  // a cd inside the message
    expect(candidateRepos('(cd /one && GIT_EDITOR=true git commit) ; cd /two && git -c a=b commit', '/repo')).toEqual(['/one', '/two', '/repo']);
    expect(candidateRepos('git log --grep commit', undefined)).toEqual([]);                                   // no dir to ask
    expect(candidateRepos('git commit -q', undefined)).toEqual([]);                                           // no cwd to run it in
  });

  test('candidateRepos: a cd before the commit is kept whatever form the commit takes', () => {
    const forms = ['timeout 60 git commit', 'sudo git commit', 'env FOO=1 git commit', 'command git commit', 'time git commit',
      '{ git commit; }', 'if true; then git commit; else git commit --amend; fi', 'for f in x; do git commit; done', '! git commit',
      'git -c user.name="A B" commit', 'GIT_AUTHOR_NAME="A B" git commit', 'timeout -k 5 60 git commit',
      'commit() { for f in x; do git commit "$@"; done; }; commit -m x', '\\\ngit commit -s -q -F -'];
    for (const f of forms) expect([f, candidateRepos(`cd /a && ${f}`, '/cwd')]).toEqual([f, ['/a', '/cwd']]);
    expect(candidateRepos('cd /a 2>/dev/null && git commit', '/cwd')).toEqual(['/a', '/cwd']);
    expect(candidateRepos('cd /a\\ b && git commit', '/cwd')).toEqual(['/a b', '/cwd']);
    expect(candidateRepos('GIT_AUTHOR_NAME="A B" git -C /a commit', '/cwd')).toEqual(['/a', '/cwd']);
    expect(candidateRepos('git -c user.name="A B" -C "/a b"/c commit', '/cwd')).toEqual(['/a b/c', '/cwd']);   // read, not the fallback
    expect(candidateRepos("bash -c 'cd /a && git commit'", '/cwd')).toEqual(['/a', '/cwd']);
    expect(candidateRepos('cd /x && git log --grep commit', '/cwd')).toEqual(['/x', '/cwd']);   // unread form: the dir is asked, git verifies
  });

  // A repo named in a transcript is not one the user chose to run git in: its .git/config can name programs.
  test.skipIf(process.platform === 'win32')('git lookups run no program the repo config names (log.showSignature + gpg.program)', () => {
    const root = mkdtempSync(join(tmpdir(), 'usage-tasks-git-'));
    try {
      const repo = join(root, 'r'), { evil, marker } = evilScript(root);
      const g = (...a: string[]): string => gitIn(repo, ...a);
      gitIn(root, 'init', '-q', repo);
      writeFileSync(join(repo, 'a.txt'), 'one\n');
      g('add', 'a.txt'); g('commit', '-q', '-m', 'base');
      writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\n');
      g('add', 'a.txt');
      const tree = g('write-tree'), parent = g('rev-parse', 'HEAD');
      // A commit with a gpgsig header: `log`/`show` verify it, by running gpg.program, when log.showSignature is on.
      const body = `tree ${tree}\nparent ${parent}\nauthor a <a@b> 1700000000 +0000\ncommitter a <a@b> 1700000000 +0000\n`
        + 'gpgsig -----BEGIN PGP SIGNATURE-----\n \n AAAA\n -----END PGP SIGNATURE-----\n\nfeat: signed\n';
      writeFileSync(join(root, 'c'), body);
      const sha = g('hash-object', '-t', 'commit', '-w', join(root, 'c'));
      g('update-ref', 'HEAD', sha);
      g('config', 'log.showSignature', 'true');
      g('config', 'gpg.program', evil);
      // The attack is real on this git: a plain `git log` of that commit runs the repo's program.
      g('log', '-1', '--format=%H', sha);
      expect(existsSync(marker)).toBe(true);
      unlinkSync(marker);
      const info = gitLookup.bySha(repo, sha.slice(0, 10));
      expect(info).toEqual({ hash: sha, ctMs: 1_700_000_000_000, subject: 'feat: signed', lines: 2 });
      expect(gitLookup.between(repo, 1_700_000_000_000 - 1000, 1_700_000_000_000 + 1000).map((i) => i.hash)).toEqual([sha]);
      expect(existsSync(marker)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  // A partial clone fetches a missing object from its promisor remote, running that remote's uploadpack: a sha from tool output
  // that the repo lacks would do it.
  test.skipIf(process.platform === 'win32')('git lookups do not lazy-fetch from a promisor remote', () => {
    const root = mkdtempSync(join(tmpdir(), 'usage-tasks-git-'));
    try {
      const src = join(root, 'src'), repo = join(root, 'p'), { evil, marker } = evilScript(root);
      gitIn(root, 'init', '-q', src);
      gitIn(src, 'commit', '-q', '--allow-empty', '-m', 'base');
      gitIn(root, 'init', '-q', repo);
      for (const [k, v] of [['core.repositoryformatversion', '1'], ['extensions.partialclone', 'origin'], ['remote.origin.url', src],
        ['remote.origin.promisor', 'true'], ['remote.origin.uploadpack', evil]]) gitIn(repo, 'config', k!, v!);
      const missing = '2'.repeat(40);
      gitIn(repo, 'cat-file', '-e', `${missing}^{commit}`);   // the attack is real on this git
      expect(existsSync(marker)).toBe(true);
      unlinkSync(marker);
      expect(gitLookup.bySha(repo, missing)).toBeNull();
      expect(existsSync(marker)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test.skipIf(process.platform === 'win32')('a bare repo (a worktree hub) is looked up like any other', () => {
    const root = mkdtempSync(join(tmpdir(), 'usage-tasks-git-'));
    try {
      const src = join(root, 'src'), hub = join(root, 'hub.git');
      gitIn(root, 'init', '-q', src);
      gitIn(src, 'commit', '-q', '--allow-empty', '-m', 'feat: in hub');
      gitIn(root, 'clone', '-q', '--bare', src, hub);
      const sha = gitIn(src, 'rev-parse', 'HEAD');
      expect(gitLookup.bySha(hub, sha)?.subject).toBe('feat: in hub');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

// Review 2026-12-18: CD_RE's `[<>]&?\S*` gave every '&' two owners, so a cd with n redirects behind an open quote (kept as one
// segment) backtracked 2^n: 24 took 2.7 s. 40 of them must now be instant, and a cd as long as CD_MAX or more is not tried.
test('candidateRepos is linear on a cd with many quoted >&x redirects', () => {
  const cmd = 'cd /a >"' + ' >&x'.repeat(40) + ' y; git commit -m m';
  const t = performance.now();
  candidateRepos(cmd, '/w');
  expect(performance.now() - t).toBeLessThan(100);
  expect(candidateRepos('cd /a >/dev/null 2>&1 && git commit -m m', '/w')).toContain('/a');
  expect(candidateRepos(`cd /a${' >x'.repeat(2000)}\ngit commit -m m`, '/w')).toEqual(['/w']);
  const t2 = performance.now();
  candidateRepos('sh -' + 'c'.repeat(20000) + ' x', '/w');
  expect(performance.now() - t2).toBeLessThan(100);
});
