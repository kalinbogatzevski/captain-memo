// The worker-log remedy must name a log that exists on THIS platform: macOS has no journal (launchd writes plain files),
// and a Linux user-mode install lives in the user journal, so a bare `journalctl -u` finds nothing there.
import { test, expect } from 'bun:test';
import { workerLogRemedy } from '../../src/cli/commands/doctor.ts';
import { LOGS_DIR } from '../../src/shared/paths.ts';
import { join } from 'path';

test('macOS points at the launchd log file, not journalctl', () => {
  const r = workerLogRemedy('darwin');
  expect(r).toContain(join(LOGS_DIR, 'captain-memo-worker.err.log'));
  expect(r).not.toContain('journalctl');
});

test('Linux user-mode install reads the user journal, a system install the system one', () => {
  expect(workerLogRemedy('linux', 'user')).toBe('journalctl --user -u captain-memo-worker -n 30 --no-pager');
  expect(workerLogRemedy('linux', null)).toBe('journalctl --user -u captain-memo-worker -n 30 --no-pager');
  expect(workerLogRemedy('linux', 'system')).toBe('journalctl -u captain-memo-worker -n 30 --no-pager');
});
