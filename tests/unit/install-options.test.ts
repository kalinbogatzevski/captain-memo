import { test, expect } from 'bun:test';
import { parseInstallOptions } from '../../src/cli/commands/install.ts';

// Pass an empty env so the host's CAPTAIN_MEMO_* vars can't leak into the result.
const noEnv = {} as NodeJS.ProcessEnv;

test('parseInstallOptions — --no-grant-permissions sets noGrantPermissions', () => {
  expect(parseInstallOptions(['--no-grant-permissions'], noEnv).noGrantPermissions).toBe(true);
});

test('parseInstallOptions — absent flag leaves noGrantPermissions falsy (grant is the default)', () => {
  expect(parseInstallOptions([], noEnv).noGrantPermissions).toBeFalsy();
});

// #1752: /captain-memo:setup runs a headless install with every wizard answer as a flag; the Anthropic key had only the env.
test('parseInstallOptions — --anthropic-key reaches the options; absent, nothing is set', () => {
  expect(parseInstallOptions(['--yes', '--summarizer', 'anthropic', '--anthropic-key', 'sk-ant-x'], noEnv).anthropicKey).toBe('sk-ant-x');
  expect(parseInstallOptions(['--yes'], noEnv).anthropicKey).toBeUndefined();
});
