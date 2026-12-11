---
name: doctor
description: Health probe across the worker, embedder, summarizer, queue, vector index, schema, cross-AI wiring and plugin install (cache and live versions). Use when the user types /captain-memo:doctor or when something seems wrong.
---

# Captain Memo — doctor (health probe)

When invoked, run a comprehensive health check and report PASS/WARN/FAIL for each component, with one-line remediation hints when something's not green.

## What to do

The CLI has the canonical implementation. Just shell out:

```bash
captain-memo doctor
```

…and pass the output back to the user verbatim (it's already nicely formatted with colour and remediation hints).

If `captain-memo` isn't on PATH, fall back to the shim the installer wrote:

```bash
~/.local/bin/captain-memo doctor    # user install; /usr/local/bin/captain-memo in --system mode
```

…or run `bun ./bin/captain-memo doctor` from the checkout — its path is the `installLocation` of `captain-memo` in `~/.claude/plugins/known_marketplaces.json`.

## On error

If `captain-memo` is not found anywhere (not on PATH, no shim, no checkout in `known_marketplaces.json`), Captain Memo is not installed on this machine: only the plugin is. Say so, and point the user at `/captain-memo:setup`, which installs it when they ask.

If even the CLI invocation fails, that's a sign something is broken at the install layer. Suggest:

```bash
claude plugin list
```

…and look at the worker's service. On Linux: `systemctl --user list-units 'captain-memo-*'` (a `--system` install: without `--user`). On macOS: `launchctl print gui/$(id -u)/com.captainmemo.worker`. On Windows (PowerShell): `Get-ScheduledTask -TaskName 'captain-memo-worker'`. That shows whether the install ever happened; run `captain-memo install` if not.
