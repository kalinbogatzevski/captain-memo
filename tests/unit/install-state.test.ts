import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { workerInstalled, SETUP_HINT } from '../../src/shared/install-state.ts';

test('workerInstalled: true when any given worker.env exists, false when none does', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-install-state-'));
  try {
    const env = join(dir, 'worker.env');
    const missing = join(dir, 'nope', 'worker.env');
    expect(workerInstalled([missing])).toBe(false);
    writeFileSync(env, 'CAPTAIN_MEMO_EMBEDDER=skip\n');
    expect(workerInstalled([env])).toBe(true);
    expect(workerInstalled([missing, env])).toBe(true);   // a system-mode install's /etc copy counts as installed
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('workerInstalled: the default reads CAPTAIN_MEMO_CONFIG_DIR (the test preload pins it to an empty scratch dir)', () => {
  const sysEnv = '/etc/captain-memo/worker.env';
  if (require('fs').existsSync(sysEnv)) return;   // a system-mode install on this machine: the default is true by design
  expect(workerInstalled()).toBe(false);
});

test('SETUP_HINT names the setup command and the install section', () => {
  expect(SETUP_HINT).toContain('/captain-memo:setup');
  expect(SETUP_HINT).toContain('https://github.com/kalinbogatzevski/captain-memo#install--pick-a-path');
});
