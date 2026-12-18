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

// #1752: 'none' is how worker.env spells the installer's "skip"; as a flag or from that env it is skip, not an invalid value.
test("parseInstallOptions — summarizer 'none' (flag or env) is skip", () => {
  expect(parseInstallOptions(['--yes', '--summarizer', 'none'], noEnv).summarizer).toBe('skip');
  expect(parseInstallOptions(['--yes'], { CAPTAIN_MEMO_SUMMARIZER_PROVIDER: 'none' } as NodeJS.ProcessEnv).summarizer).toBe('skip');
});

// Review 2026-12-18: --system as root without sudo (`su`, `su -m`, a root login) used to take the worker's User= from $USER;
// it now installs for root, so the worker runs as root. Not refused (root-only hosts always installed as root), but said.
import { rootServiceWarning } from '../../src/cli/commands/install.ts';

test('a system install as root without sudo warns that the worker runs as root; sudo, user mode and non-root do not', () => {
  expect(rootServiceWarning('system', 0, undefined)).toMatch(/worker .*run as root/);
  expect(rootServiceWarning('system', 0, 'root')).toMatch(/run as root/);
  expect(rootServiceWarning('system', 0, 'kalin')).toBeNull();
  expect(rootServiceWarning('user', 0, undefined)).toBeNull();
  expect(rootServiceWarning('system', 1000, undefined)).toBeNull();
});

// Review 2026-12-18 (2): that root worker still took its data dir and PATH from homedir(), i.e. $HOME, which `su -m` keeps from
// the calling user: a root service reading a user-writable home. With a foreign $HOME it is now refused.
import { rootForeignHomeRefusal } from '../../src/cli/commands/install.ts';

test('a system install as root without sudo is refused when $HOME is not root\'s passwd home', () => {
  expect(rootForeignHomeRefusal('system', 0, undefined, '/home/alice', '/root')).toMatch(/refusing .*HOME=\/home\/alice/);
  expect(rootForeignHomeRefusal('system', 0, 'root', '/home/alice', '/root')).toMatch(/refusing/);
  expect(rootForeignHomeRefusal('system', 0, undefined, '/root/', '/root')).toBeNull();
  expect(rootForeignHomeRefusal('system', 0, 'alice', '/home/alice', '/root')).toBeNull();   // sudo: acts for alice
  expect(rootForeignHomeRefusal('user', 0, undefined, '/home/alice', '/root')).toBeNull();
  expect(rootForeignHomeRefusal('system', 1000, undefined, '/home/alice', '/root')).toBeNull();
});
