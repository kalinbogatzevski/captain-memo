// src/shared/install-state.ts — is Captain Memo installed on THIS machine? (#1752)
//
// A plugin installed from Claude Code's plugin directory copies plugin/ only: hooks, skills, the MCP server. No worker,
// no worker.env. Every real install writes a worker.env (install.ts writeWorkerEnv; system mode in /etc/captain-memo),
// so its absence tells "nothing installed here" apart from "installed but the worker is down". The plugin-only setup
// against a REMOTE worker (README "Plugin-only install") has no worker.env either; its tunnelled worker answers on
// localhost, and callers only ask this after the worker failed to answer.
import { existsSync } from 'fs';
import { workerEnvPaths } from './worker-env.ts';

export const SETUP_HINT = "Captain Memo's worker is not installed on this machine, so memory is off. Type /captain-memo:setup to install it, or see https://github.com/kalinbogatzevski/captain-memo#install--pick-a-path";

/** True when any worker.env exists: CONFIG_DIR's (CAPTAIN_MEMO_CONFIG_DIR honoured) or, on Linux, /etc/captain-memo's. */
export function workerInstalled(envPaths: string[] = workerEnvPaths()): boolean {
  return envPaths.some((p) => existsSync(p));
}
