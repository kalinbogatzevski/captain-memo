// tests/unit/worker-env-mode.test.ts — worker.env holds API keys: owner-only (0600) on Linux and macOS (#1757).
// writeFileSync's mode applies only when it CREATES the file, so a worker.env an older installer left 0644 must be
// tightened on rewrite too. Windows uses its own icacls lock (installWindows) and is not covered here.
import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, statSync, chmodSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { writeWorkerEnv, gatherConfig } from '../../src/cli/commands/install.ts';
import { setWorkerEnvVar, workerEnvBackupPath } from '../../src/shared/worker-env.ts';

const mode = (p: string): number => statSync(p).mode & 0o777;

test.skipIf(process.platform === 'win32')('the installer writes worker.env 0600, and tightens one an older install left 0644', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-env-mode-'));
  try {
    const envFile = join(dir, 'worker.env');
    const cfg = gatherConfig({}, { nonInteractive: true, yes: true, summarizer: 'skip', embedder: 'skip' } as any);
    writeWorkerEnv(cfg, { mode: 'user', envFile } as any);
    expect(mode(envFile)).toBe(0o600);
    chmodSync(envFile, 0o644);                       // what installs before this fix left behind
    writeWorkerEnv(cfg, { mode: 'user', envFile } as any);
    expect(mode(envFile)).toBe(0o600);
    expect(mode(workerEnvBackupPath(envFile))).toBe(0o600);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.skipIf(process.platform === 'win32')('setWorkerEnvVar (reindex --redim) leaves worker.env 0600, created or existing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-env-mode-'));
  try {
    const created = join(dir, 'new', 'worker.env');
    setWorkerEnvVar('CAPTAIN_MEMO_EMBEDDING_DIM', '1024', created);
    expect(mode(created)).toBe(0o600);
    const old = join(dir, 'worker.env');
    writeFileSync(old, 'CAPTAIN_MEMO_EMBEDDER_API_KEY=k\n', { mode: 0o644 });
    setWorkerEnvVar('CAPTAIN_MEMO_EMBEDDING_DIM', '1024', old);
    expect(mode(old)).toBe(0o600);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
