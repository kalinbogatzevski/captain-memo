# Changelog

All notable changes to captain-memo are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/), and the project adheres to
[Semantic Versioning](https://semver.org/) from 1.0.0: a major release names the action it needs from you under
"Upgrade notes", minors add features, patches only fix. Full notes for each release live on the
[GitHub releases page](https://github.com/kalinbogatzevski/captain-memo/releases).

## [Unreleased]

## [1.0.5] — 2026-12-29

A fix for disk use. No action is needed.

### Fixed
- `queue.db` no longer grows with every finished tool event. A finished row now leaves the queue and only its turn is remembered
  (session, prompt number, time), so its space is reused. Before, the row stayed with its text trimmed and the freed bytes could
  not be reused: on one busy captain 0.9 GB of a 1.06 GB file. The space already lost comes back with `captain-memo vacuum`, which
  stops the worker while it runs.

## [1.0.4] — 2026-12-27

Fixes for Windows. No action is needed.

### Fixed
- **Windows: the worker starts without VBScript.** Its Scheduled Task used a small VBScript file to start without a window. Microsoft is
  removing VBScript from Windows, and where it is missing the worker never started. The task now uses a JScript file instead. An
  installed copy changes its own task once the new version has run well for 10 minutes: no restart, no administrator rights, nothing
  to do. A task that runs elevated or was changed by hand is left as it is, and `captain-memo doctor` says what to run.
- **Windows: the installer says when the worker did not start.** It reported success even when the worker had ended at once; now it
  shows the task's result and exits with an error.

## [1.0.3] — 2026-12-26

A fix for Windows, found and written by srvsrv on GitHub. No action is needed.

### Fixed
- Windows: the worker no longer keeps two processor cores busy after a watched folder is deleted. Codex deletes and creates its
  own skill folders each time it starts, which was enough to cause it.
- A watched folder that is deleted and comes back is watched again. Before, later changes in it could go unnoticed until the
  worker restarted.

### Changed
- `bun run test:related` runs far fewer tests for a change inside the worker; CI still runs all of them after each push.

## [1.0.2] — 2026-12-24

A security fix for how the tools on your machine reach the worker. No action is needed.

### Security
- The CLI, the hooks and the MCP server call the worker at `127.0.0.1`, the address it binds, instead of `localhost`, and not
  through `HTTP_PROXY` (needs Bun 1.3.12; with an older Bun and a proxy, set `NO_PROXY=127.0.0.1` yourself).

## [1.0.1] — 2026-12-24

Fixes for two problems reported by srvsrv on GitHub, who also wrote two of the fixes.

### Highlights
- **A busy worker is no longer restarted.** The hooks now tell a blocked worker from a dead one.
- **An expired `claude` login no longer loops**, and summaries leave no transcripts behind.

### Fixed
- The prompt and session-start hooks no longer restart a worker that is only busy: one that takes the connection but
  does not answer gets up to 10 s, a refused connection is still confirmed in about a second (#14).
- `vacuum` and `backup restore` no longer suggest `captain-memo stop` and `start`, which do not exist (#14).
- A malformed summary that mentions a login error or a timeout no longer counts as a broken provider.
- Work-board overrides omit holders whose processes have exited once the grace period has passed.
- `claude-code` summarizer: an expired `claude` login ("Failed to authenticate: …") is now recognised as a dead
  provider, so the worker fails over or stops instead of retrying it on every tick (#13).
- `claude-code` summarizer: `claude -p` runs with `--no-session-persistence`, so a summarize call no longer leaves a
  transcript under `~/.claude/projects/`. One workstation had collected 73,000 of them (11 GB) in 24 days (#13).
- A run of batches that summarize nothing now pauses the queue loop (15 s, doubling to 10 min) whatever the error
  says; `stats` reports it as `consecutive_failures` (#13).

### Changed
- `claude-code` summarizer: each call runs without settings files, hooks, plugins, MCP servers, skills or tools
  (measured for a one-line prompt: 54,922 → 4,743 input tokens, 6.7 → 1.8 s). Set
  `CAPTAIN_MEMO_CLAUDE_CODE_FULL_SESSION=1` if your `claude` only works through its settings file (an
  `apiKeyHelper`, a proxy or gateway under `env`); a login that fails this way is also retried
  with the settings files, still without tools. An older `claude` is called without the flags it does not know, except
  `--tools`: without that one it is not used, and the error says so.
- `hono` is at least 4.13.26 (GHSA-fchq-xxfc-3c5m, low; Captain Memo does not use the affected AWS adapter).

## [1.0.0] — 2026-12-18

The first stable release. Before giving it that number we audited the whole system, from who can reach the worker to
how it deletes, backs up and restores, and fixed what we found.

### Highlights
- **The worker's API needs its token by default.** Browser requests are refused on every route.
- **Safer backup, restore and uninstall.** Restore checks the archive itself, takes the vacuum lock and refuses a
  running worker; uninstall cleans up the other AI tools and, under `sudo`, works on your own data, not root's.
- **A failed update never resets your edits.** An auto-update that does not boot rolls back only a clean checkout
  that is still on the release it installed.
- **Know what your work cost.** `captain-memo usage tasks` shows the tokens and cost of each finished task or landed commit.

### Upgrade notes
- The worker's local HTTP API now requires its token by default (`CAPTAIN_MEMO_WORKER_AUTH=enforce`). Everything
  this package installs already sends it (since 0.52.0). A plugin-only install that talks to a worker on another
  machine needs that worker's `worker.token` copied over, or `CAPTAIN_MEMO_WORKER_AUTH=warn` on that worker; in
  warn mode a tokenless request is served only on a loopback Host. `captain-memo doctor` says which.
- Running sessions keep the old hook bundle until they restart. Nothing is lost.

### Security
- The worker refuses any request with an `Origin` header (403) and a non-JSON POST body (415) on every route, and
  counts refused tokenless callers per route (capped) so doctor can name them.
- `POST /remember` cannot write outside the memory folders: the target folder is confined, and a type or slug with a
  path separator is refused.
- Backup archives are read fail-closed: a malformed tar or pax header, a meta header over 1 MiB, a NUL in a member
  path, or a directory where a restored file belongs is refused before anything is written, and the extracted stage
  is walked again before the swap.
- Uninstall as root: `--purge` deletes only a proven Captain Memo data folder (it, its marker and every folder above
  it owned by root and not writable by others), checked again just before the delete; a user-mode uninstall refuses
  a home that is not the invoking user's. A root `--system` install that would read another user's home is refused.
- `usage tasks` runs git with a 15 s timeout, ignores repo config that could run commands, asks only the folders a
  commit ran in, and its command patterns no longer backtrack.

### Added
- `captain-memo usage tasks`: tokens and cost per closed homework item or landed commit.
- The session banner leads with a milestone line when an update crosses into a new major version.
- `bun run test:related` runs only the tests a change can reach (for contributors).

### Changed
- The last 15% of an account's week stays reserved for you except in the last 24 h before its weekly reset
  (`CAPTAIN_MEMO_ACCOUNT_RESERVE_RELEASE_H`).
- Untracked files no longer block an auto-update.
- Doctor gives Windows Defender exclusion advice only where Defender is the active antivirus.

### Fixed
- An auto-update that fails to boot resets the checkout only when it is still on the release just installed and has
  no local edits; otherwise it leaves it, says why, restarts the old worker and skips that release (#1845).
- `get_full` no longer returns a forgotten observation; the forget cleanup survives a busy or failing database
  without losing ids.
- Restore takes the vacuum lock, checks free space from the archive's real contents, refuses a live worker, and
  backups stage on the data's own disk.
- Uninstall stops the worker on Windows before removing its task, removes Captain Memo from the other AI tools'
  configs (as the invoking user under `sudo`), and `--purge` deletes the invoking user's data folder under `sudo`.
- The worker logs a reader refusal or failure instead of failing silently.
- The README no longer reads as if Captain Memo had no macOS build: it runs natively on macOS; only the optional
  local voyage-4-nano sidecar is Linux and Windows only.

## [0.66.5] — 2026-12-11

### Changed
- The setup plugin's skill is now `/captain-memo-setup:guide`: it explains Captain Memo, what it reads, keeps and sends, and the install choices, from its own text, and hands the user the install guide to run in their own terminal. It no longer fetches the README and runs the install, which the directory's security scan refuses from an organization that is not verified ("loads code or instructions from outside the plugin").

## [0.66.4] — 2026-12-11

### Changed
- The setup plugin's README says where data goes: what the install skill fetches, what Captain Memo reads and keeps on the machine, and which services receive text depending on the setup choices. The directory's data-handling questions point reviewers to it.

## [0.66.3] — 2026-12-11

### Fixed
- The plugin icon carried the image generator's provenance manifest (C2PA), whose bytes the plugin directory's scan read as a download-and-execute shell pattern. The icon is now a plain 512 × 512 PNG with no metadata, 394 KB instead of 1.3 MB.

## [0.66.2] — 2026-12-11

### Added
- `listing/captain-memo-setup`: a setup-only plugin for Claude Code's plugin directory. It holds one skill, `/captain-memo-setup:install`, which walks the user through the README's install, asking before each step that installs software; no code, hooks or MCP server. The directory accepts hooks, local MCP servers and scripts only from verified organizations, so the full plugin keeps installing from GitHub.

## [0.66.1] — 2026-12-11

### Changed
- The plugin and marketplace descriptions no longer name another project; they say what Captain Memo does. This is the text the plugin directory shows.

## [0.66.0] — 2026-12-11

### Changed
- The recall block is shorter (170 → 119 tokens with its tag) and reads its items as leads to check, not as the only allowed source; the `budget-tokens` attribute is gone from its tag. When recall finds nothing and nothing is degraded, nothing is injected at all, instead of a header over an empty body on every prompt.
- Every prompt carries one line with this host's local date, time and UTC offset, so a long-lived session can read due times and pace itself without a shell call.
- The deploy guard's reminder appears only when the server copy could not be checked or matches nothing known. Repeated on every upload, it taught the model to skip it.
- Homework filed with the topic `problem` is listed at session start as a report for the owner, not as work to claim.
- Tool descriptions say what each tool does, in plain sentences. The `project` filter of search_memory, the `since` filter of search_observations and the `channels` of search_all are gone: the worker never applied them, so a caller believed it had filtered.
- The search and doctor skills: doctor shows `captain-memo doctor` as it prints it and adds a next step only for a failure.

## [0.65.0] — 2026-12-11

### Added
- Ready for Claude Code's plugin directory: `plugin/README.md` says what runs, what is stored and what is sent where, `PRIVACY.md` is the privacy policy, and the plugin has an icon.
- `/captain-memo:setup` installs the worker when you ask for it: it checks for Bun and git, asks which embedder and summarizer to use, clones the newest release and runs the installer. It also updates a worker that is older than the plugin.
- A plugin installed without a worker says so: the session banner reads "not installed" and every MCP tool answers with how to install, instead of "worker unreachable". Hooks stop trying to start a service that does not exist and stop logging every refused call.
- `captain-memo install --anthropic-key <key>` for the `anthropic` summarizer.

### Changed
- `CAPTAIN_MEMO_SUMMARIZER_PROVIDER=none` turns the summarizer off: nothing is sent to any provider and session events are not kept. The installer's "skip" writes it; before, "skip" wrote no line and the worker fell back to `claude-oauth` whenever a Claude login was present. Doctor and the banner show it as off, not as an outage.
- When the plugin comes from another marketplace and the worker is older, session start shows "worker vY is older than plugin vX" instead of restarting the worker every session.
- The deploy guard only warns, never blocks, on a machine where nothing is installed and no worker answers.
- The installer does not register a second copy of the plugin when Claude Code already has it from another marketplace.
- A `worker.env` written with the summarizer "skip" before this release has no summarizer line, which the worker read as `claude-oauth` whenever a Claude login was present. The next `captain-memo install` writes `CAPTAIN_MEMO_SUMMARIZER_PROVIDER=none` there, which turns the summarizer off and keeps no session events. To keep summarizing with your Claude login, put `CAPTAIN_MEMO_SUMMARIZER_PROVIDER=claude-oauth` in `worker.env` and run `captain-memo restart`.

### Fixed
- `worker.env` holds API keys and is now owner-only (0600) on Linux and macOS, also when an older install left it 0644; a `--system` install gives it to the user the worker runs as.

## [0.64.0] — 2026-12-10

### Added
- Windows: doctor has a `defender` row that says whether Captain Memo's folders (the data dir in use, Bun's folder, the checkout) are on Microsoft Defender's exclusion list, and always prints the one Administrator `Add-MpPreference -ExclusionPath ...` line that adds them. The list is readable only from an elevated shell (and a policy can hide it from administrators too), so without a visible list the row says it cannot tell, never "not excluded". The installer offers the same, default no. Folders only: never the `bun.exe` process.

### Fixed
- Observation documents are stored under the observation's own project, not the worker's: `documents.project_id` was the worker's project for every observation (ingest and `/reindex`). Rows already stored keep the old value until a forced reindex.
- The agy summarizer and the installer's agy check run with `AGY_CLI_DISABLE_AUTO_UPDATE=1`: agy replaces its own binary in the background, so a run could change under its caller.
- kimi 2.x sessions have their own backfill cutoff: a host that captured kimi 1.x and later gets kimi 2.x no longer summarises every 2.x session newer than the old 1.x cutoff in one burst. The 2.x folder seeds "now" when it first appears; the 1.x cutoff is untouched.

## [0.63.1] — 2026-12-10

### Changed
- The vector index now splits oversized clusters by default (`CAPTAIN_MEMO_IVF_REGROW_RATIO` = 3; `0` turns it off). Measured on an idle box on a copy of a 400k-vector store: it adds 8% to a first build and leaves no cluster past 900 vectors with recall unchanged; on a store that grew without it, search went from 483 ms to 154 ms p50 and was never slower while the split ran. A large existing store splits in the background over a few hours.

### Fixed
- Stopping the worker while a Forget cleanup is running no longer throws "Cannot use a closed database": stop() waits for the cleanup, and what is left resumes at the next start.

## [0.63.0] — 2026-12-08

### Added
- **`captain-memo forget` deletes what this machine recorded in a time window, or one observation.** `forget --last 30m` / `--last 2h` and `forget --today` (since local midnight; at most 7 days back, never in the future), or `forget observation:<doc_id>` with a search hit's id. It shows the counts first and asks, unless `--yes`; `--dry-run` only counts. It removes the observations, the themes built from them, their index documents and vectors, and the queued turns that still hold raw text; what was folded into them and recorded at another time comes back. The AI tools' own transcript files stay. Search stops showing the forgotten rows at once; the index cleanup runs paced after the reply and resumes after a restart. `POST /forget` takes `{since, until, dry_run}` or an `observation:` doc_id beside the memory-file form.

### Fixed
- **The usage scan no longer holds the worker on a large Gemini chat.** A Gemini `.json` of 1 MiB or more is read async and scanned message by message: the longest pause on a 34 MB chat went from 1.6-2.0 s to 73-94 ms. The 30-minute usage poll no longer throws away the 365-day read's cached work (that cost a 4.9-7.5 s re-read every 5 minutes).
- **`extras/statusline` names a Windows account by its folder name** (`.claude-b`) in `rate-limits.json`, not the whole `C:\\Users\\x\\.claude-b` path, so `captain-memo accounts pick` matches it.

## [0.62.2] — 2026-12-06

### Fixed
- The Stop hook's flush now summarizes only its own session's queued observations (`takeBatch(limit, sessionId)`); the worker tick still drains everyone. It used to drain the globally oldest rows, so a Stop could time out on other sessions' backlog. `pendingForSession` (unused) removed.
- `meta.test.ts` uses a private temp dir per run. Comment: Gemini CLI 0.66.0 and Kimi send no prompt id, so their rows group per summary batch.

## [0.62.1] — 2026-12-05

### Fixed

- **Claude Code observations are grouped per prompt again.** Claude Code's hooks send `prompt_id` (a UUID per user prompt) and never `prompt_number` or `turn_id`, and the PostToolUse and PreCompact hooks read only those two, so every Claude Code event was recorded as prompt 0: the summariser grouped a session's tool calls by batch instead of by prompt. They now hash `prompt_id` the way Codex's `turn_id` already was. Rows and observations already stored keep their 0.
- **`captain-memo queue dedupe --apply` no longer deletes unsummarised work.** It now only touches rows a transcript reader enqueued (source `capture:*`). Hook rows (one per tool call, so one prompt's rows share a key) and antigravity's transcript pieces (all numbered 1 by design) are left alone. Before, with every Claude Code row at prompt 0, it would have deleted every pending Claude Code row of a session that already had a finished one.

## [0.62.0] — 2026-12-05

### Changed

- **The vector index no longer keeps its holes.** The worker compacts sparse chunks in the background: one small transaction half a minute after each settled IVF sweep slice (never while the index builds), then, once the file is in `auto_vacuum=INCREMENTAL`, hands up to 1 MiB of freed pages back to the disk, keeping 32 MiB for new vectors. A dense index (70% full or more) searches 24 clusters instead of 16: more recall, and cheaper than 16 on a sparse one. On a copy of a 450k-vector store: 6,905 → 4,453 chunks, the file 3.73 → 2.44 GB after one vacuum, the same ids and distances at the same probe width.
- **`captain-memo vacuum` compacts instead of re-packing.** The same-size re-pack copied every vector twice in one transaction (past 50 min on that store). Now it compacts slice by slice, switches the vector file to `auto_vacuum=INCREMENTAL`, skips the VACUUM (keeping the compaction) when the disk lacks 2.2× the file's live size, and also vacuums `queue.db`. End to end on the copy: about 17 min on a loaded box. Each file's line shows its time.
- **Finished queue rows keep only their dedupe key** (session and prompt number), not the whole tool input and output. `captain-memo vacuum` trims the rows finished before this release: 438 MB → 32 MB on the same store.
- **Every vector-DB connection caps its WAL at 64 MiB** (`journal_size_limit`), so a large transaction or a VACUUM no longer leaves a WAL as large as the file.

### Fixed

- **Nothing starts the worker while a vacuum runs.** `captain-memo vacuum` (also `upgrade`'s vacuum phase) holds `.vacuum.lock` in the data dir, identified by pid and process start time. While it is live, the worker waits in its entrypoint without opening a database, and the SessionStart and UserPromptSubmit self-heal, the watchdog and the auto-update pass skip their restarts and say "memory paused: maintenance (vacuum) running". A killed vacuum stops blocking at once. Before, a prompt during a vacuum restarted the worker, which crash-looped on "database is locked".

## [0.61.0] — 2026-12-05

### Added

- **`extras/statusline`: an example Claude Code status line that writes each account's `rate-limits.json`**, the file `captain-memo accounts pick` reads. Without it every account reads as unknown and the pick is the own account, if it is logged in. Copy it by hand; nothing installs it. Its README has a **Setup** section: `bash` and `jq`, the same `statusLine` in `~/.claude/settings.json` and in `~/.claude-b/settings.json`, the writer block to add to a status line of your own, how to check (`cat ~/.claude-b/rate-limits.json`, `captain-memo doctor`), and the messages shown until it is set up. README, USAGE, CONFIGURATION and the statusline integration page point to it.

### Changed

- **`captain-memo accounts pick` says why an account has no usage figures, and how to fix it.** A reason now reads `no file at ~/.claude-b/rate-limits.json`, `… is unreadable or holds no usage figures` or `figures 2h10m old`. When an account has none, it prints a setup hint after the reasons: only the bundled status line (`extras/statusline`, needs bash and jq) writes the file, it must be the `statusLine` in that account's own `settings.json`, and it writes only while a session of that account is open; the hint gives the script's path and how to check. The session-start note adds one line naming the accounts without figures, and `captain-memo doctor` gains a `claude account usage` row (only with more than one account logged in).

## [0.60.0] — 2026-12-05

### Added

- **`captain-memo accounts pick`: which Claude account a new session should run under.** With more than one account logged in on the machine (`~/.claude`, `~/.claude-b`, …) it prints the account dir with the most room left per hour until its weekly reset, 15% kept back for the owner: score = (100 − 15 − weekly used) / hours to the reset; a 5-hour window above 90% is skipped; figures older than 30 min get a 5-point margin; an account with no figures never beats one with room. Reasons on stderr, exit 3 = no account has room. Reads the `rate-limits.json` the captain-aware status line writes into each account dir; needs no worker. Env: `CAPTAIN_MEMO_ACCOUNT_RESERVE_PCT` (15), `CAPTAIN_MEMO_ACCOUNT_STALE_MARGIN_PCT` (5).
- **Sessions are told at start** (a short note, only when more than one account is logged in) to run it before starting another Claude session on the machine.

## [0.59.1] — 2026-12-05

### Security

- **`cross-spawn` pinned to 7.1.1 or later** (pulled in by `@modelcontextprotocol/sdk`): 7.0.6 carried three Windows advisories, command injection when spawning batch files (GHSA-ghv9-86vm-4v8m, critical), argument injection via backslashes before a double quote (GHSA-m6qr-m48x-3xhh) and command injection for a command that is not a plain program name or path (GHSA-w3gc-668g-rf8f). `bun audit` is clean again.

## [0.59.0] — 2026-12-05

### Added

- **Every Claude account on the host is read.** A second login run as `CLAUDE_CONFIG_DIR=~/.claude-b claude` keeps its sessions and transcripts in its own folder, and the worker (which runs without that variable) read `~/.claude` only, so that account's native-session spend, live sessions and team leads were missing. Now `~/.claude` and each `~/.claude-<name>` holding `.credentials.json` or `.claude.json` are read (a `settings.json` alone does not count, so another tool's folder such as `~/.claude-mem` is never read). A symlinked account is read once. `CAPTAIN_MEMO_TRANSCRIPTS_DIR` still names a single root.
- **`captain-memo doctor` finds a plugin-cache pin held by a session of any account.**

### Fixed

- **The plugin-cache refresh no longer finds `claude` through a relative PATH entry on Windows** (`.\claude.exe`, resolved against the opened project's folder); relative entries are dropped and a relative result refused.

## [0.58.12] — 2026-11-23

### Added

- **The standalone worker reports hook retrieval latency**, so `captain-memo doctor` shows the hook-latency line on a default install, not only in threaded mode.
- **Closed homework keeps a DROPPED marker.** `todo_done(dropped: true)` records that an item was dropped rather than done.

### Changed

- **Native-session usage survives a restart.** The transcript accumulators are persisted, so the first scan after a restart no longer re-reads every transcript (measured on the dev captain: 377.7 s of CPU down to 4.4 s). `/sessions/usage` caps its window at 24 hours.
- **SessionStart runs the automatic update detached** on Linux and macOS, so a slow fetch no longer holds the session start; `install-hooks` writes each event's timeout from the plugin's hooks.json.
- **Every worker call from the CLI and the MCP server is bounded** by the worker's own ceiling for that route, after a 3 s liveness check.
- **`captain-memo top`:** hint bars step down to fit instead of losing [?]help and [q]uit, and cut lines end on a word.
- **IVF: an oversized cluster can be split in place instead of the whole index being rebuilt — off by default.** `CAPTAIN_MEMO_IVF_REGROW_RATIO` now splits the largest cluster holding more than that many times `CAPTAIN_MEMO_IVF_TARGET_PER_CLUSTER` vectors into seeds drawn from its own members, moving its rows straight to them 64 per slice; no row is sent back to the unclustered partition, so search is not scanned flat as it was during the old rebuild (4.8-9.3 s for ~11 h at 279k). The default stays `0` (off): on a copy of a 400,797-vector store splitting takes roughly three to four hours and search ran 0.5-1.1 s meanwhile, against the 1.5 s the memory hook waits. Turn it on (3 was measured) after measuring on an idle box. A restart mid-split resumes it.

### Fixed

- **The plugin-cache refresh starts `claude` by absolute path from the home folder**, never by name from the opened project's folder.
- **Hook text is redacted before it is cut to length**, so a credential that straddled the cut no longer leaves its first characters behind.
- **The MCP HTTP transport refuses request bodies over 1 MiB.**
- **Only the worker's own boot requeues observations left in 'processing'**; a CLI opening the queue no longer does.
- **The embedder loopback check matches a dotted 127.x.x.x address only**, so a host such as `127.example.com` counts as hosted (budget and redaction apply).
- **Summarizer restore clears its skip entry and last error; the Claude OAuth summarizer retries once after a fresh credential read on 401/403; waking from sleep counts as activity** for idle detection.
- **Every finished dedup run logs its row count, and a forced semantic pass always says what it saw.**
- **`/stats` `ivf.assigned` counts rows in a cluster**, not summed hit counts.
- **A cluster of identical vectors is no longer split forever.** Every seed drawn from it is the same point and ties go to the first, so one child took nearly all of it and was picked again each pass, the cluster count growing by empty seeds every time. A split whose largest child keeps 90% of the members now marks that child as not splittable (kept with the split state, cleared when the index is rebuilt), and every seed left empty is removed when a split finishes.

## [0.58.11] — 2026-11-23

### Added

- **`CAPTAIN_MEMO_RECALL_SCOPE=project` keeps automatic recall to the session's project.** The hook now sends its cwd. When enabled, the worker uses it to exclude other projects' observations, Claude per-project memory and repo instruction files under the auto-discovery roots. Scoped recall accepts both folder and repository tags and can recognise older observations by the files they touched. Skills, capabilities, user-global memory, custom-glob files and untagged observations still come through. Recall is corpus-wide by default. Explicit search is always corpus-wide.
- **`CAPTAIN_MEMO_PROJECT_KEY=repo` opts into repository names for new session records.** The default still uses the cwd's folder name for observations, homework and work-board labels. With `repo`, subfolders and linked worktrees share the repository's name, and a session-set `CAPTAIN_MEMO_PROJECT_ID` still wins. Existing records retain their tags. Once you opt in, deduplication and theme clustering treat differing old folder tags and new repository tags as separate projects.
- **Each Claude Code session reports the model and effort of its latest response.** Read from the assistant records the usage scan already parses, so it costs nothing extra. `/sessions/usage` returns them and the `captain-memo top` sessions panel shows them.
- **Codex, opencode and Gemini sessions get session rows too: tokens, model and effort.** Read from each CLI's own store (Codex rollouts, the opencode database, Gemini chats) and counted the way Claude's are: cache reads apart from fresh input, reasoning inside output. Rows only: the native token totals still count Claude Code alone. Gemini records no effort. agy is not read yet (its store is undocumented). `/sessions/usage` and `captain-memo top` show them, with the CLI.

## [0.58.10] — 2026-11-21

### Security

- **Transitive dependencies raised past nine advisories** (`bun audit` is clean again). The overrides' floors are now `hono ^4.13.16`, `@hono/node-server ^2.1.6` and `qs ^6.16.1`; the lockfile resolves hono 4.13.19, @hono/node-server 2.1.11 and qs 6.17.1. The advisories (GHSA-rmxm-3fg6-px4f, GHSA-qv5m-9pm6-hqp3, GHSA-jpvv-r467-5p4w in `@hono/node-server`; GHSA-4m76-xfj5-7975, GHSA-h7mg-cq63-vhpq, GHSA-3gg2-335m-rxc6, GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v in `hono`; GHSA-6pq8-jhm2-2vcw in `qs`) all come in through the MCP SDK. No behaviour change.

### Fixed

- **A finished Codex run no longer holds the work board for hours on Windows.** Codex and Gemini claims carried no process id on Windows, so the board could not tell a finished `codex exec` from a running one: its claim, often declared for the 8-hour maximum, stayed live after the process was gone, and every session that respects the board stopped at it until a person typed an override. The process is now found on Windows too, from one Toolhelp32 snapshot read through `bun:ffi` (about 30 ms, no PowerShell), matching `codex.exe` above the hook or MCP server. The board drops a claim whose process has exited once a minute has passed without a refresh, on every platform. A Gemini claim on Windows still carries no pid: its CLI runs as `node`, and a snapshot has no command lines. Codex claims on Windows now block like they do on Linux while their process runs.
- **The homework `due:` route test no longer depends on a runtime `TZ` change** (test only): Bun 1.4.5 ignores one, so CI got UTC midnight where the test expected Tokyo's. It now expects what the process's own `Date` says is local midnight.

## [0.58.9] — 2026-10-26

### Security

- **zod moves to 4.6.7** (`bun audit` no longer reports GHSA-mrhx-c7xc-m3w5, zod < 4.6.6; nothing in the 3.x line was fixed). The lockfile now has a single zod for the repo and both SDKs that import it. Parsing is unchanged for well-formed input. Known differences: validation error wording changed ("Invalid input: expected string, received undefined" instead of "Required") in the 400 `details` bodies; strings are length-limited in characters (an emoji counts once); integers of 2^53 and above and `Infinity` are rejected where they used to parse. The bundled `plugin/dist/mcp-server.js` grows by about 80 KB (the SDK's embedded zod). The worker and the MCP server load zod when they start, so they need a restart after the update.

### Fixed

- **The vacuum re-pack test closes the database handle it opens**, so the Windows CI job no longer fails with `EBUSY` while removing its temp directory (test only).

## [0.58.8] — 2026-10-26

### Fixed

- **`captain-memo vacuum` now compacts a sparse vector index.** sqlite-vec puts a re-inserted vector into the newest chunk of its cluster and never refills a hole in an older chunk, so cluster moves and re-indexed files left an index sparser and sparser (a store of 328k vectors held 4,944 chunks where 2,863 would do: 1 GB of empty slots no SQL VACUUM can return). When a repack would shed at least 25% of the chunks, vacuum re-lays the index at the same chunk size through the existing copy-out/copy-back, in one transaction (a copy that comes up short rolls back), after checking the disk has 3.5× the packed size free, and prints before/after. A dense index, a file without a vector table and the older chunk-size migration behave as before. The worker must be stopped, as for any vacuum (about 9.5 minutes for 330k vectors); `captain-memo upgrade` runs it too, and `--skip-vacuum` skips it.
- **Dependencies: `body-parser` raised to 2.4.0 and `fast-uri` to 3.1.9** (the audit flagged body-parser 2.3.0 for GHSA-27r3-jxmh-p828, a denial of service on trailing bytes after a compressed request body, and fast-uri 3.1.8 for four URI-parsing advisories; both come in through the MCP SDK). The override floors are `^2.4.0` and `^3.1.9`; no behaviour change.

## [0.58.7] — 2026-10-23

### Fixed

- **`captain-memo --version` and `captain-memo version` print the version.** Both answered "Unknown command"; they now print `captain-memo <version>` without calling the worker, and `help` lists the command.
- **`captain-memo capture backfill` no longer gets a plain 503 in threaded worker mode.** The route had no deadline of its own, so the worker answered 503 after 10 s while the pass carried on. It now gets the same long deadline as `reindex`, and a late answer is reported as unconfirmed (do not start a second one).

## [0.58.6] — 2026-10-23

### Added

- **Mistral Vibe sessions are captured.** Captain Memo now reads the session store of Mistral Vibe 2.26 and newer (`~/.vibe/logs/session/unified/`, or `$VIBE_HOME`) the way it already does for Codex, Gemini, Kimi and OpenCode: each finished turn becomes an observation with your prompt, Vibe's answer and the name plus first 200 characters of each tool call's arguments (tool output and reasoning are never read). On by default; `CAPTAIN_MEMO_CAPTURE_VIBE=0` turns it off and `CAPTAIN_MEMO_CAPTURE_VIBE_DIR` points it at a custom `session_logging.save_dir`. Vibe sessions older than the moment capture first sees the folder are skipped until `captain-memo capture backfill`. Forks, subagents and sessions imported from another tool are not captured yet, and a session whose `CURRENT` pointer file cannot be read is logged once and skipped for that tick. Written from the Vibe 2.26.1 and 3.0.1 sources and from listings of real stores on Linux and Windows; it needs a restart of the worker.

### Fixed

- **Captured text and hook observations are redacted before they are queued.** Everything the worker queues as an observation now has credential-shaped values taken out of its prompt and tool text first: the turns read from Codex, Antigravity, Gemini, Kimi, OpenCode and Vibe transcripts (and any source added later), and the observations posted by hooks (Claude Code's `PostToolUse` and `PreCompact`, and the native Codex, Gemini and Kimi hooks). A token pasted into a prompt, or a command line with a password in it, no longer reaches the summarizer provider or the stored observation: it becomes `[REDACTED...]` and the words around it stay. The transcript readers redact before they cut a long turn to length, so a value the cut would have split no longer leaves its first characters (a hook still cuts at 1 500 characters before it posts, so a value that cut lands inside can still leave its head). Clean text is queued unchanged; the capture log shows how many values were redacted (never the value). Observations already stored or already queued keep their text.
- **`captain-memo capture backfill` no longer runs on top of a capture tick.** It now waits for a running tick instead of starting a second one, so the two can no longer queue the same session twice.
- **Dependency: `ip-address` raised to 10.7.4** (the audit flagged 10.7.2/10.7.3 for GHSA-rxp7-6hxx-x8q5, a quadratic-time IPv6 zone parser; it comes in through the MCP SDK's `express-rate-limit`). The override floor is `^10.7.4`; no behaviour change.

## [0.58.5] — 2026-10-22

### Fixed

- **`captain-memo top` keeps its title row at every terminal size.** 0.88.7 removed the stray line break after the last row, but a dashboard line wider than the terminal (the new `Embed budget` row: 170 cells at 146 columns, 175 at 156, and four more rows at narrower widths) wrapped onto a second row and scrolled the `⚓ CAPTAIN MEMO` title off the top again (seen on Windows Terminal 156x46 and a Linux 146x37 terminal). `top` now cuts every line to the terminal's width (ending in an ellipsis), and the Embed budget row uses a shorter wording when its half of the panel is too narrow. `captain-memo stats` is unchanged.
- **Security: the device-pairing gateway checks the bearer on every request.** A request carrying a known `mcp-session-id` used to skip the check (the bearer was verified only on `initialize`), so a leaked session id was enough and an open session survived `gateway revoke`. Every request must now carry the bearer of the device that opened the session (401 for a missing, unknown or revoked token, 403 for another paired device's), and revoking a device ends its open sessions at once. A client that sends its token only on `initialize` would now get 401 on follow-up requests; the MCP SDK client sends it on every request.

## [0.58.4] — 2026-10-22

### Added

- **Embedding spend is metered per minute and bounded for searches.** Each embedder counts its requests per minute, and `captain-memo stats` shows the hour's interactive spend. Searches, recalls and `remember` duplicate checks have a budget of 500,000 tokens an hour per engine (`CAPTAIN_MEMO_EMBEDDER_INTERACTIVE_BUDGET_TOKENS`, `0` turns it off), counted whether or not the provider answered; a client looping on long queries used to spend without limit because the waste pause only sees requests that got no answer. When an engine uses its hour up, it stops embedding those requests for at least 30 minutes and until its last hour of spend is back under the limit (one burst can keep it off for up to an hour; indexing carries on), and searches answer from keywords. A local embedder (the sidecar, a local Ollama: `localhost`, `127.x`, `[::1]`) bills nothing, so unless you set a number the limit is off there (`stats` says `budget off: local endpoint`); a number you set applies to any endpoint. The block is visible: every search result says so in `degradation_flags` (`embedder=paused:interactive-token-budget:until=...`, also for the waste pause, which used to be silent), `captain-memo stats` prints `Embed budget ... TRIPPED` (or `OVER THE LIMIT ... its next search is refused` once the pause is over and the hour is still full), `doctor` warns, and the worker log gets one line. Worker restart only; MCP clients need no update. (OSS: the `/search/*` and `/skills/recommend` responses had no `degradation_flags` key and still have none until a pause is active.)

### Fixed

- **Opt-in auto-update no longer stalls or cuts the prompt hook (Linux, macOS).** With `CAPTAIN_MEMO_AUTO_UPDATE=1`, a prompt that found an update due ran the whole apply inside the UserPromptSubmit hook, which Claude Code cuts at 30 s (killing everything under it), so a long `bun install` was cut midway and the memory envelope of that prompt could be lost with it. The hook now does only the cheap due-check and starts the update as a detached background process (`UpdateApply`), then exits at once (about +4 ms measured). One update at a time, as before; the child is bounded by a 30 min backstop. Windows keeps the old in-line behaviour. No `hooks.json` change; the plugin bundle `captain-memo-hook.js` is rebuilt; docs corrected (the prompt no longer waits on Linux and macOS).
- **`POST /reindex` is single-flight.** A second reindex started while one runs is refused with HTTP 409 `reindex_running` (start time, channel, force) instead of re-embedding the whole corpus alongside the first; the CLI, `upgrade` and the MCP `reindex` tool say so in one sentence ("a reindex is already running, started HH:MM:SS, wait for it").
- **`captain-memo top` keeps its title row.** The live view wrote a line break after the very last row of every frame; when the frame was as tall as the terminal (or taller, so it is clipped) that scrolled the screen by one and the `⚓ CAPTAIN MEMO` title was missing, showing the `═` rule first (Windows Terminal and Linux). The last row no longer gets a line break. On an 80-column terminal the title line (wordmark, version and live clock) was also wider than the screen and wrapped onto a second row; the clock now shortens to the bare time (`⟳ 10:47:27`) when the date and the interval do not fit, and is left out below about 60 columns; from 82 columns up nothing changes. Very narrow terminals (under about 68 columns) can still lose the title row to other wide rows.

## [0.58.3] — 2026-10-21

### Fixed

- **`bun audit` is clean again.** Five advisories published after the last green run made the audit job fail on an unchanged lockfile: four in the MCP SDK (`@modelcontextprotocol/sdk` 1.31.0: experimental tasks not tied to their session, request-validation memory use, cross-origin redirects in the client transports, bearer audience in the server auth helper) and one in `hono` 4.13.7 (`serveStatic` double-decodes the path). The SDK floor is now `^1.32.0` (locked 1.32.1) and the `hono` override `^4.13.11` (locked 4.13.13); no other package moved and no package was added. Captain Memo uses the SDK's stdio server and its web-standard HTTP transport (the device-pairing gateway inside the worker) only, and none of the affected features (tasks, the bearer helper, the client transports, `serveStatic`), so no behaviour changes. The plugin bundle is rebuilt with the new SDK. A machine that cannot reach the package registry keeps the old SDK in `node_modules` until its next successful `bun install`.

## [0.58.2] — 2026-10-21

### Added

- **`captain-memo connect vibe` now also sets the captain-memo tools to "always"** in `~/.vibe/config.toml` (one
  `[tools.captain-memo_<tool>]` table each: the 22 search, read and memory/todo tools), so Mistral Vibe no longer asks
  for approval on every call. `reindex` still asks. It only appends: a permission you already set (including `ask` or
  `never`) is left as it is, nothing is rewritten when nothing is missing, and the connect report says how many tools
  were set and which still ask. The key spelling is read from Vibe's source; it has not yet been confirmed by clicking
  "approve permanently" once, and a wrong key does nothing (Vibe keeps asking).

### Fixed

- **Codex capture, the skill refresh and discovery now follow `CODEX_HOME`.** When it is set, the worker captures
  Codex sessions from `$CODEX_HOME/sessions` (a directory other than `~/.codex/sessions` keeps its own backfill cutoff
  and starts from the first tick instead of summarising its history; `CAPTAIN_MEMO_CAPTURE_CODEX_DIR` still wins), the
  SessionStart refresh of the captain-memo skill also updates `$CODEX_HOME/skills`, and skills, AGENTS.md, memories
  and plugin manifests are indexed from `$CODEX_HOME` instead of `~/.codex`. Nothing changes when `CODEX_HOME` is
  unset. `captain-memo doctor` shows the directory each captured tool is read from. Needs a worker restart (it reads
  `CODEX_HOME` from worker.env, not your shell).

## [0.58.1] — 2026-10-21

### Fixed

- **`captain-memo connect vibe` no longer adds a second captain-memo MCP block to `~/.vibe/config.toml` after Vibe has
  re-saved the file.** Vibe drops comments when it saves, so the marker comment the check relied on was gone; connect
  now recognises an existing `[[mcp_servers]]` entry named captain-memo and leaves the file byte-for-byte alone. If
  that entry points at a different checkout, the connect output says so and leaves it; if the file already holds
  several, it says that too.
- **The recall counters (`injected_tokens`, `injections`, `memory_share_pct`) no longer double when two clients poll
  `GET /sessions/usage` at once** (two `captain-memo top` windows, for example). Before, two overlapping calls tallied
  the same new audit lines and the total stayed doubled until the worker restarted. Needs a worker restart.
- **Codex's home folder is resolved in one place** (`src/shared/codex-home.ts`) for `connect`, `doctor` and the
  install wizard's Codex login check. One visible difference: a blank (whitespace-only) `CODEX_HOME` no longer makes
  the wizard report a Codex login from `~/.codex`; Codex itself refuses to start on it.
- **`doctor` says when the memory injection is timing out.** `hook retrieval latency` already watched the hook's
  search time; when the median is at or past the hook's timeout it now says "median is above the hook's timeout:
  memory injection is timing out on most prompts" and names a running index build or repair as the usual cause
  (before, it said "within 20% of the deadline").
- **The opt-in auto-update no longer keeps quiet about a check it could not finish.** A newer release refused by the
  dirty-tree/detached-HEAD/fast-forward gate, or one that failed to start and was rolled back, was only logged when
  the check happened on a prompt, and because that check used the hour's slot the next session start said nothing
  either; the prompt hook now leaves the result for the next session start to announce, once.
- **`captain-memo help` lists `capture`**, and a test ties the help list to the dispatch table so it cannot drift
  again.

### Changed

- **The conduct rules a session reads at start (and the `work_active` tool text) no longer date one of the
  maintainer's own incidents** ("Why: 2026-09-30, two sessions in one checkout ..." is now "Why: once, ..."); the rule
  and its reason are unchanged. A test now fails on any date or maintainer name in either text. The plugin bundle is
  rebuilt for it.

### Known

- Claude Code kills a `UserPromptSubmit` command hook at its timeout (30 s by default; measured on Claude Code
  2.1.306), so an opt-in auto-update (`CAPTAIN_MEMO_AUTO_UPDATE=1`) that runs past 30 s on the prompt path is cut off
  midway and that prompt's memory is lost. The plugin does not raise the hook's timeout (a `timeout` key applies to
  every prompt of every user); the fix is a separate update-only hook entry, tracked as homework.

## [0.58.0] — 2026-10-19

### Added

- **`captain-memo connect kimi` now sets up kimi 2.x (kimi-code).** kimi 2.x keeps no `~/.kimi`: its home is
  `$KIMI_CODE_HOME`, else `~/.kimi-code`, and it has no `kimi mcp` command, so `connect` used to fail there and write
  files kimi 2.x never reads. It now merges the MCP server into `<home>/mcp.json` (every other server and key kept as
  they were, an invalid file refused and left untouched), appends the native hooks and one allow rule for
  `mcp__captain-memo__*` to `<home>/config.toml` (our server only: without it kimi 2.x asks before every captain-memo
  tool call; your own deny and ask rules still win), and copies the skill into `<home>/skills`. Skill refresh and
  discovery follow the 2.x home. kimi 1.x setups are unchanged, and a machine with both homes is wired in both.
- **Capture reads kimi 2.x sessions.** Captain Memo reads `<home>/sessions/*/*/agents/main/wire.jsonl` next to the 1.x
  `context.jsonl`, honouring undo and `/clear`, without re-ingesting its own recall. Sub-agent transcripts are not
  captured yet.

### Notes

- Run `captain-memo restart` after updating: capture and skill discovery live in the worker; the plugin bundle is
  rebuilt.
- Built from kimi-code 2.2.0's source and one names-only record listing from a real 2.2.0 machine; not yet run end to
  end against a real kimi 2.x. Unproven: that a hand-written `captain-memo` entry starts, that kimi keeps our hook
  markers when it rewrites `config.toml`, the exact shape of `origin` and of a prompt hook's text in `wire.jsonl`.
- Good to know: a host that ever ran kimi 1.x has an older capture cutoff, so the first tick after updating ingests the
  kimi 2.x sessions since then in one burst; sessions `kimi migrate` copied from 1.x are captured again; connecting
  before `kimi migrate` keeps a user's own 1.x hooks from carrying over (our own block is the same).

## [0.57.13] — 2026-10-19

### Changed

- **The README and `docs/CONFIGURATION.md` now say whose store the clustering and IVF figures were measured on.** The
  143,720-vector store behind the 477 centroids and the 1166 ms median is the author's own working store, not a
  benchmark. No number changed.

### Fixed

- **`captain-memo doctor` and the update notice, when they find a stale Windows PATH command, now also say how to run
  doctor while the command is dead.** A copy left by an install older than 0.44.0, or one naming a checkout that is
  gone, makes `captain-memo <anything>` fail with "Module not found", so `captain-memo doctor` cannot start either. The
  fix line now says `bun src\cli\index.ts doctor` to see the row, then `bun src\cli\index.ts install --yes` from the
  checkout to repair it, and the README's Windows section names the symptom and both commands.

### Notes

- The plugin bundle is rebuilt: the update notice text lives in the hook bundle. `doctor` runs from source and picks the
  new line up at once.
- Unproven here: a real Windows run. The Windows branch is tested through injected paths and bodies.

## [0.57.12] — 2026-10-18

### Added

- **`captain-memo doctor` gets a `codex approvals` row and a `codex home` row, and the worker keeps Codex's tool
  approvals current.** `connect codex` writes the per-tool approvals once, so a tool a release added later
  (`todo_unclaim`, for one) stayed unapproved: Codex prompted for it and `codex exec` rejected the call. The worker now
  appends the missing blocks to Codex's `config.toml` each time it starts, only where `[mcp_servers.captain-memo]` is
  already registered, never creating the file, leaving any block you already have alone. Doctor names the tools that
  still lack an approval and warns when your shell's `CODEX_HOME` differs from `worker.env`'s.
  `CAPTAIN_MEMO_CODEX_APPROVALS=0` turns the refresh off.
- **`captain-memo doctor` flags a stale Windows PATH shim.** Before 0.44.0 install copied `bin\captain-memo.cmd`, which
  only works inside the checkout; a machine that never re-ran install gets "Module not found" from every `captain-memo`
  command. A `cli shim` row (Windows only) warns with the fix, and the session an update announces says it in one line.

### Fixed

- **The install wizard sees an agy login kept in the OS keyring.** On a Linux desktop with a Secret Service, and on
  Windows, agy never writes its token file, so the wizard called agy "not logged in on this machine" and would not
  recommend it. It now asks the keyring once (Linux: a read-only `busctl` query that returns item paths only, no secret
  read and no keyring daemon started; Windows: `cmdkey /list`, names only), only when agy is on PATH and the file is
  missing, bounded at about 6 s. A locked keyring counts as logged in; no answer keeps the old verdict.
- **A Windows worker task that will not register no longer skips the CLI shim.** `schtasks /Create ... Access is denied`
  used to abort the install before the shim, plugin and tool wiring ran. The shim is written regardless, the failure is
  printed last with how to check and fix it (a possible cause named as a possibility only), and the install exits 1.
- **`connect codex` follows `$CODEX_HOME`, and writes nothing when it points at a directory that is not there.**
  Approvals, `hooks.json` and the skill went to `~/.codex` while `codex mcp add` wrote under `$CODEX_HOME`. A missing
  `CODEX_HOME` is now reported as failed with the reason, because codex refuses to start with it.
- **Token totals for a native session no longer double when two scans read its transcript at once** (2x for two scans,
  3x for three).
- **`captain-memo help` lists `queue` and `maintenance` and names every `connect` target** (built from the adapter
  list). **The `todo_add` description says Codex and Gemini sessions see the open homework at start, like Claude Code
  ones. The package description no longer says "Voyage-embedded".**

### Notes

- Run `captain-memo restart` after updating: the Codex approvals refresh and the token-count fix live in the worker, and
  the hook changes need the plugin bundle rebuilt, which this release does.
- Tests run with their data and config dirs pinned to a scratch home, so an exported `CAPTAIN_MEMO_DATA_DIR` /
  `CAPTAIN_MEMO_CONFIG_DIR` can no longer point `bun test` at live state; the cross-AI connect tests remove their
  skill-source temp folders.

## [0.57.11] — 2026-10-15

### Added

- **`captain-memo dedup --refold-blocks [--member ID...] [--json]` lists the pairs an undo marked as never to be folded
  again.** It shows both ids, when each pair was marked and both titles (newest first, ten shown, `--json` prints all). Until
  now only `--allow-refold` touched these marks and it could only delete them, so there was no way to see why a fold was
  not happening. `--member` shows only the marks involving those ids, which are the ones `--allow-refold --member` would
  clear. Read-only; `--allow-refold` is still the only way to lift a mark.
- **Codex and Gemini sessions now start with the open homework**, as Claude Code's session banner already did. Before, their
  start-of-session hook sent only the fixed articles, so those sessions never learned what was waiting. It is one read of
  the worker bounded at 1.5 s; a worker that is down or slow leaves the articles exactly as they were.
- **`CAPTAIN_MEMO_IVF_REGROW_RATIO` rebuilds a vector index the corpus has outgrown (off by default; set it to `3` to turn it
  on).** The index keeps the cluster count it was built with, so a corpus that has since grown several times over ends up
  with clusters far too big. With the setting on, an index that has reached that many times the size it was built for is
  rebuilt with the cluster count the corpus needs now. Search stays complete but is slower while the rows are re-placed
  (4.8-9.3 s against 1.0-1.4 s on a 279,000-vector store, for about eleven hours), and the per-prompt memory hook waits
  only 1.5 s, so the memory injection on that store times out meanwhile. That is why it is off: turn it on only if you
  accept that or have raised `CAPTAIN_MEMO_HOOK_TIMEOUT_MS`.

### Fixed

- **A timed-out `/reindex`, `/promote/slice` or `/consolidate` is reported as unconfirmed (exit 2), not failed.** When the
  threaded worker stopped waiting for one of these, the work carried on, but the CLI was told it had failed (exit 1), and a
  retry then started a second re-embed or pass beside the first. It now says the call is unconfirmed, what to check
  (each path has its own hint) and not to retry. `promote` stops after the unconfirmed slice and `restore` counts a
  timed-out reindex as started. `/remember` already behaved this way.
- **The index rebalance walks the whole corpus instead of re-reading the same 64 rows.** Each minute it took the first 64
  vectors every time, so the rest of the corpus was never re-checked and vectors that no longer sit in their nearest cluster
  stayed where they were. It now advances through the corpus 64 a minute (about three days for a lap on a large store), and
  cluster centres take a gentler pull from rows they already hold.
- **Dedup no longer compares every not-yet-placed vector against every other while the vector index is being built or
  rebuilt.** It waits until they have a cluster. This was an hourly cost on a large store during a build, and the 0.57.8
  repair had the same exposure at smaller scale.
- **The theme pass logs `[qm-theme] co-retrieval load FAILED` when it cannot load its evidence.** A failed load scored every
  cluster 0, rejected them all and reported "0 considered", the same line a clean corpus prints, so the cause was invisible.
- **The worker no longer pins a CPU core re-reading every Claude Code transcript.** The token totals it reports (the
  all-time figure on `/stats` and in `captain-memo top`) are rebuilt in the background every few minutes; a slow rebuild
  used to be thrown away by the next stats request and started over, and it parsed every line of every transcript. It now
  keeps its work until the rebuild finishes and skips lines that carry no token data (about 2.7x less CPU on a cold read
  of a 189 MB sample). A stray invalid byte in a transcript can no longer make the worker skip the start of the next line
  that is appended to it.

### Changed

- **The index sweep rewrites only the cluster centres it moved each pass**, instead of all of them: 3.9 ms against 196 ms per
  rebalance pass at 477 clusters, and 6.6 ms against 510 ms per build pass at 931. This shortens the time the worker holds
  the database write lock.
- **The index build waits three slice-times between slices when a slice is slow** (many clusters, a busy machine), so the
  writer is busy at most a quarter of the time; the 2 s interval still applies to fast slices. A first build of a large
  store takes longer on a slow box, never shorter.

### Notes

- New additive table `vec_index_bootstrap` (the corpus size an index was built for), created when the store opens; no
  existing table or row is touched.
- Restart the worker after the update (the sweep, the dedup guard, the rebuild setting and the transcript-total rebuild
  run in the worker). Open a new Codex or Gemini session to see the homework at its start.
- After each worker restart one rebuild of the transcript totals still runs (minutes of one core on a large transcript
  folder); it no longer repeats.
- Only the threaded worker (`CAPTAIN_MEMO_WORKER_THREADED=1`, off by default) can answer "unconfirmed", because only it
  stops waiting while the work carries on.

## [0.57.10] — 2026-10-14

### Added

- **An undone fold is remembered, so no pass folds the same pair again.** After `captain-memo dedup --undo` (every form:
  plain, `--member`, `--run`, `--since`), the same two rows are no longer folded by `dedup --apply`, the dedup sweep, the
  semantic pass or `consolidate --semantic --backlog`. Before, the next `--backlog` run could fold the pair again: a tester's
  three wrongly merged observations were the first real case. The database upgrade (schema v26: one new table,
  `refold_blocks`; no existing table or row is touched) also marks every fold that had already been undone.
  `captain-memo dedup --allow-refold [--member ID...]` lifts the marks. A pair is marked, not a row: two rows that each fold
  into a third are not stopped.
- **`CAPTAIN_MEMO_EMBED_REDACT=1` redacts credential-shaped values from the text sent to a hosted embedder (off by
  default).** Vendor tokens, `password=...`, a URL password, a bearer or JWT and a PEM key are replaced by a placeholder in
  the copy that is sent; the stored chunk, the keyword index and local search keep the original text. A loopback endpoint
  (the sidecar, a local Ollama) sends nothing out and is left alone; an endpoint that does not parse, or a LAN one, counts as
  hosted. It sits inside `Embedder.embed`, so ingest, the retry queue, `remember`, queries and the migrator all pass through
  it, before the token count. Measured over 20,000 real observation texts: 77 µs a text (p99 248 µs), about 10 ms for a
  128-text batch whose request takes 1.3-1.7 s. With the setting absent the request is byte-identical. Chunks that differ
  only inside a redacted value are sent as the same text.
- **`CAPTAIN_MEMO_GREETING` prints one line first in the session-start banner (unset by default).** Unset, the banner is what it
  was. Put it in `worker.env`: the hooks never read that file, so the worker passes it on through `/stats`; the AI tool's own
  environment wins over it. One line, control characters replaced by a space, at most 80 characters. The version stays on
  its own line below.

### Fixed

- **A clock time such as `14:56` is no longer read as two numbers by the merge guard.** 0.57.9's number rule blocked two
  messages about the same event a minute apart. On one corpus this lets 5 of the 9,085 existing folds through that
  0.57.9 would block (231 blocked become 226); all 5 are same-event pairs. Dates (`2026-07-05` against `2026-07-06`) still
  count as numbers on purpose: ignoring them would have unblocked different-day pairs.
- **A full undo after a partial one restores the survivor's original last-surfaced time.** 0.57.9 restored a slightly later
  one when the survivor's earliest folds had been undone first. Survivors that an earlier partial undo already left behind
  are not repaired.
- **`dedup --runs` lists a run that errored after folding some groups** (marked "errored after folding"); `--run ID` reached it
  before.

### Notes

- Plain `captain-memo dedup --undo` marks too. Someone who used a full undo as a reset will see nothing fold again until
  `dedup --allow-refold`.
- Not changed: differing letters-and-digits codes (`p95` against `p99`) still fold when the titles share an ALL-CAPS word;
  measured on one corpus, the narrow rule that would block them adds 9 blocks (7 right, 2 arguable) and the broad one 36
  (mostly wrong), so neither shipped.
- Restart the worker after the update (the migration runs when the store opens, the guard and the sweeps run in the worker);
  the hook change (greeting) needs the plugin refresh `captain-memo install --yes` does.

## [0.57.9] — 2026-10-14

### Added

- **`captain-memo dedup --undo` can reverse part of a fold.** A tester's `consolidate --semantic --backlog` made 1,340 folds,
  3 of them wrong, and `--undo` could only reverse all of them or none. A selector now names what to reverse (alone it implies
  `--undo`): `--member ID...` (the ids the fold archived), `--run N` (an id from the new read-only `dedup --runs`),
  `--since EPOCH|ISO` with an optional `--job dedup|semantic`; selectors combine (all must match). It prints the count and the
  first ten ids and titles, then reverses through the same per-event path as plain `--undo`, with no prompt. An id or run
  that matches nothing exits 1 and changes nothing; repeating an undo is a no-op. Plain `--undo` is unchanged. A run is
  matched to its merges by when it ran and its job, so a fold from a worker that stopped before recording its run is reached
  with `--member` or `--since`.

### Fixed

- **The merge guard no longer folds two observations whose titles each state a number the other lacks.** A tester's pair
  "312 tests" and "517 tests" folded because both titles shared "TUI": one shared identifier is enough to allow a merge, and
  the numbers were never compared. A fold is now blocked when both titles state numbers and each has at least one the other
  does not (digits normalised; version numbers and codes are left to the existing version rule). Rewordings that keep the same
  numbers ("394 tests" / "394 tests") and "257 tests / 257 tests, 0 failures" still fold. Measured against one corpus's 9,085
  existing folds, the rule would have blocked 91 (1.0%): about 66 of them different things, 23 a test-suite count that had
  grown (the reported shape), 2 wrong (a clock time such as `14:56`).

### Notes

- An undone fold is not remembered: a later `consolidate --semantic --backlog` run can fold the same pair again, unless the
  new number rule now blocks it.
- After a partial undo, undoing every remaining fold into a survivor restores the last-surfaced time that the next fold
  recorded (slightly newer than the original); only one command that undoes every open fold into it restores the exact
  pre-fold time.
- No worker restart is needed for the CLI. The worker picks up the guard on its next restart (it folds with the old rule until then).

## [0.57.8] — 2026-10-14

### Fixed

- **The vector index no longer puts every vector in one cluster, and repairs itself where it already did.** The first
  clusters were seeded from the first rows of the vector table, not a random draw. On an outside user's store those rows
  were most likely zero vectors (an embed failure stored them until 0.48.0): 10 of its 11 centres were all zeros. A zero
  centre scores 0 against everything, a populated one scores above it, and the update only moves centres that win a vector:
  the bad seeds were permanent. All 41,198 vectors sat in the 11th cluster, and one dedup pass walked all 848 million pairs
  for 7,723 s and found no group. Seeds are now drawn at random and never from a zero vector, and a store whose index
  already holds an all-zero centre is rebuilt by the worker itself, after the update and a restart: its rows go back to
  unclustered 64 at a time, then a new set of centres replaces the old one in a single write, then the rows are placed
  again. Search keeps answering throughout, since every query also probes the unclustered rows. Measured on a copy of a
  272,019-vector store: a batch of 64 takes 110-150 ms (the write itself 41-48 ms, 314 ms at worst) and stays flat as the
  unclustered rows pile up, about 6% of the writer's time at the build cadence; a store of 41,000 vectors should need roughly
  an hour (an estimate, not a measurement). The worker log prints a `reset=` count while it runs.
- **Vectors with no direction are kept out of every cluster.** An all-zero or non-finite vector went to the first centre and
  pulled it toward the origin (on one store 538 of them did, and 79% of that cluster was zeros). They are now parked in a
  cluster of their own that no query probes and that dedup skips, so they cannot seed a centre, drag one or be walked as a
  group. Re-embedding the chunk (`captain-memo maintenance --apply` queues it) puts it back in the normal flow.
- **A chunk added while the index is being rebuilt can no longer be stranded.** It would have taken the cluster id of the
  old set of centres, which no query probes, and stayed there. The id is now checked against the current set just before the
  write.
- **`doctor` warns when a centre of the vector index is all zeros** (`stats` reports it as `ivf.zeroCentroids`).
  `ivf.assigned` equal to `ivf.vectors` had read as a healthy 100% on the broken store.

### Notes

- Chunks whose vector is all zeros still have no usable embedding. `captain-memo maintenance` (a dry run) counts them:
  look for the "zero vectors: would queue" line. `--apply` queues them for re-embedding at 25 a minute.
- Only dedup reads the clusters. The semantic, theme and supersede passes find their candidates another way (by session,
  by window), so this change does not touch them.
- The number of centres is still fixed when the index is first built and is not re-derived as the store grows, and the
  rebalance step still re-samples the same 64 rows. Both are known limits, not changed here.

## [0.57.7] — 2026-10-13

### Fixed

- **`dedup` no longer folds `v1.30` into `v1.32`.** A leading `v` kept the version out of the guard's sight (its word
  boundary failed between the `v` and the digit), so two findings about different releases that shared a record code such
  as `AF00030` read as one and were folded. `v1.30` and `1.30` are now the same version, `v1.30` and `v1.32` are not.
  Two titles that share a version and differ only in wording still fold; the guard cannot tell those apart.
- **`stats` no longer lists folded rows as active.** The Tiers line counted every row as `active`, so a corpus with 4,101
  folds read "active 40722 · archived 0" and looked as if nothing had ever been folded. `tide.by_state.active` now leaves
  folded rows out, `tide.folded` and a `folded` figure on the Tiers line report them. `dormant` and `archived` stay
  Tide's own states.
- **`doctor`'s remedy for a corpus without vectors no longer sends you to `--force`.** After the 0.57.6 reindex fix a
  plain `captain-memo reindex` re-embeds every chunk that has no vector; the old text still said a plain run skips them.
  `--force` redoes all chunks, including the ones that are fine.

### Notes

- **Updating a git clone takes one more step.** `git pull`, `bun install` and `captain-memo restart` move the worker, but
  Claude Code's hooks run from the plugin cache copy, which the next session start refreshes (only when the plugin was
  installed from a directory marketplace on this checkout). Until then `doctor` warns `plugin cache version`. To refresh
  it at once, run `captain-memo install --yes`.

## [0.57.6] — 2026-10-13

### Fixed

- **A summarizer that stops while the worker is running now comes back on its own.** A user's Claude login was revoked
  mid-run; the provider chain emptied, the worker logged "summarizer DISABLED until restart", and 19.5 hours of capture
  were lost although the login was repaired minutes later (the fourth such outage in two months). The re-check that was
  meant to cover this was armed only for a worker that boots without a summarizer, and it excluded the provider whose
  login had just been repaired, so in practice it never ran. Now, whenever there is no summarizer, the worker re-walks the
  whole chain every 10 minutes and, once a provider works, releases the observations that were dead-lettered meanwhile
  (up to 500 per recovery, and again at every boot). A login that is still bad costs one failed request per cycle.
- **The session banner says when the summarizer is down.** It printed a healthy banner and "(drains every 5s)" over a
  queue that could not drain. It now prints `Summarizer DOWN — no observations are being captured`, the reason and the fix.
- **A busy worker is no longer restarted by a prompt or a session start.** `/health` answers 503 while the worker's writer
  thread is stalled (its heartbeat is over 5 s old); on one captain's journal that was 186 stalls in five days, 26 of them
  over 5 s, the longest 63.5 s, every one recovered by itself. The self-heal in the prompt and session-start hooks and the
  manual `worker-watchdog` read that 503 as "down" and restarted a live worker, and the cold start stalled the writer
  again. A 503 that carries the worker's `instance` now counts as alive unless the engine has reported itself stuck for
  two minutes; a session start against a worker whose stats are slow shows "active (stats snapshot slow to load)".
- **A session whose hook is older than the running worker no longer restarts it.** The plugin bundle is not rebuilt on
  every release, so its baked version can trail the worker's; any difference counted as stale. Only a hook that is
  strictly newer now replaces the worker.
- **`doctor` notices a corpus that has no vectors.** A `reindex --redim` that ended "indexed 115, errors 20394" left the
  retry queue empty and no current error, so doctor said "queue clear" over a corpus that was 99% unembedded. A new
  `embedding coverage` check compares the vector count with the chunk count: WARN above 2% missing, FAIL above 50%.
- **A plain `reindex` re-embeds rows whose vector is gone.** It skipped every row that still had its chunk rows, and
  `--redim` deletes the vectors and keeps the chunks, so the documented re-run reported "skipped 20493, errors 0" over an
  unembedded corpus; only `--force` worked. A row now counts as indexed only if its vector exists.
- **`dedup` no longer folds records that differ only in a code.** The merge guard read `AF00034.001` as just `001`, which
  two different records share, so it let them fold. Letters-and-digits codes (`AF00034.001`, `p95`, `v2`) are now read
  whole. The dry run also says it matches on titles alone, without the embedding check the background sweep adds.
- **The Linux user units no longer lose their start job after a reboot.** The worker and embedder units carried both
  `After=default.target` and `WantedBy=default.target`, a cycle that systemd breaks by silently deleting the unit's start
  job; one install stayed offline for two days.
- **A summarizer CLI that hangs no longer wedges the queue on Windows.** On timeout only the shim was killed; its child kept
  the pipes open and the awaited read never finished. The whole process tree is now killed.

### Added

- **`captain-memo queue retry`** releases dead-lettered observations back to pending (dry run unless `--apply`), for rows
  that failed while the summarizer had no credentials. The worker now does the same by itself on recovery and at boot.

## [0.57.5] — 2026-10-08

### Fixed

- **`bun audit` is clean again.** Two advisories published today made the audit fail on an unchanged lockfile: the MCP SDK's OAuth client could send credentials to an authorization server chosen by the MCP server, and proxy-addr before 2.0.8 allowed IP spoofing. The MCP SDK moves to 1.31.0 and proxy-addr to 2.0.8. Captain Memo uses only the SDK's server side and never its OAuth client, so the first was not reachable here. Two behaviours change with the new SDK: a single stdio message over 10 MiB now closes the transport instead of being buffered without bound, and the HTTP gateway transport gets a 4 MiB request-body cap and a keep-alive comment every 15 seconds.

### Added

- **`captain-memo stats` counts the search engines' embeds too.** The threaded worker answers every search and inject query from a read-only reader engine, and each reader has an embedder of its own. The "Embed tokens" figure and `/stats` `embedder_usage` only showed the indexer's, so a prompt that was a very large paste spent provider tokens that no counter showed. They now add up the indexer and every reader, and `embedder_usage` gains `readers`, the number of reader engines in the total. Each reader reports when its figures change, at most every 5 seconds. The embedding pause is still per engine: when one engine pauses (the indexer or a single reader) the others keep embedding, and `stats` and `captain-memo doctor` say "in at least one engine" instead of implying that all embedding stopped.

## [0.57.4] — 2026-10-08

### Fixed

- **A stuck retry queue can no longer spend millions of embedding tokens.** One captain's Voyage bill showed 7.29M tokens in 108 requests in a morning. The cause was 260 leftover chunks of another assistant's own database files, indexed as memory by the too-wide file watcher fixed in 0.54.0. They could never embed inside the 1.5 s timeout, so each batch was sent again three times per pass, every ten minutes, for ever (68,043 retries in all). The 0.54.0 fix stopped new indexing but nothing removed what was already in. Four changes close it:
  - **A request that our own timeout cut off is not sent again.** The provider may still be working on it, and sending it again is how one slow batch became three billed ones.
  - **Background indexing batches wait 15 seconds, not 1.5.** A search query keeps 1.5 s. The slowest call measured for a normal 128-chunk batch on a healthy hosted provider took 1.67 s. `CAPTAIN_MEMO_EMBEDDER_TIMEOUT_MS`, which was documented but read only by the migrator, now sets it for the worker.
  - **Embedding pauses for 30 minutes after more than 500,000 tokens in an hour went to requests that never got an answer.** The retry queue stands still while it is paused and `captain-memo doctor` names the pause. `CAPTAIN_MEMO_EMBEDDER_WASTE_LIMIT_TOKENS` changes the limit; `0` turns the pause off. A queue row that timed out on 8 passes is parked and tried once a day.
  - **Leftover non-markdown files leave on their own.** The retry queue drops rows for chunks of non-markdown memory files, or of text with a NUL byte, instead of sending them. The hourly sweep removes such documents, and `captain-memo doctor` warns while any remain (`captain-memo maintenance --apply` removes them at once).

### Added

- **`captain-memo stats` shows what the worker's embedder sent.** An "Embed tokens" line gives the tokens sent since the worker started and how many of them went to requests that never got an answer, and says when embedding is paused. The worker's `/stats` carries the same figures as `embedder_usage`.

## [0.57.3] — 2026-10-04

### Fixed

- **A new Claude Code session no longer starts without the Captain Memo plugin after an update.** On a local-clone install, the cache refresh that runs when a session starts used to remove the plugin's marketplace and install it again. Removing a marketplace uninstalls its plugins, and when that sequence was interrupted (Claude Code stops a session-start hook after 60 seconds) the machine was left with no plugin: every new session, in any folder, came up without Captain Memo's tools, hooks and skills, and nothing was logged. The refresh now only updates the plugin in place and never uninstalls it; if the update fails, the installed plugin stays as it was. GitHub-marketplace installs were never touched by this.
- **A missing plugin is put back.** The worker checks at start and every 30 minutes that Claude Code still has the plugin, and installs it again when it is missing while the marketplace still points at this clone (or, if the marketplace entry went with it, when this is a git clone and the cache shows the plugin was installed here before). A removal through `captain-memo uninstall` is respected: it leaves a marker that `captain-memo install` clears. Removing the plugin by hand with `claude plugin …` while the worker runs is undone, so set `CAPTAIN_MEMO_PLUGIN_HEAL=0` if you want it to stay removed. The worker also finds `claude` in the usual install folders when its service PATH lacks it, and says in its log when it cannot.
- **`captain-memo uninstall` run as root no longer writes the removal marker.** Under `sudo` the data directory it resolves can be the invoking user's, and a symlink left at the marker's path would have been followed with root's rights. Run as the user, the uninstall still writes it.

## [0.57.2] — 2026-10-02

### Fixed

- **`captain-memo connect vscode` writes where VS Code reads, on Windows and macOS.** It wrote `~/.config/Code/User/mcp.json` (and the skill under `prompts/`) on every OS, so on Windows and macOS it reported success after writing a file VS Code never reads. It now uses VS Code's user folder for the OS: `%APPDATA%\Code\User` on Windows, `~/Library/Application Support/Code/User` on macOS, `~/.config/Code/User` on Linux. The skill refresh looks in all three places. Only the Linux path has been seen on a real machine; the other two follow VS Code's documentation. A file an earlier version left at the Linux path on Windows or macOS is not read by VS Code and can be deleted. (#270)

### Changed

- Public tidy-up: the mascot prompt notes (`docs/LOGO_PROMPTS.md`), the README sign-off and the author lines of four older design specs are gone, and four old changelog lines no longer name a private build. (#270)

## [0.57.1] — 2026-10-02

### Fixed

- **The text a model reads about the work board matches what the guard does.** The `work_set` tool description said a Codex or Gemini claim "off Linux" only warns, and the session-start rules said only a Claude Code claim blocks. Since 0.51.1 and 0.54.0 a live Codex or Gemini claim blocks too, on Linux and macOS (the macOS lookup has not been run on a Mac yet); only Windows still warns, because no process id is found there. The description also said a crashed session "never blocks an area"; it now says the claim ends with the session's process or its 30-minute lease. (#268)

### Changed

- Personal paths, project names and session names were replaced with neutral examples in code comments, test fixtures and old changelog lines, and the claude-mem test fixture database was rebuilt from them. No behaviour changed. (#268)

## [0.57.0] — 2026-10-02

### Added

- **`todo_unclaim` hands back your own homework claim.** `todo_claim` only ever overwrote the holder and `todo_done` closes the item, so an item claimed just to look at it stayed "claimed by <session>" in every list for good. `todo_unclaim(id)` (worker route `POST /homework/unclaim`) clears the claim on an open item and returns it. It refuses a claim another session holds, an item nobody holds, and a closed or unknown item. (#278)

## [0.56.2] — 2026-10-02

### Fixed

- **A worker that starts before its embedder no longer leaves the embedder unverified.** The worker probes the embedder once at boot to measure its vector dimension and catch a mismatch with the index. When the embedder was not up yet (for example a local Ollama that starts after the worker on a reboot) that single probe failed, and `/stats` and `captain-memo doctor` could not check the dimension for as long as the worker ran. The probe now retries in the background, after 5 s, 15 s, 45 s, 2 min and then every 5 min, at most 12 times (about an hour, one 1-token embed call each), logs the answer when it comes, and says so once if the embedder never answers.

### Changed

- **The working rules now say test suites run only when asked.** Item 6 of the working rules that Claude Code, Codex and Gemini sessions get at start used to tell a session to iterate on the tests its change touches and do one full run at the end. It now says: build the whole change first, check it by reading the diff and a syntax or type check, and run the test suites only when the user asks ("full review" or an explicit instruction), then once and never between steps, beside the database host. A session that skipped them says so in its report. The rules are also about 5% shorter with every instruction kept (no code span, quoted string, rule name or number was removed), and stay under 3 KB.

## [0.56.1] — 2026-10-02

### Fixed

- **The docs and skills catch up with 0.44.0 to 0.56.0.** The README, USAGE, CONFIGURATION, cross-ai-tools, native-lifecycle-capture and glossary pages now say what the code does:
  - A live work claim blocks another session's edit or upload for Claude Code, Codex and Gemini (Codex and Gemini on Linux; the macOS lookup has not been run on a Mac; Windows only warns). A claim with no edit for 10 minutes only warns, `override: <file>` lasts 30 minutes, and `CAPTAIN_MEMO_WORKBOARD_ENFORCE=0` goes back to warnings. USAGE no longer says PreToolUse never blocks.
  - The session-start working rules sent to Claude Code, Codex and Gemini are described in the README and USAGE.
  - `captain-memo connect` installs five hooks for Codex (UserPromptSubmit, PostToolUse, PreToolUse, Stop, SessionStart) and for Gemini (BeforeAgent, AfterTool, BeforeTool, AfterAgent, SessionStart), and three for Kimi. goose and Claude Desktop are in the `connect <tool>` list, and every connectable tool is in the surface table.
  - CONFIGURATION: only the exact value `1` turns an off-by-default flag on (`true` does nothing); the hooks never read `worker.env`, so the hook-side settings are marked and the recipes say to set them in the AI tool's environment; `CAPTAIN_MEMO_QM_THEME_MIN_MEMBERS` is 2; `CAPTAIN_MEMO_SUMMARIZER_TIMEOUT_MS` is 120000 for `codex` and `agy`; the gateway port is the worker port + 1; `CAPTAIN_MEMO_WORKBOARD_ENFORCE`, `CAPTAIN_MEMO_WORKNOTE_STALE_MS`, `CAPTAIN_MEMO_REMEMBER_MS` and `CAPTAIN_MEMO_QM_FORCED_TICK_MS` are listed, and `CAPTAIN_MEMO_PROMOTE_ENABLE` takes `on` and `shadow`.
  - USAGE names the real embedder settings (`CAPTAIN_MEMO_EMBEDDER_*`) and the real chunk shape of a claude-mem migration (one bundled chunk per row).
  - README: the update-check interval in the Windows block (hourly, plus the prompt-hook check), the worker secret for a plugin-only install, the macOS limit of the local sidecar and the 0.55.0 sidecar notes, the homework wait under Codex, Gemini and Kimi, and a link to every doc.
- **The slash commands no longer call the worker with a token-less curl.** `/captain-memo:search`, `:recall`, `:observations` and `:stats` use the MCP tools (`search_all`, `get_full`, `stats`) and the CLI (`observation list`), which send the worker secret, so they also work with `CAPTAIN_MEMO_WORKER_AUTH=enforce`. Their examples are generic.
- The portable captain-memo skill (and its plugin copy) says Codex and Gemini claims block on Linux and lists `remember`. The plugin and marketplace descriptions name the current tool set and the hosted-or-local embedder.
- **Kimi CLI is documented as capture and tools only.** As of Kimi CLI 1.52.0 only a block decision from a prompt hook is read, so the recall envelope never reaches the model. The README, cross-ai-tools and native-lifecycle-capture pages said it did; they now say Kimi captures its sessions and reads memory through the MCP tools.
- Removed two obsolete design specs from `docs/superpowers/specs/`; every remaining file under `docs/specs` and `docs/plans` is stamped as a historical design record.
- Two code comments (`forget.ts` and the `/forget` route) now say a hand-deleted memory file de-indexes while the worker runs and the folder is watched. No behaviour changed.

## [0.56.0] — 2026-10-01

### Added

- **Homework can carry a due time.** `todo_add` takes an optional `due`: an ISO 8601 date or date-time. A date-time without a zone is this host's local time, and a bare date is this host's midnight. A date that does not exist (`2026-02-30`) or free text such as `tomorrow` is refused with an error that says why, and a date already past is accepted. From then on the session-start banner in Claude Code lists the item first, with a clock mark and the time it fell due, the one due longest ago first. An item still ahead keeps its place and shows when it is due, and an item filed without a due time is listed as before. `todo_list` returns the time in UTC. It is a reminder: nothing starts by itself.

## [0.55.0] — 2026-10-01

### Fixed

- **A fresh local-sidecar install could finish "successfully" with an embedder that cannot load its model.** The sidecar's Python packages were allowed to resolve to transformers 5.x, which cannot load voyage-4-nano (5.17 and 5.18 fail with an AttributeError, 5.9 with a TypeError). They are now pinned to transformers 4.57 or later in the 4.x line, which loads and embeds. An existing install picks the pin up when `captain-memo install` is re-run; an automatic update does not touch the sidecar's Python packages. (#255)
- The installer, on Linux and on Windows, now loads the model and embeds one test sentence before it starts the sidecar, and stops with the reason if that fails. The Linux health probe no longer counts any answer as success. On Windows the old check only constructed the model, so a model that failed while embedding passed it. (#255)
- **A session left open for days now checks for updates.** With `CAPTAIN_MEMO_AUTO_UPDATE=1` the check only ran when a session started, so a captain that was never restarted never looked for a new release. In Claude Code the prompt hook now makes the same check once one is due. It shares the session-start throttle (one check per hour plus a few minutes, longer after failures) and all its safety rules: clean checkout, branch checked out, fast-forward only, newest stable tag only. The prompt that triggers a check waits for it, roughly 2 to 8 seconds when nothing is new, and a slow or dead origin is cut off after 8 seconds per call. The upgrade is announced at the next session start. (#256)
- **A good update is no longer rolled back on a large corpus.** The update used to be judged by whether the worker's stats answered within 15 seconds, but a big corpus keeps stats unavailable while it indexes after a restart. It is now judged by a new worker process answering, the same test `captain-memo restart` uses. (#256)
- **A release that failed to start is no longer retried every hour.** After a rollback it is skipped until a newer release is published, as the rollback message already said. (#256)

### Changed

- A sidecar that cannot load its model now stays up instead of crash-looping: it reports the failure in /health, answers embedding requests with a 503 that carries the reason, and retries the load (at least every minute, longer when the attempt is slow), so a download that failed at boot still recovers. `captain-memo doctor` shows it as "embedder model: local sidecar is running but could not load voyageai/voyage-4-nano: <error>" instead of "service not running". The log hint for a sidecar that does not answer now says `journalctl --user`, since the default install is a user service. (#255)
- The auto-update steps that lived in the session-start hook are now one shared function used by both hooks. The session-start banner is unchanged. (#256)

## [0.54.0] — 2026-10-01

### Fixed

- When auto-update finds a newer release but cannot apply it (local edits in the checkout, no branch checked out, or a fast-forward that does not apply), the session start banner now says so and how to fix it. Before, this was written only to the hook error log and the checkout quietly stayed on the old version.
- Captain Memo no longer indexes another assistant's internal files as memory. The file watcher let through every file in a watched folder when the patterns had the wildcard inside the name (AGENTS*.md, CLAUDE*.md), so files such as ~/.codex/logs_2.sqlite-wal and models_cache.json were indexed. Only files that match a configured pattern are indexed now. (#234)
- Indexing skips, with one log line, any memory file that is not markdown, any file over 1 MB and any binary file. (#234)
- Migrating from claude-mem no longer leaves old vectors behind when a document is written again, and no longer stores an all-zero vector. (#226)
- The cluster sweep no longer writes an old vector back over one that was re-embedded while the sweep was paused. (#226)
- One chunk the embedder always refuses no longer holds back the other 24 in its retry batch. The batch is retried in halves until the bad chunk stands alone; after 8 failed attempts it is parked and retried once a day, and doctor reports it. (#226)
- Doctor's check of a hosted embedder now sees the retry queue. It read the queue state from the wrong place and reported "queue clear" whatever the queue was doing.
- **The deploy guard checks uploads it used to skip.** An upload through a shell function
  (`put() { scp "$1" host:"$2"; }; put a b`) and uploads inside nested `for` loops are now resolved and checked
  instead of reported as unchecked. `cat file | ssh host 'cat > path'` and `< file ssh host 'cat > path'` are now
  seen as uploads; before, the piped form was not noticed at all. Anything the guard still cannot resolve (`$@`,
  `$(...)`, a pipe from another command, more than 25 loop combinations) is reported as unchecked, as before.
- **`scp file host:/dir` is checked against the file it really replaces.** When `/dir` is a directory on the server,
  the guard now reads `/dir/file`; before, it read `/dir`, found nothing, and let the upload through as new. The
  directory test rides in the same ssh call as the md5 check. The work-board claim and the `override:` line name
  the real file too.
- **`captain-memo connect` names every new Codex hook in its trust note.** A first connect adds both the SessionStart
  and the PreToolUse (work-board guard) hook, but the note named only SessionStart.

### Changed

- `captain-memo maintenance` lists memory documents that are not markdown, and `--apply` removes them together with their vectors. (#234)
- `/stats` reports `embed_parked`, the number of chunks parked after repeated embed failures.
- **Codex and Gemini claims carry their process id on macOS too, so the edit guard now blocks for them there.** Only
  claims with a process id are enforced, and on macOS none was found, so those claims only warned. The hook and the
  captain-memo MCP server now read one `ps` listing and walk up to the Codex or Gemini process. Windows still sends
  no process id and still only warns. Not yet run on a Mac.
- **The deploy guard counts the last 9 commits through one named setting** (`COMMITTED_DEPTH`). The number is
  unchanged: reading 9 older versions of a 450 KB file costs about 86 ms per upload, 30 would cost about 220 ms.

## [0.53.0] — 2026-10-01

### Changed

- **Auto-update checks for a new release every hour instead of every 6 hours.** With
  `CAPTAIN_MEMO_AUTO_UPDATE=1`, a session start now looks for a new release when the last check is more than
  1 hour old (plus a random wait of up to 10 minutes, so machines started together do not all ask at once).
  A check that cannot reach the server waits twice as long before the next try, up to 6 hours, so an offline
  laptop does not pay for a failed check every hour. `CAPTAIN_MEMO_AUTO_UPDATE_INTERVAL_MS` still sets the
  gap; a value that is not a positive number is now ignored instead of switching checks off.

## [0.52.0] — 2026-10-01

### Security

- **The worker's local API now asks for a secret.** Until now any program on the machine could call the
  worker on 127.0.0.1:39888: file homework, set or clear another session's claimed files, or stop the
  worker. The worker now creates a secret on first start, in `~/.config/captain-memo/worker.token`, readable
  by you only, and every call except `GET /health` must send it. The hooks, the MCP server, the CLI, the
  service managers and `captain-memo doctor` send it for you. A wrong secret is always refused.
- **Sessions already running keep working.** A session started before this upgrade keeps its old hooks and
  MCP server, which send no secret. By default (`CAPTAIN_MEMO_WORKER_AUTH=warn`) such a call is still
  answered and logged once an hour per route, and `captain-memo doctor` lists the routes still called
  without a secret. Restart those sessions, then set `CAPTAIN_MEMO_WORKER_AUTH=enforce` in worker.env and
  restart the worker to refuse calls without the secret.

## [0.51.1] — 2026-10-01

### Changed

- **Codex and Gemini claims now block like Claude's, on Linux.** Their hooks and the captain-memo MCP server now find
  the Codex or Gemini process they run under and stamp its process id on the work claim, as Claude's claims carry
  CLAUDE_PID. A live Codex or Gemini claim now blocks another session's edit of the same file, a claim whose Codex or
  Gemini process has exited counts as released, and `work_set` and `work_clear` act only on the caller's own session:
  a Codex or Gemini session's hook and MCP server count as one through the shared process id. On macOS and Windows no
  process id is found, and these claims only warn and stay clearable by anyone, as before.

## [0.51.0] — 2026-10-01

### Changed

- **A live work claim now blocks, instead of only warning.** When another Claude Code session on this machine has
  edited a file in the last 10 minutes, an edit to that file from a second Claude Code session is refused, and the
  refusal names the session that holds it and tells the model to stop and ask you. This covers the edit tools,
  file-writing shell commands and uploads. A claim that has gone quiet for 10 minutes still only warns, and if two
  sessions already both hold a file, neither is blocked. `work_set` cannot claim a file a live session holds, and
  scratch files in `/tmp` or a scratchpad are never claimed. Codex and Gemini sessions are warned, not blocked. On
  2026-09-30 two sessions in one checkout each overwrote the other's work while the board only warned.
- **Only you can lift a block**, by typing `override: <file>` as your message. The override lasts 30 minutes and
  shows on the work board (`work_active`) and in the overlap warning of the session that held the file. Set
  `CAPTAIN_MEMO_WORKBOARD_ENFORCE=0` in the host's settings env to go back to warnings only.
- **Uploads check the server copy first.** Before an `scp`, `rsync` or `ssh host 'cat > file' < local` upload, the
  hook reads the md5 of the file on the server. If it is not your file, not a committed version (HEAD, the last 9
  commits or the default branch), and not a copy you fetched or uploaded in this session, the upload is refused: someone deployed
  uncommitted work there. The message says how to fetch the live copy and apply your change onto it. If the server
  cannot be reached, the upload goes through with a note that it was not checked. Paths held in same-line shell
  variables (`S=…; for box in …; do scp $S/f root@$box:$R/f`) are resolved, and an upload to a temporary name
  that is then moved into place is checked against the file it replaces; an upload whose path the hook cannot
  resolve gets a note that it was not checked. A server md5 you only printed does not count as a fetched copy. This adds about half a second to
  an upload command and nothing to other commands.
- **Shell edits whose file cannot be named no longer claim the whole repository.** They record only that the
  session is working in the repository. Whole-repository claims already on the board, from any version, no longer
  raise overlap warnings; they were most of the noise that made the warnings easy to ignore. More shell edits are
  named now: `perl -i`, inline python, node and php scripts that write to a literal path, and commands after a `cd`
  resolve against the new directory; heredoc bodies and code tokens are no longer claimed as files.
- **Codex and Gemini sessions now claim the files they edit.** Run `captain-memo connect` again to install the new
  hook; Codex asks once to trust it ("Trust all and continue").
- **`work_set` and `work_clear` act only on your own session.** Passing another Claude Code session's id is
  refused with `not_your_session`, whether that claim is live or stale. Your own id, and your own id from before a
  `/clear`, still work. A Codex or Gemini claim can still be cleared by any id, because this version cannot tell
  a Codex session's two ids apart, and those claims only warn.

### Fixed

- **Codex `apply_patch` edits recorded no modified files.** Codex sends the patch in a different field, so every
  Codex patch was stored as touching nothing.

## [0.50.0] — 2026-09-30

### Added

- **Codex and Gemini sessions now start with the same working rules as Claude Code.** Until now only Claude
  Code sessions got them at start; Codex and Gemini had them only if the model chose to read the skill. Both
  CLIs have their own session-start hook, and `captain-memo connect` now installs one for each, so every new,
  resumed or cleared session gets the rules. Codex also sends them again after `/compact`; Gemini does not after
  it compresses a conversation. Codex asks once to trust the new hook ("Trust all and continue"); until you
  accept, it does not run. Run `captain-memo connect` again to install it.

## [0.49.0] — 2026-09-30

### Added

- **Every Claude Code session now starts with a short set of working rules, and the work board comes first.**
  Before its first edit a session looks at the board (`work_active`), claims every file it will write or deploy
  as absolute paths (`work_set`), looks again before a commit, a checkout, reset, stash or add, and before every
  deploy, and never edits or deploys over another session's claim: it stops and tells you which session holds
  it. It clears its claim only once the change is committed and deployed. The rest of the rules cover searching
  memory before acting, verifying instead of guessing, "committed is not deployed", asking when intent is
  unclear, homework, running work next to its data, and your time. On 2026-09-30 two sessions sharing one
  checkout skipped these steps and each deployed over the other's work. Other AIs get the work-board rules
  through the captain-memo skill.

### Changed

- **A stale claim no longer reads as "its session has probably ended".** Claims refresh on edits only, so a
  session that is reading or testing looks stale while it is still working. The warning now says "no edit for
  N min, may be reading or ended", and even a stale-only overlap says to tell you before writing the same files.
- **Overlap warnings say to stop and tell you which session holds the file**, and never to edit or deploy over it.
- **A whole-repo claim no longer says it "may not touch your files at all".** That line is why real warnings were
  dismissed. It now says the claim may hold your file.
- The captain-memo skill carries the same work-board rules.

### Fixed

- **`work_set` with relative paths now matches other claims.** Relative paths are resolved against the
  repository root, so a claim on `hr/rpc.php` and an edit of the same file are seen as the same file.
- **Editing no longer shortens a lease you declared.** After `work_set` with a longer lease, each edit cut it back
  to the 30 minute default, so a session that stopped editing to read or test lost its claim early.

## [0.48.0] — 2026-09-30

### Fixed

- **A forced reindex no longer leaves the old embeddings behind.** `reindex --force` (and the MCP `reindex` tool
  with `force`) dropped each file's record before re-indexing it, so every previous embedding of that file stayed
  in the vector store with nothing pointing at it. On one measured store that was 97% of 26,818 stray embeddings,
  and they crowded real results out of search (one query had 9 of its top 10 slots taken by them). The MCP tool now
  also says that `force` re-embeds the whole corpus and is rarely needed.
- **Two index passes over the same file at once no longer leak embeddings.** A second watcher event or a reindex
  arriving while a file was still being embedded could replace its chunks without deleting the previous set. Work
  on one file now runs one pass at a time.
- **A failed embed is retried instead of being stored as zeros.** When the embedder failed while indexing a memory,
  skill or capability file, the worker silently stored all-zero embeddings, and because the file had not changed
  they were never redone. The chunks are now queued for the normal embed retry, and an all-zero or non-finite
  embedding is never stored. `captain-memo maintenance --apply` queues the existing ones for re-embedding; the
  dry-run shows the count.
- **The embed retry no longer writes an embedding for a chunk that was replaced while it was being embedded.**
- **Re-clustering no longer brings back an embedding that was deleted a moment earlier.** The clustering pass
  moves a batch of embeddings after a pause; one deleted in that pause was written back with nothing pointing at
  it, where no cleanup could find it.

### Changed

- **Stray embeddings are cleaned up while the worker runs.** The worker checks once an hour and removes up to 5,000
  per pass in small paced steps (each holds the database for tens of milliseconds, measured). `captain-memo
  maintenance --apply` removes them all at once, and is now safe with the worker running: it deletes in the same
  small steps, no longer rewrites embeddings.db (that freed about 15 MB for about 100 s of locked database), and
  shrinks queue.db only when the worker is stopped.
- **Database writers wait briefly for each other instead of failing.** The vector store and the embed retry queue
  now wait up to 5 s for a lock held by another process, where before any overlap failed at once and could leave
  chunks without an embedding.

## [0.47.1] — 2026-09-30

### Fixed

- **Homework added from a session is filed under that session's project again, not "default".** The MCP server
  loads the worker's settings file into its own environment, and that file sets `CAPTAIN_MEMO_PROJECT_ID=default`
  (the worker's corpus id, written by every install). Project detection honored that value before looking at the
  session's folder, so every `todo_add` without an explicit project was filed as "default", which hides it from
  sessions that only work their own project's homework. A `CAPTAIN_MEMO_PROJECT_ID` set in the session's own
  environment still wins.


## [0.47.0] — 2026-09-30

### Fixed

- **Gemini sessions from current gemini-cli reach memory again.** gemini-cli 0.61 writes every new session as a
  `.jsonl` file, but capture only looked for the older `.json` format, so no Gemini session made by a current
  version was captured. Capture now reads both, and applies the new format's records exactly as gemini-cli does
  when it loads a session: an updated message replaces the old one, a rewind removes messages from that point on,
  and a full replace starts the list over. Tool results no longer split a turn in two, and thought text is left
  out. A session resumed from an old `.json` is captured once, not twice.

### Changed

- **Gemini capture reads only the new part of a session.** One turn of growth on a 36 MB session went from about
  1.3 s to 5-12 ms. Anything that changes history before the last read point (a rewind, a full replace, an edit to
  an earlier turn, a shorter or rewritten file) still gets a full read, so the result is always the same as reading
  the whole file.

## [0.46.1] — 2026-09-30

### Changed

- **Kimi capture reads only the new part of a session** (a one-turn growth of a 64 MB transcript: 4.3 s to 1 ms),
  with a full read whenever Kimi rewrites the top of its file. **Antigravity capture stops reading** once it has
  everything it can record (2.9 s to 4 ms on a large session, identical results).

## [0.46.0] — 2026-09-30

### Fixed

- **The worker is ready seconds sooner after a restart.** Every start ran a check for chunks in a pre-0.1.8 format,
  a scan of every chunk that took 2.4 to 8 s on a 228,000-chunk store and has found none for a long time. It now
  runs until it finds none once, then is skipped. A few seconds after start, the recall statistics digested the
  whole recall log in one block (4.2 s on an 8 MB log); they now pause every 25 ms, and a second request joins
  the one in flight instead of reading the log again.
- **The first tidy-up passes after a restart no longer hold the worker for seconds.** The semantic pass paused
  only inside large sessions, and most sessions are small, so it ran through them unbroken (up to 4 s); the theme
  pass checked each candidate's protection with its own query (1.2 s over 30,000 rows). Both now pause every few
  milliseconds and the protection check is one indexed read. The results are identical.
- **Codex capture reads only the new part of a session.** A live Codex session grows every minute, and each growth
  was parsed from the first byte, twice (about 5.5 s on a 64 MB session). Capture now remembers where the last
  turn started and parses from there. A shortened or rewritten file, a compressed one, or a parser change still
  gets a full read.
- **Recall statistics read only what is new.** `/stats` and the recall figures re-read the whole recall log on
  every refresh; they now keep a running digest and read only the lines added since, as the federation build does.

## [0.45.4] — 2026-09-30

### Fixed

- **No long stall ten minutes after a restart.** The first theme pass after the worker starts loaded every
  observation (201,000 rows, which it never used) and built its chunk map with a JSON scan over every chunk, in one
  block: 15 s on the reference store. It now skips the observations and reads the map in pages; the longest hold is
  about 0.15 s.
- **Theme evidence no longer mixes up imported memories.** Chunks imported from claude-mem carry that tool's own
  observation numbers, and the evidence map credited their recalls to whichever of our observations had the same
  number (12,797 chunks on the reference store). They are now matched by their document, as everywhere else.

## [0.45.3] — 2026-09-29

### Fixed

- **Tide tiering moves again.** The sweep that lets long-unused observations sink to dormant (lower in search
  ranking, never deleted, and back to active the moment they are recalled) took the oldest 256 rows past the age
  floor each minute. When those were too stable to sink, the same 256 came back every tick and every row behind
  them waited forever: on the reference store no row had moved for 53 hours while 7,573 qualified. The sweep now
  asks only for rows whose buoyancy is actually below the threshold (still confirmed row by row), so a
  store that had stalled catches up at up to 256 rows a minute.

## [0.45.2] — 2026-09-29

### Fixed

- **`/stats` no longer holds the worker for seconds.** Two tide counts and a maximum were full scans of the
  observations table (about 1.1 s each on a 209,000-row store) because their queries did not restate the partial
  indexes built for them; they now use them. The per-channel chunk split is reused until a chunk is added or removed,
  and the AI-sources count no longer sorts every row. `/stats` is what session start, `top` and the CLI ask for.
- **Background jobs hold the worker for milliseconds, not seconds.** Measured on the reference store:
  the tide sweep, every minute, 2 x 1.06 s to 2 x 25 ms (new covering index); the hourly queue clean-up
  1.3 s to 21 ms even when nothing is due; replacing a memory file's vectors 1.2 s to 6 ms (the vector
  table cannot use its key for a list of ids, so each is deleted on its own); the index sweep's minute
  rebalance and each multi-chunk insert are split into ~12 ms steps. At start-up, the stored-token check
  (about 1 s) and the pass over unchanged memory files (about 0.5-0.9 s) no longer run as one block.
- **The queue file is no longer compacted inside the worker.** After a clean-up of 5,000 or more rows the worker
  used to rewrite the whole queue database (about 8 s on 356 MB). Freed space is reused by new rows;
  `captain-memo maintenance` still shrinks the file, outside the worker.
- **Codex capture parses a large session in two steps instead of one**, with a pause in between.

### Added

- **The worker says what blocked it.** When its writer is held for more than a second, one log line names the last
  background job and request that ran: `[engine] writer blocked ~N ms: last timer …; last http …`.
- A one-time migration (v25) adds two indexes on first start, a few seconds on the reference store.

## [0.45.1] — 2026-09-29

### Fixed

- **The worker idles instead of spinning.** Measured on dev after 0.66.2 it still used about 30% of a core with
  nothing to do. The biggest single cost was the session-usage scan behind the fleet telemetry: it walked every
  transcript with one awaited file call at a time, and each of those costs Bun about 0.4 ms of CPU, so one scan
  of 1,246 transcripts spent 500 ms of CPU and ran twice every 10 seconds. The walk is now synchronous
  (35 ms), cutting the two scans from 1.2 s and 0.6 s of CPU to under 0.1 s each.
- **Transcripts are read in 1 MB pieces.** A cold transcript used to be parsed in one go, holding the worker for
  up to 7.6 s during the all-time usage scan after a restart; the longest hold is now about 0.2 s.
- **Tidy-up passes skip when nothing has changed.** The semantic, theme and dedup passes re-ran every 10 minutes
  (dedup hourly) on an idle machine, each for minutes, to find the same few groups again. A pass now skips when no
  observation has been written or surfaced, and no vector written, since its last clean run that changed nothing. Forced runs
  (`captain-memo consolidate`) always run, and a restart runs each pass once.
- **Nearest-cluster search is 1.8x faster** (22 → 12 ms on 477 clusters): every new vector, every search probe and
  the index sweep use it. Same answers, verified on 500 stored vectors.

## [0.45.0] — 2026-09-29

### Fixed

- **The worker no longer freezes while it tidies memory.** The background passes ran their database reads in one
  blocking step on the worker's single writer, so every request queued behind them: a 70-second freeze once an hour,
  5-second stalls every minute and 4-second ones every ten, each timing out calls that go to the writer. The hourly
  dedup looked up 228,000 chunks one at a time (31.6 s) and read every vector to learn its cluster (7.9 s); the
  once-a-minute index sweep searched every vector for unassigned ones (5.3 s, finding none). These reads now go through
  indexes and come in small pages with a pause between them, so no single step holds the writer for more than about
  20 ms. Measured on a 209,000-observation store: the idle-pass candidate reads went from 3.9 s to about 0.2 s, the
  last-activity check from 1 s to under 2 ms, and the corpus channel count from 0.7 s to 0.06 ms.

### Changed

- **Faster writes.** The databases now commit without waiting for the disk each time (SQLite's `synchronous = NORMAL`,
  its recommended setting in WAL mode): an observation insert went from 5.5 ms to 0.7 ms. This cannot corrupt a
  database, and an application crash loses nothing; an OS crash or power cut can lose the last few commits.
- A one-time migration (v24) adds the indexes on first start; on the reference store that takes about 10 s.

## [0.44.14] — 2026-09-29

### Security

- **Still more credential shapes are redacted.** Passwords given to `redis-cli -a` / `--pass`, redis `AUTH` (with or
  without a user), `requirepass` / `masterauth`, `mongo -p`, `ipmitool -P`, `smbclient -U user%…`, `docker login -p`,
  Windows `setx`, `echo 'user:…' | chpasswd`, an SNMP community and an ipsec `PSK`; XML elements (`<password>`, with
  attributes or CDATA); the password argument of `mysqli_connect`, `new mysqli` and `new PDO`; a markdown table's password
  column, or the value of a `password` row; `REDIS_AUTH`, `SMTP_CREDENTIALS`, passcodes, `AUTH_KEY`, `MASTER_KEY` and
  pre-shared keys; a systemd `Environment=` value with spaces and a `.env` / compose / Dockerfile / `docker -e` value with
  `;` or `,`; Telegram bot tokens; a password written in Bulgarian ("парола: …", "паролата за OLT-а е …"); and a private
  key pasted onto one line with spaces, or quoted in a note up to 16 KB. A review against the local corpus kept the new
  rules quiet: they change 3 of 100 000 real chunks, all genuine, and every rule stays linear on hostile input. Recall
  pays about 4 ms more per prompt for it.

## [0.44.13] — 2026-09-29

### Security

- **More credential shapes are redacted from recalled memory.** The redactor now also catches:
  - `.env` and config secrets under prefixed or UPPERCASE names (`DB_PASSWORD=`, `MYSQL_PWD=`,
    `export VOYAGE_API_KEY=`);
  - quoted keys in JSON (also JSON inside a JSON string), PHP and Python (`"password": "…"`,
    `$cfg['db']['password'] = '…'`, `define('DB_PASSWORD', '…')`, `os.environ["API_KEY"] = …`);
  - backticked values (`` password: `…` ``), markdown bold keys (`**Password:**`), and spaced names (`API key: …`,
    `Secret access key: …`);
  - an `Authorization` header with any scheme or none, and a custom `X-…-Test` header;
  - passwords on command lines (`mysql -pSECRET`, `sshpass -p`, `curl -u user:SECRET`) and in `redis://:password@host`;
  - bare Voyage `pa-` keys and more GitLab token kinds (`glptt-`, `glimt-`, `glffct-`, `glwt-`, `glrtr-`);
  - a password or token written as prose ("the password for admin is …", "pw for the OLT: …", a quoted or
    backticked value);
  - PGP, SSH2, PuTTY (`.ppk`) and OpenVPN private keys;
  - private keys split across chunks: a chunk holding only the BEGIN line, only the tail and END line, or only key
    lines, including quoted (`> `), escaped (`\r\n`, `\/`) and markdown hard-broken lines.

  Ordinary text is left alone:
  - the word "password";
  - placeholders (`$DB_PASSWORD`, `${CI_JOB_TOKEN}`, `<your-password>`, `sk-...`, `YOUR_API_KEY_HERE`);
  - where a secret lives rather than the secret: a file path, a URL or `op://` reference, a token endpoint,
    `${{ secrets.X }}`, `$(cat …)`;
  - code: references, calls and type names (`config.apiKey`, `u2.password`, `getToken(1)`, `password: string`);
  - test verdicts (`PASS: price set`), env-var names, constants (`token: TOKEN`) and sudoers `NOPASSWD:`;
  - algorithm names ("the password is SHA256-hashed", `Signing key: RS256`) and kebab slugs (`sk-learn-…`);
  - the prose between two code spans, and a BEGIN line quoted in prose or alone in a code fence.

  Every rule runs in linear time on hostile input, so a peer's message cannot stall recall.

## [0.44.12] — 2026-09-29

### Security

- **Dependency advisory cleared.** `ip-address`, pulled in through the MCP SDK's rate limiter, is raised to 10.7.2 for
  two advisories in how it classifies IPv6 ranges (GHSA-rpw4-54j3-4h4q, GHSA-2vr4-cq9g-pvrc). `bun audit` is clean.

## [0.44.11] — 2026-09-29

### Security

- **Credentials are redacted from recalled memory.** Automatic recall and the search tools showed snippets exactly
  as stored, so an API token kept in a memory file could reach an unrelated session through a fuzzy match. Now
  credential-shaped values (vendor token prefixes, JWT and bearer tokens, passwords in URLs, `password=`-style
  secrets, PEM private keys) are replaced with `[REDACTED:<kind>]` in everything that shows a snippet, titles
  included, and the snippet is cut only after redaction, so a key that straddles the cut is never half-shown.
  `get_full` still returns the real document when you ask for it. `remember` no longer names a memory or its file
  after a secret in its body.

### Fixed

- **Every recalled hit stays visible, and the counts are true.** When the prompt budget was tight the recall block
  was cut from the end, which dropped the session observations while still counting them, marking them as used and
  feeding them to Local Dreaming. The budget is now shared between the hits that won a slot, and the counts, the
  recall log and the usage stats cover only what was shown.
- **`captain-memo install` on macOS no longer crashes in preflight** with the local embedder, and says up front that
  the local embedder is not available on macOS (pick a hosted one).

## [0.44.10] — 2026-09-27

### Added

- **The upgrade banner says what changed.** After an update, the one-time "Captain Memo self-upgraded" (or
  "auto-updated") banner at the start of your next session now lists the headlines of what changed since your last
  version, read from the CHANGELOG: up to five, then how many more. It still shows once per upgrade.

## [0.44.9] — 2026-09-27

### Added

- **Homework in `captain-memo top`.** The dashboard has a Homework section under the status block: how many items
  are open and claimed, and the first three. Press `h` for the Homework panel: every open item, then the ones closed
  this week, with the selected one in full (who filed it and when, its project, its whole text, its topics and the
  close note). `c` claims the selected item in your name (`<user> (top)`), and `d` closes it, with an optional
  note typed at the prompt (Enter closes, Esc cancels). Claiming an item a session already holds takes a second `c`,
  so you never take one over without noticing. Control characters in item text are stripped before it is drawn.

### Fixed

- **`top` panels scroll on a short terminal.** Only the observation table could scroll: the dashboard, AI-sources,
  token-flow and help panels were cut at the terminal height, with no way to see the rest. `j`/`k`, the arrows,
  PgUp/PgDn and Home/End now scroll them, and a position line above the hint bar says where you are.
- **The dashboard hint bar fits the terminal.** At the width of a common terminal it wrapped, which cost a row and
  pushed the header off the top. It now drops its rarest keys first and always keeps `[?]help` and `[q]uit`; `?`
  still lists every key.

## [0.44.8] — 2026-09-26

### Fixed

- **`connect kimi` wrote a provider kimi refuses to load.** kimi 1.48.0 requires an `api_key` field on every provider
  ("Field required"), even for a loopback Ollama that ignores it, so a config written only by `connect` stopped kimi
  from starting at all. The managed block now writes `api_key = "ollama"`; a provider table of your own is left as it
  is. Re-run `captain-memo connect kimi` to update the managed block.

## [0.44.7] — 2026-09-26

### Fixed

- **`connect kimi` wrote a context size at which kimi never sent your prompt.** kimi compacts its conversation
  whenever its tokens plus a 50,000-token reserve reach the model's `max_context_size`, and its own instructions and
  tools take about 20,000 tokens. At the 32,768 that `connect` wrote, every step compacted first, so the model saw its
  system prompt alone, without any error. `connect` now writes 131,072 for the models it manages, and names any model
  table of your own below about 70,000, which it never edits: raise that one yourself. It also no longer duplicates a
  provider or model table you declared yourself outside its managed block (kimi refuses a config with duplicate
  tables). Re-run `captain-memo connect kimi` to update the managed block. This is kimi's budget, not the model's: an Ollama server's own context
  length still limits what the model reads.

## [0.44.6] — 2026-09-25

### Fixed

- **A dead session's work claim still set off overlap warnings as if it were live.** Every overlap, holder and
  contention entry now carries `stale` and `age_s`, the PreToolUse warning labels a stale peer (and, when every
  overlapping claim is stale, says to treat it as information, not a blocker), and the shared-checkout warning
  labels a stale holder while still advising you to isolate: a dead session can leave uncommitted work behind.
- **gemini settings written by `connect` were rejected by gemini 0.26 and newer.** From 0.26 every key under
  `hooks` must be an event list, so `hooks.enabled: true` printed "Expected array" on every start. `connect` now reads
  the gemini version and writes what it accepts: `tools.enableHooks` and `hooksConfig.enabled` always, `hooks.enabled`
  only on 0.24-0.25 or when the version cannot be read, and it removes a leftover. `captain-memo doctor` flags a file
  gemini would reject. Re-run `captain-memo connect gemini` to repair an existing one.
- **Worker-spawning tests were flaky on Windows CI.** The boot wait scales on Windows and the Windows test timeout
  is longer; a real hang still fails.

## [0.44.5] — 2026-09-25

### Fixed

- **`remember` said the write failed when it had in fact landed.** When the worker's writer was busy past the
  remember deadline, the tool answered as a failure, and a retry wrote the memory twice. The worker now answers
  `write_in_flight` for `/remember` on that timeout: the MCP tool reports the write as unconfirmed and says not to
  retry, and `captain-memo remember` prints UNCONFIRMED and exits 0. Other routes still answer 503 on a timeout.
- **A dead session's claim looked live, and `work_clear` said it cleared claims it had not.** `work_active` now
  marks each claim with `age_s`, and `stale` once it has gone 10 minutes without a heartbeat
  (`CAPTAIN_MEMO_WORKNOTE_STALE_MS`), so a crashed session's claim reads as a ghost instead of blocking real work.
  `work_clear` answers `cleared: true` only when it removed a claim, and `cleared: false` when there was nothing
  to remove.

## [0.44.4] — 2026-09-25

### Fixed

- **The injected `captain-memo` skill now refreshes on a GitHub-marketplace install.** Claude Code runs such an
  install from its plugin cache, a copy of `plugin/` only, where the session-start refresh (0.44.1) found no skill
  file and silently did nothing. The skill now ships inside the plugin as `plugin/portable/captain-memo/SKILL.md`
  (outside Claude Code's component folders, so it does not load as a skill of its own), kept byte-identical to
  `skills/captain-memo/SKILL.md` by `build:plugin` and a test. A `captain-memo install` checkout runs the plugin in
  place and was not affected.
- **`idea:` in Codex, Gemini CLI or Kimi could lose its "filed as homework" line.** Those CLIs kill a prompt hook
  after 5 s, and homework capture could wait up to 6 s for the worker. Under a native CLI the wait now fits inside
  that budget with a 750 ms margin; a slower worker gets the model the "did not confirm, check `todo_list`" line
  instead of nothing. The timeouts `connect` writes stay at 5 s: Codex hashes them into its hook trust, so
  changing them would silently switch off hooks you already approved. Existing hook configs need nothing.
- **A search served by a reader thread left `/stats` stale.** The retrieval bump it relays to the writer never
  cleared the `/stats` cache, so the count lagged until the cache expired.
- **The test suite runs against a scratch home.** `tests/preload.ts` (loaded by `bunfig.toml`) gives every test
  its own `HOME` and data folder. The suite had been reading and writing the developer's real Captain Memo data
  (the recall audit log, transcripts, a paired gateway device, the injected skill copies), which is what made
  the reader-pool, hook-bundle and UserPromptSubmit tests fail on a busy machine.

## [0.44.3] — 2026-09-25

### Fixed

- **The work-board overlap warning named your own files under the other session's id.** The worker's
  `overlapping` list is the caller's side of the match, and the warning printed it as if the other session held
  those files, calling every peer "another captain", so two sessions on one checkout each looked like they were
  editing the other's files. It now names the other session's own matching paths, and labels a whole-repo claim
  (`<repo>/**`, from a shell edit whose file could not be named) on either side, so it is not read as a real clash.
- **What a session declared with `work_set` was lost at its next edit.** The PreToolUse auto-claim replaced the
  whole note, so the board went back to "untitled work" right after a session said what it was doing. An
  auto-claim now keeps the declared topics and description until that `work_set`'s own lease ends; a new
  `work_set` replaces it, and the edit heartbeat never extends it.
- **Work claims and homework were filed under a stale session id.** The MCP server took `CLAUDE_CODE_SESSION_ID`
  once at start, but a Claude session resumed from the picker, run through Remote Control or `/clear`'d continues
  under a new id, which its hooks report. The server now reads the live id from Claude Code's own
  `sessions/<pid>.json` (cached 5 s), so `work_set`, `work_active`, `work_clear` and the `todo_*` tools match
  what the hooks file.
- **Windows: the embedder install's model warm-up failed under Windows PowerShell 5.1**, which strips the double
  quotes inside a native argument (`python -c "…"`). The warm-up now runs from a file.
- **Python bytecode made the checkout dirty.** The embedder writes `__pycache__` into `services/embed`, and the
  opt-in self-updater refuses a dirty tree; `__pycache__/` and `*.pyc` are now ignored.

## [0.44.2] — 2026-09-19

### Fixed

- **`captain-memo restart` on a large corpus no longer reports a false failure.** The only identity the command
  could poll was `/stats` → `worker.started_at_epoch`, and `/stats` answers 503 while the writer is buried in the
  startup indexing burst; on a big corpus the 8 s cap expired before the new worker had even bound the port
  (9 s from `Started` to `listening` on 197k chunks), so every restart printed "did not come back" over a
  restart that had worked. `/health` now carries `instance` (the main thread's boot epoch), answered locally
  and present even on a 503 while warming; the poll reads that first, falls back to `/stats` for a worker
  predating the field, and is capped at 30 s (a cap, not a wait). The command now says which it saw —
  "✓ worker is healthy" or "✓ worker restarted … still warming up".
- **The cross-ai test suite could rewrite the real Claude Desktop config of whoever ran it.** Auto-detect
  tests (no `only`) ran outside the block that fakes `%APPDATA%`, and the claude-desktop and goose adapters
  resolve their config dir from `APPDATA` / `LOCALAPPDATA` / `XDG_CONFIG_HOME` / `GOOSE_PATH_ROOT`, not the
  injected `home`. The file-level fixture now pins all four under the temp home and a guard test asserts it.

## [0.44.1] — 2026-09-18

### Changed

- **The injected `captain-memo` skill knows the new methods, and stays current.** The copy `captain-memo
  connect` places in Codex / Gemini / agy / Cursor / opencode / vibe / Kimi / VS Code / JetBrains now covers
  the work board with topics and homework (`idea:` capture where a hook is wired, `todo_add` where it is
  not; `todo_list/claim/done`). It also refreshes at every Claude Code session start (`src/cli/skill-refresh.ts`,
  refresh-only, never create): it had frozen at `connect` time, so a CLI connected before a tool existed never
  learned it.
  *Correction (2026-09-25, amended): this refresh did not run on a GitHub-marketplace install, which Claude Code
  runs from its plugin cache; fixed in 0.44.4. A `captain-memo install` checkout runs the plugin in place and was
  not affected.*
- The GitHub Release job is idempotent: a release already cut for the tag is not a failure.

## [0.44.0] — 2026-09-18

### Added

- **Homework — a parking lot for ideas and todos.** "I have ideas and start typing them, but in the session we are
  still working on something else." A prompt that starts with `idea:` / `todo:` / `homework:` / `later:` (`идея:` /
  `за после:`) is filed by the prompt hook on this machine without spending the turn — the model sees
  `📝 Filed as homework #N (not for now)` and answers "noted". Sessions file with `todo_add(text, topics, project)`,
  see the open list with `todo_list()` (also in the session-start banner), take one with `todo_claim(id)` (every AI
  session on this machine sees it as taken) and close it with `todo_done(id, note)`; done items stay listable a
  week. Worker routes `/homework/add|list|claim|done`.
- **Topics on work claims.** `work_set` takes `topics`: 1–5 short kebab tags for what the work is *about*
  ("billing-rounding", "installer-windows"). The board flags two sessions on one topic whatever files they touch —
  `overlaps[]` rows carry `kind` (topics | files | semantic | repo) and what is shared, `work_active` adds
  `topic_contention` (every topic two or more sessions hold, with who), and both report `semantic` — whether the
  meaning-match pass is working right now, and since when / why it is degraded (a failed embed used to leave the
  board file-only for the rest of the outage with one warn line nobody read). Ported from fed 0.54.7.


## [0.43.4] — 2026-09-17

### Fixed

- **The CLI summarizers (Codex, Claude Code) send the event batch over stdin.** As a command-line argument
  the batch was cut at 32 000 characters on Windows (Codex then answered `Ready. Provide the session
  transcript…`, which the worker reported as `failed to parse JSON`) and a single NUL byte in a captured
  event made the spawn refuse it (`The argument 'args[12]' must be a string without null bytes`) — either way
  no observations were written. The agy transport, which takes its prompt as an argument only, has NUL bytes
  stripped. Queued observations drain once the worker restarts on this version.

## [0.43.3] — 2026-09-17

### Fixed

- **Codex and Gemini native hooks failed on every prompt on Windows** (`UserPromptSubmit hook (failed): hook
  exited with code 1`). The hook command line started with a quoted `"bun"`; Codex runs hooks through the
  user's shell, which on Windows is PowerShell, where a statement that starts with a string literal is an
  expression, not a command (and cmd.exe strips the quotes into `bun" "C:\…`). Arguments are now bare unless
  they need quoting, Windows paths are no longer written with doubled backslashes, and the managed-entry
  marker rides as a trailing argument instead of a `#` comment. Re-run `captain-memo connect` (or the
  installer) to rewrite the hooks.
- **The install wizard recommends a summarizer that is actually logged in on this machine.** It used to
  recommend Claude via OAuth unconditionally; a first install on a laptop without a Claude login came up with a
  dead summarizer. A read-only probe (Claude credentials, Codex `auth.json`, agy token) now picks the default,
  headless installs take it, and each option says whether it is logged in here.

## [0.43.2] — 2026-09-17

### Fixed

- **`uninstall` no longer throws away your settings.** `worker.env` (API keys, summarizer, embedder, hand-added
  lines) is moved to `worker.env.bak`; the next `install` restores it when the live file is missing, so an
  uninstall + reinstall asks no questions. Both installer paths also copy the file aside before every rewrite.
  The copy carries the same owner-only lock as the live file (0600; icacls on Windows).

## [0.43.1] — 2026-09-16

### Fixed

- **On Windows, every CLI summarizer (claude-code, codex, agy) was reported "not on PATH", whatever was
  installed or logged in.** The chain probed a CLI by spawning `which`, and Windows has no `which`: the spawn
  threw and the provider was skipped, so a captain that had `codex` installed and logged in could not get a
  summarizer, and no observations were created. Reproduced on a Windows captain (`which codex` fails while
  `Bun.which` resolves `codex.cmd`). The probe now uses `Bun.which` (PATHEXT-aware, no subprocess) and the
  transport spawns the exact file it resolved.

## [0.43.0] — 2026-09-16

### Performance

- **Every prompt's memory injection paid ~2 s in FTS5 before a single result was ranked.**
  `meta.searchKeyword` OR'd every prompt token into one `MATCH`, and FTS5 unions one posting list
  per term BEFORE bm25 ranks anything — so the cost tracks document frequency, not term count. On a
  live 191K-chunk corpus `the` is in 87 % of chunks and `and` in 91 %: a 10-word natural-language
  prompt cost 1.6 s, the same prompt minus the/and/does/where/when 0.47 s; the 32-token cap cost
  2.0 s, the 12 longest tokens 0.55 s. `keywordMatchTokens` now drops the shared `STOPWORDS` set
  and tokens under 3 chars, and `KEYWORD_MAX_TOKENS` is 12 (longest-first selection already keeps
  the selective ones). Measured on that store: `/search/*` 2.25 s → 1.1 s, `/inject/context`
  3.7 s → 2.5 s, same hits. The real filter is an `fts5vocab` document-frequency cut; noted beside
  the constant for when domain words start dominating what is left.
- **The IVF probe re-parsed every centroid on every query.** `getCentroids()` read and
  `Array.from`-ed all 477 × 1024 centroid floats per `vector.query()` — 92–202 ms of the 465 ms a
  clustered query costs on a 218K-vector store — while the set only moves on a sweep tick. Now
  cached per collection (30 s TTL, `centroidCacheTtlMs`); a sub-ms fingerprint (`COUNT(*)`,
  `MAX(cluster_id)`) catches a rebuild at once, since a rebuild allocates NEW ids and probing dead
  ids returns nothing; `setCentroids` drops the writer's own copy so the sweep never updates a
  stale set.

### Changed

- The keyword half of hybrid search no longer sees stopwords or 1–2 character tokens (see above).
  The vector half is unchanged, so an all-stopword query still answers; an exact 2-letter
  identifier now only matches through the vector half.


## [0.42.2] — 2026-09-11

### Fixed

- **`captain-memo restart` reported "✓ worker is healthy" while leaving the worker dead.** The
  poll accepted any `/health` 200 — but `/health` answers `{healthy:true}` from ANY live process
  and carries no identity, and on Windows the relauncher is DETACHED and returns before the stop
  has even happened. So the outgoing worker was still listening when the first probe fired, and the
  command confirmed the very process that was about to be killed. Whether the restart then
  succeeded or failed made no difference to what it printed: a green line over a dead service.
  Seen in the field — the success line, then `status` returning `{"healthy":false}` with "Worker
  has been terminated", the scheduled task left `Ready` with `LastTaskResult 267014`, no worker
  process and port 39888 free; the captain stayed down until it was started by hand.

  Success now means a NEW process rather than a reachable one: `readWorkerInstance()` reads
  `worker.started_at_epoch` from `/stats` — the field that says WHICH worker is answering — and the
  pre-restart stamp is captured before anything is touched, so the poll can require a strictly newer
  one. With nothing running beforehand there is no old instance to confuse, so a plain health answer
  still counts and a warming-up `/stats` does not block it. An unconfirmed restart is now reported
  as unconfirmed instead of as success. (Corrected 2026-09-18: this line used to promise a 30 s
  window on Windows; that belongs to a detached relauncher this build does not have — here the restart is
  synchronous on every platform and the window is 8 s.)


## [0.42.1] — 2026-09-11

### Security

- **Nine advisories (4 high, 5 moderate) were reachable through the dependency tree.** All arrive via
  `@modelcontextprotocol/sdk`: `fast-uri` (host confusion via skipped IDN canonicalization and via
  percent-encoded scheme normalization, plus SSRF through malformed IPv6 normalization and repeated
  hostname percent-decoding), `hono` (`toSSG()` writing outside the output directory, unbounded
  dot-notation nesting in `parseBody()` causing memory exhaustion, and a query-parser cache-key
  differential) and `qs` (array-limit bypass via bracket-key comma parsing, and denial of service via
  attacker-controlled `isBuffer`). The `overrides` block already pins exactly these three packages, so
  they are bumped to the patched versions — `qs` ^6.16.0, `hono` ^4.13.5, `fast-uri` ^3.1.6 — rather
  than any advisory being silenced. `bun audit` now reports no vulnerabilities.

  Updating the SDK within its own semver range does NOT clear these: the vulnerable versions are
  pinned by its transitive ranges, which is exactly why the overrides block exists. Note also that
  GitHub's dependency graph cannot parse `bun.lock`, so Dependabot never saw any of them — `bun audit`
  in CI is what surfaces this tree at all.


## [0.42.0] — 2026-09-11

### Fixed

- **A session editing through the shell published no work claim at all, so the board showed it idle
  while it rewrote the tree.** The `PreToolUse` hook claimed only when `tool_input.file_path` was
  present — that is, only for the Edit/Write/MultiEdit/NotebookEdit tools. A `Bash` call returned
  early after the shared-checkout git check, which warns but never publishes a claim. That is not an
  edge case: in bypass-permissions mode Claude Code is explicitly instructed to make file changes with
  `sed`, heredocs and `>` INSTEAD of the edit tools, so in that mode *every* edit took the no-claim
  path. The hole was total rather than partial, because `repo_root` is derived FROM a claim's files —
  no file claim also meant no shared-checkout contention detection.

- **`PowerShell` matched no `PreToolUse` hook whatsoever**, on the platform where it is the primary
  shell. Nothing done through it was ever visible to the board.

- **The same file claimed from two different shells never overlapped.** One path has three spellings
  on Windows: `C:\src\a.ts` (what the edit tools send), `/c/src/a.ts` (MSYS bash) and `C:/src/a.ts`
  (PowerShell). Claims were compared as raw text split on `/`, so none of them matched and two
  sessions editing one file through different shells were never warned about each other — a silent
  clobber, which is the exact failure the board exists to prevent. Claims are now canonicalised on
  separator and drive letter; path case is untouched, so case-sensitive filesystems are unaffected.

### Added

- **Shell commands that WRITE now publish a claim.** A parser reads the command text and answers
  "what will this touch": `sed -i`, `>`/`>>`, heredocs, `tee`, `cp`/`mv`, `dd of=`, `truncate`, and the
  PowerShell write cmdlets (`Set-Content`, `Add-Content`, `Out-File`, `New-Item`, `Copy-Item`,
  `Move-Item`). Targets resolve to absolute paths against the payload cwd, since a relative claim can
  never stamp `repo_root`. It is pure, total, and runs before any worker round-trip, so a read-only
  command — the overwhelming majority of shell calls — short-circuits at no cost. Accuracy is
  deliberately asymmetric: over-claiming costs one spurious advisory, under-claiming costs a silent
  clobber. A mutation whose target cannot be resolved (a `"$f"` loop variable) therefore claims the
  enclosing repository rather than nothing — and only the repository, never an arbitrary parent
  directory, which would otherwise overlap every unrelated project beneath it. Outside a repository
  nothing is shared, so nothing is claimed. Leading shell keywords and wrappers (`do`, `then`, `sudo`,
  `time`, `xargs`) are walked past before the command is identified, so a
  `for f in *.ts; do sed -i … "$f"; done` loop is seen. `> /dev/null` is not a mutation, a `>` inside a
  quoted string is not a redirect, and `>=` is a comparison rather than a redirect to a file named `=`.


## [0.41.4] — 2026-09-03

### Fixed

- **A resumed session skipped `SessionStart` entirely.** The hook's matcher was `startup|clear|compact`
  — Claude Code's `resume` source (`claude --resume`/`--continue`) was never in it, so on resume the
  worker self-heal probe, the version/stats banner, and any pending upgrade notice never ran. `source?:
  'resume'` was already a typed, handled value in the hook's own payload; the matcher just never listed
  it. Matcher is now `startup|resume|clear|compact`.

## [0.41.3] — 2026-09-01

### Fixed

- **A crash-looping worker could pin the transition breadcrumb open and disable every recovery
  path.** The supervisor restarts a worker that dies on boot every `RestartSec` — and the unit sets
  `Restart=always` with `StartLimitIntervalSec=0`, i.e. every 5s, forever — and each restart
  re-stamped the breadcrumb, so the 120s TTL never expired. Self-heal, the `UserPromptSubmit`
  reclaim and the watchdog reclaim were skipped indefinitely, and every session read "the worker
  started 3s ago… memory resumes by itself, no need to restart Claude", an age that never grew, in
  the one situation where the user genuinely has to intervene. The TTL now measures the OUTAGE:
  overwriting a live breadcrumb keeps its original timestamp (and its versions, so the banner keeps
  naming them across the `updating`→`booting` handover), so a boot loop ages out 120s after the
  FIRST attempt. A future-dated timestamp — a backwards clock correction, a restored snapshot — is
  bounded the same way; the one-sided comparison never expired at all.
- **SessionStart shielded itself with its own breadcrumb.** It writes one before `restartWorker` and
  never cleared it when the restart threw or the rollback failed to boot, then read its own note back
  and reported "updating, coming back by itself" over a worker it had just failed to revive —
  suppressing the degraded banner that points at `hook.log`, on exactly the path where an operator
  must act. It now clears on every failed path, and a transition that never completes is logged the
  way the degraded branch always was.
- **The transition wait and the self-heal wait could stack.** When the worker came back DURING the
  wait, the version check fired against the hook's frozen `VERSION` and bounced the just-updated
  worker: a restart plus a 15s health wait on top of the 30s already spent, enough to overrun the
  registered 60s hook timeout — which kills the banner outright and reproduces the "no banner, looks
  broken" state this feature exists to remove.
- Smaller, from the same review: `markTransition` / `markSessionDegraded` report whether the write
  landed, so a failed breadcrumb is logged rather than silently reinstating the original bug, and the
  banner only promises a recovery notice it can actually deliver; the breadcrumb is written
  tmp+rename, so a concurrent hook can no longer read a torn file and reclaim the port during the
  very window this prevents; `Stop` consumes the session flag only on the path that can display it;
  and `UserPromptSubmit` logs its skipped reclaim the way the watchdog already did.

### Changed

- One `ACCOUNT_DEFAULT_MODEL` constant in `paths.ts`, re-exported by the three agent-CLI transports,
  instead of eight hand-written `'default'` literals — a typo in one of them would have pinned a
  model literally named "default". The per-provider model defaults move from a ternary chain to a
  `Record<SummarizerProvider, …>`, so a provider added to the union and forgotten there is now a
  compile error rather than a silent fall-through to the Claude API default: that fall-through is
  exactly how `claude-code` shipped pointing at an API id in the first place.

### Documentation

- The `CAPTAIN_MEMO_SUMMARIZER_MODEL` / `_FALLBACKS` rows in USAGE named defaults that no longer
  existed (`claude-haiku-4-6`) and implied a single pinned model; they now state the per-provider
  defaults. "Dated id" corrected to "full id" — only the *fallback* is date-pinned. The module header
  justified the TTL against a periodic watchdog that was removed in 0.2.17.

### Testing

- The hook suites were writing `.degraded-<session_id>` flags into the real `~/.captain-memo` — one
  was sitting there — and one test's flag was silently consumed by another's run. Each spawned hook
  now gets its own data dir. New coverage: the transition banner and the stale-breadcrumb fall-through,
  the Stop recovery notice and its don't-burn-the-flag case, the crash-loop and clock-skew bounds, and
  an assertion that a real worker boot clears its own breadcrumb.

## [0.41.2] — 2026-09-01

### Fixed

- **The `claude-code` summarizer no longer names a dated model either.** 0.41.1 unpinned the two
  agent CLIs but left this one on `claude-haiku-4-5`, which the installer wrote into `worker.env`.
  `claude-code` shells out to the CLI rather than the API, and the CLI's own accepted-model list takes
  family ALIASES — `haiku`, `sonnet`, `opus`, `fable` — resolving them to the CURRENT release. So the
  default is now the alias `haiku`: always the cheapest live tier, with nothing to keep current. The
  transport also gained the `default` sentinel its codex and agy siblings already had, so the chain
  floors at "pass no `--model` at all" and even a retired alias cannot leave the summarizer with
  nothing to call.
- Not unpinnable, stated for the record: `anthropic` and `claude-oauth` talk to api.anthropic.com,
  where `model` is a required field and every bare alias 404s (probed 2026-08-09 — the reason the
  fallback chain is dated ids). Those keep a named default with the probed chain behind it.
  `openai-compatible` points at the user's own server and takes the user's own model name.

## [0.41.1] — 2026-09-01

### Fixed

- **The summarizer no longer ships a hardcoded agent-CLI model that rots.** The installer offered new
  captains `gpt-5.4-mini` as the codex model long after that slug was retired — a fresh install this
  week was handed a model its account cannot use. Nothing was broken (the codex transport classifies
  the rejection, `Summarizer` walks the chain down to the `default` sentinel and latches it), but every
  worker start burned a wasted ~6–7s `codex exec` boot per dead candidate, and the written config named
  a model that no longer exists. The root problem is not *which* slug: a ChatGPT account gates models
  SERVER-SIDE and PER PLAN, the slugs turn over every few months, and nothing offline can enumerate
  them — there is no `codex models`, and `-m` documents no values — so re-pinning only resets the
  clock. `DEFAULT_CODEX_MODEL` and `DEFAULT_AGY_MODEL` are now the `default` sentinel ("send no model
  at all"), letting the account pick: it cannot rot and cannot 400. The sentinel remains in the
  fallback chain as the floor under a model you pin deliberately via
  `CAPTAIN_MEMO_SUMMARIZER_MODEL`, and de-dups away when it is itself the primary.

## [0.41.0] — 2026-09-01

### Fixed

- **A booting or self-updating worker is no longer killed by the hook that reports it.** An
  unreachable worker was indistinguishable from a dead one, so `SessionStart` force-reclaimed
  `:39888` from a worker that was mid-restart or seconds into a cold boot (win32: wscript→bun ≈10s)
  — and then reported that as `⚓ Captain Memo — worker unreachable (worker timed out)`. Since the
  banner is a one-shot statement nothing ever revised it: the session kept reading "memory is paused"
  long after the worker was back, so it got closed and reopened by hand. The worker now leaves a
  breadcrumb (`~/.captain-memo/.worker-transition`, 120s TTL) whenever it is legitimately between
  states: `updating` (written SYNCHRONOUSLY, carrying from/to, right before a restart is armed — the
  window the opt-in updater's own lock does not cover) and `booting` (written by the incoming worker
  before it opens the port, cleared once it listens, so every start path is covered, including a plain
  cold start). A fresh breadcrumb means wait, not kill: `SessionStart` skips self-heal and waits it out
  instead (never both — stacking the waits would blow the hook's own 60s budget; worst case is now
  32s), `UserPromptSubmit` and the watchdog skip the reclaim, and the banner names what is happening —
  "updating (v0.40.2 → v0.41.0) … memory resumes by itself, no need to restart Claude" — instead of
  announcing a break. The `Stop` hook closes the loop: its `/observation/flush` is already a live
  round-trip at every turn end, so an OK result is the recovery signal for a session that was told
  memory was down, and it says so once. Trade-off, deliberate: a worker that hangs mid-boot is
  shielded from self-heal for up to the TTL rather than ~12s — killing healthy booting workers was the
  actual bug.

## [0.40.2] — 2026-08-30

### Fixed

- **The per-project memory root is redirectable, so a test can no longer write into the developer's
  real corpus.** `resolveTargetDir()` resolved a cwd-bearing `remember` to a **hardcoded**
  `homedir()/.claude/projects/<slug>/memory`, ignoring the `rememberDir` it is passed — so a test that
  isolates its databases still wrote a real markdown file into the developer's own memory tree, where
  a live worker's watcher would index it. An in-memory database isolates the INDEX, not a file write.
  Measured on the sibling line: a suite run planted six fixture entries in the real corpus, which then
  surfaced in an unrelated session's auto-recall. Now redirectable via
  `CAPTAIN_MEMO_CLAUDE_PROJECTS_DIR` / `claudeProjectsDir()`, the same shape as the
  `CAPTAIN_MEMO_CONFIG_DIR` fix that stopped tests inheriting the developer's real `worker.env`.
  Production never sets it, so behaviour is unchanged.

## [0.40.1] — 2026-08-30

### Fixed

- **`doctor` names the daemon that actually hosts a stale session.** The remedy said a
  `claude-desktop` session "must be restarted from the Desktop app", which implied it was not
  something running here. It is: walking the process tree, such a session is `ccd-cli`, a child of the
  Claude Desktop SSH helper (`claude-ssh`, `~/.claude/remote/srv/<hash>/server`) — a separate
  long-lived daemon from `claude rc`, which hosts the `sdk-cli` sessions. Restarting `claude rc`
  therefore leaves every Desktop session on its old plugin, which is exactly what happened before the
  check named them. Per-entrypoint hints now say which daemon owns the session and how to clear it,
  including the restart-them-all lever, and the remedy states WHY no upgrade can reach a live session:
  the plugin root is pinned in the process argv at spawn (`--plugin-dir <snapshot>`), not read from
  the cache at use time.

## [0.40.0] — 2026-08-30

### Added

- **`captain-memo maintenance` reclaims superseded plugin-cache trees.** Claude Code marks a
  superseded version directory with `.orphaned_at` and documents a 7-day grace period after which it
  collects it — but it does not collect: trees marked 12 and 13 days earlier were still on disk. The
  prune keys on that marker rather than a version sort, because it is Claude Code's own timestamped
  statement about its own cache and it orders the hash-named version directories that no semver
  comparison can. Dry-run like the rest of the command; `--apply` deletes, `--grace-days N` widens the
  window. Four vetoes run before any removal: the tree `installed_plugins.json` points at, any tree a
  live process is loaded from (`CLAUDE_PLUGIN_ROOT`, read from `/proc/*/environ`), anything unmarked,
  and anything still inside the grace window. Where there is no `/proc` the live check cannot run, so
  it deletes nothing rather than deleting blind. Scoped to captain-memo's own trees; other plugins'
  are reported and never touched.
- **`captain-memo doctor` names the sessions running old code.** A session loads its plugin once and
  runs that copy for its whole life, so an upgrade never reaches an already-running session. The new
  `live plugin version` check reads `CLAUDE_PLUGIN_ROOT` from every live plugin child, walks it to its
  parent in Claude Code's session registry, and names the stale sessions by entrypoint — because
  "restart those sessions" without saying which sends you to the wrong lever: restarting one host's
  session daemon covers only the sessions that daemon hosts, and leaves every Claude Desktop session
  running its old copy.
- **`plugin cache version`** reports a cache copy older than the checkout — the cache did not follow
  the last update.

### Fixed

- **The plugin cache now follows the checkout.** A clone advances by git — a plain `git pull`, or the
  opt-in self-updater fast-forwarding to a release tag — and neither re-copies the plugin into Claude
  Code's cache, which only `captain-memo install` does. Measured: a checkout on 0.49.0 with a cache
  copy still on 0.20.0 from July 8, and a Claude Desktop plugin snapshot that came out 0.20.0 on a day
  the repo said 0.49.0 and the cache said 0.20.0. The cache is not a spare copy; it is what the next
  Desktop session is built from. A SessionStart step now watches the RESULT — cache version ≠
  `VERSION` — so it fires whichever path moved the checkout, including the commonest one, a human
  `git pull`. Gated on drift, so the normal path is one manifest read and no spawn; locked against
  concurrent session starts; and it refuses anything but a directory marketplace on this checkout,
  since re-running `marketplace add <path>` against a git-source install would silently repoint it.
- **Reclaimable-disk figures are hardlink-aware.** Claude Code populates a new version directory by
  hardlinking what it shares with the old one — 2056 of 2151 files in one measured tree — so summing
  file sizes reported 1424 MB of reclaimable disk where the true figure was 21.2 MB. Each inode is now
  counted once, and only when every one of its links falls inside the set being deleted.

## [0.39.0] — 2026-08-24

### Added

- **Native memory and observation hooks for Codex, Gemini CLI, and Kimi CLI.** `captain-memo
  connect` now capability-probes each installed CLI and, where supported, installs prompt injection,
  PostToolUse capture, and turn-end flushing without replacing foreign hooks. Codex follows its
  effective `hooks` feature value, Gemini follows its experimental hooks command and settings, and
  Kimi is gated at the vendor's 1.28.0 hook introduction.
- **Native delivery is visible in worker stats.** `/stats.capture.native` counts proven Codex,
  Gemini, and Kimi sessions, while native hook events carry explicit vendor provenance into the same
  observation pipeline used by Claude Code and transcript capture.

### Changed

- **Native hooks and transcript readers now form one backwards-compatible capture path.** Installing
  a hook never disables fallback by itself. Only a native PostToolUse event successfully accepted by
  the worker marks that exact session native, after which the transcript/rollout reader skips it to
  prevent duplicate observations. Older, disabled, untrusted, and failed hook installations continue
  working through their existing readers automatically.
- **Agy and Ollama use the capture layer that owns the useful evidence.** Agy 1.1.11's documented
  native PostToolUse payload lacks tool input/results, so Captain Memo retains its richer conversation
  capture. Ollama is a model/tool-calling server rather than the agent lifecycle owner, so Captain
  Memo observes whichever connected agent hosts the Ollama loop.

### Fixed

- **The distributable hook bundle dispatches exactly one handler.** Bun flattens imported hook
  modules into the bundle and reports the entry as `import.meta.main` inside each one; their legacy
  direct-run guards could therefore race to consume the same stdin. Dispatcher bundles are now
  excluded from those guards, with an end-to-end native PostToolUse regression test.
- **Cold-starting Gemini installs its supported hooks reliably.** The capability check now uses the
  existing CLI wiring deadline rather than the fast PATH-probe ceiling; a live 0.25.0 install took
  just over five seconds and previously degraded to transcript capture despite supporting hooks.

## [0.38.2] — 2026-08-24

### Fixed

- **Codex observations follow the current rollout format without replaying old turns.** Capture now
  reads `response_item` user and assistant messages emitted by current Codex CLI releases, filters
  generated context and mirrored events, and repairs old byte cursors before ingesting only genuinely
  new conversations.

## [0.38.1] — 2026-08-23

### Fixed

- **Virtual Capability discovery tests are portable across operating systems.** The test suite now
  validates manifest names and installed-runtime paths with platform-native path helpers, keeping
  Windows CI aligned with the already-portable runtime implementation.

## [0.38.0] — 2026-08-23

### Added

- **Virtual Capabilities publish what each AI runtime can actually execute.** Captain Memo now
  auto-discovers Gemini/Agy extensions plus Claude and Codex plugins, stores only sanitized
  descriptors in its normal backup-ready SQLite corpus, and exposes CLI/MCP list, recommend, and
  detail flows. Command bodies, executable configuration, environment values, and credentials are
  never imported; recommendations explicitly route execution to the owning runtime.

## [0.37.1] — 2026-08-23

### Added

- **Virtual skills can now introduce themselves.** The new `list_skills` MCP tool and
  `captain-memo skill list` CLI command enumerate the synchronized repository with provenance,
  descriptors, and loadable document ids; both support source and count filters, plus JSON output
  from the CLI.

### Changed

- **Skill discovery is AUTO when configuration is absent.** A fresh or upgraded captain now
  discovers installed AI skills without requiring `CAPTAIN_MEMO_WATCH_SKILLS`; an explicitly empty
  value remains the opt-out. `config` and `doctor` report the effective default honestly.

### Fixed

- **Windows skill synchronization and hooks are reliable under current Bun releases.** Windows
  path separators no longer break nested `SKILL.md` glob expansion or basename lookup, direct hook
  entrypoints await their work before Bun exits, and literal `SKILL.md` watchers no longer ingest a
  neighboring `NOTES.md`. The fixes were reproduced and validated natively under Bun 1.3 and 1.4.

## [0.37.0] — 2026-08-22

### Added

- **Captain Memo is now a synchronized cross-AI skill repository.** The worker discovers user-level
  `SKILL.md` files from Claude Code, Codex, Gemini CLI, Cursor, OpenCode, and supported fleet tools,
  then stores each document losslessly in `meta.sqlite3` with its parsed instructions, source CLI,
  content hash, and portability warnings. The same watchers that keep memory current now update or
  delete skill rows as their native files change; `CAPTAIN_MEMO_WATCH_SKILLS=auto` enables the
  standard roots without replacing explicitly configured memory paths.

- **Two MCP tools make those skills reusable by every connected AI.** `recommend_skills` returns
  lightweight task-matched descriptors, and `load_skill` retrieves the selected skill's complete
  advisory instructions. Imported instructions remain data: they never outrank system, user,
  repository, or a CLI's native skill rules.

### Changed

- **Backup/restore now carries the skill registry with the rest of Captain Memo's SQLite state.**
  Backup manifests and `backup info` report skill rows, so exported corpora retain the repository
  without inventing a separate skill archive format.

### Milestone

- **This is the first Captain Memo feature built with Codex rather than Claude, using Captain Memo
  itself throughout.** Shared memory supplied the accumulated architecture, prior decisions,
  conventions, and two-channel release process, so the maintainer did not have to explain them
  again—the continuity this feature extends is the continuity that made it possible.

## [0.35.3] — 2026-08-15

### Fixed

- **The work board kept warning you about yourself.** After calling `work_set`, every subsequent edit
  printed `WORK-BOARD OVERLAP: another captain is editing the same files` and then named your OWN
  `mcp-…` id. Not a display bug — one session genuinely held two rows: the `PreToolUse` hook auto-claims
  under Claude Code's session UUID, `mcp-server.ts` minted an unrelated `mcp-${_sid()}` as the fallback
  id for `work_set`/`work_active`/`work_clear`, and `work-notes.ts` excludes self by EXACT `session_id`
  — so the worker was right to call them a collision; its data model believed there were two of you.

  Claude Code already hands the answer over: it sets `CLAUDE_CODE_SESSION_ID` in the MCP subprocess
  environment. `resolveWorkBoardSessionId()` adopts it, the two rows collapse into one, `work_set`
  overwrites the hook's claim instead of racing it, and the existing self-exclusion starts working —
  `work-notes.ts` is untouched. Codex, Gemini and Cursor set no such var and keep the random
  per-process id, which is correct: nothing auto-claims on their behalf, so they never had a second
  row. A warning that cries wolf on every edit is worse than no warning at all — it trains you to
  scroll past the one that is real.

  **Takes effect for MCP servers started after the upgrade**: the server is long-lived and keeps its
  old id until the next session spawns a new one.

## [0.35.2] — 2026-08-11

### Fixed

- **The deferred retention sweep outlived the worker that armed it.** `stop()` cleared the hourly
  interval but the first sweep — deliberately deferred 30 s off the boot path — was held in a local
  `const` and never cleared. Any worker started and stopped inside that window (which is every test
  that spins one up) left it armed to fire against a closed database. Harmless in itself, since the
  sweep catches and logs, but it printed **45 copies** of
  `[queue] retention sweep failed: Cannot use a closed database` into a single suite run, attributed
  to whichever unrelated test file happened to be running at the time. Now cleared alongside the
  interval: 45 → 0.

### Changed

- **Per-test timeout raised to 15 s** in the `test*` scripts. Bun's default is 5,000 ms and the
  integration tests that boot a worker legitimately take 3–5 s, so under load they tipped over and
  failed at ~5.6 s — a *different* test each run, each passing in isolation. Three separate
  "mystery failures" this session were this one cause. (`bunfig.toml`'s `[test] timeout` is **not**
  honoured by this Bun version — verified with a probe — so it has to be the CLI flag.)

## [0.35.1] — 2026-08-11

### Changed

- **Docs caught up with the consolidation work**, and two of them were actively wrong:
  - `USAGE.md` still said a combined value like `codex,agy` was **invalid** and would fall back to
    `claude-oauth`. It has been an ordered preference chain since 0.40.0. The section now documents
    the chain, the boot probe, and runtime failover — including that a demoted provider is never
    retried until restart, and that `doctor` names anything skipped or demoted rather than showing
    a green line while you run on a fallback.
  - `CONFIGURATION.md` documented `CAPTAIN_MEMO_QM_DEDUP_WINDOW` as "rows examined per sweep,
    quadratic per partition". Dedup stopped using a window in 0.43.0, and the knob had quietly
    become supersede-only. It is now `CAPTAIN_MEMO_QM_SUPERSEDE_WINDOW` (old name still honoured),
    and described accurately: it caps the version **pairs emitted**, while the scan itself is
    whole-corpus. The previous wording was wrong about that too.
  - Added the two windows that shipped without documentation: `CAPTAIN_MEMO_QM_SEMANTIC_WINDOW`
    and `CAPTAIN_MEMO_QM_THEME_WINDOW`, each with why the shared 5,000 made its pass find nothing.

### Fixed

- `dedupCandidateWindow` had no production caller after 0.43.0 — removed, along with the three
  tests that were the only thing keeping it reachable.

## [0.35.0] — 2026-08-11

### Changed

- **Dedup walks the IVF clusters instead of the `(project_id, branch)` cross-product.** Every
  embedding is already assigned to a cluster on **insert** (469 clusters over 155,223 vectors on
  the reference corpus), so "which rows might be near this one" is work the index has already done
  and stored — and dedup was ignoring it, comparing every pair in a partition instead.

  | route | pairs | time | groups | rows folded |
  |---|---|---|---|---|
  | `(project, branch)` cross-product | 1,456,906,881 | 452 s | 553 | 1,128 |
  | one KNN query per row | 130,545 queries | ~3.9 h | — | — |
  | **within IVF cluster** | **83,980,390** | **28.5 s** | **882** | **1,846** |

  Faster *and* more — not a contradiction: cosine runs inside the loop here, so a pair the
  title-greedy grouping had claimed into another group is still reachable. Only 23,069 cosine calls
  against 62,298,009 scope checks, because the gates run cheapest-first (scope, title, merge guard,
  cosine) and vectors resolve lazily. Every guard the old route applied still applies.

  The per-row KNN variant was built, tested and measured before being **rejected**: 107 ms a query
  is slower than the cross-product it replaces, and a single query outran the heartbeat at 6,668 ms.
  Recorded here so it is not retried.

  **Live result:** archived 4,977 → 6,822 — exactly the 1,845 rows the prototype predicted, in 44 s,
  with no abort and the worker healthy throughout.

  The finder takes an *iterable* of clusters, so a caller can hand over a subset per pass and work
  the corpus in steps. Pinned by a test.

## [0.34.1] — 2026-08-11

### Fixed

- **A theme `--backlog` sweep stepped aside for ingest and reported it as "0 considered".** The
  same defect fixed for the semantic sweep one release earlier, not carried across when themes
  gained `--backlog`. `shouldAbort` fires whenever ingest is queued — nearly always on a working
  machine — so the sweep gave up on its first breath, every pass. The logging added alongside it is
  what caught it: `[qm-theme] considered 0, wrote 0, declined 0 — ABORTED for ingest before
  finishing the cluster walk`. A *scheduled* pass should step aside; an operator-typed sweep must
  not. Sampling health once a second across a sweep: **17/300 failures before, 3/300 after** — the
  difference being repeated aborted passes rather than the walk itself.

## [0.34.0] — 2026-08-11

### Changed

- **The theme clusterer walks the co-retrieval evidence instead of the candidate cross-product.**
  Membership requires *both* cosine and co-retrieval, so every possible cluster edge is already a
  co-retrieval pair — yet the walk iterated the whole `(project_id, branch)` cross-product to
  rediscover them. Measured on a 135k-observation corpus, full population:

  | | |
  |---|---|
  | comparisons the cross-product implies | 1,456,906,881 |
  | co-retrieval evidence pairs among them | 44,100 |
  | | **33,036x** |

  Given a neighbour index the clusterer now iterates the evidence. This changes the **route**, not
  the verdict: a pair with no evidence scores 0, below any non-zero threshold, so it could never
  have been an edge. The index is deliberately ignored when `coRetrievalThreshold` is 0, where a
  non-evidence pair *can* pass and the shortcut would genuinely narrow the search rather than
  merely speed it up.

  Two consequences follow. Vector resolution becomes **lazy** — it was O(n) DB round-trips at
  0.58 ms/row paid up front, 76 s for a 130k partition before a single pair was compared; only rows
  appearing in a candidate pair need one now (11,670 resolved instead of 130,335). And a seed with
  no evidence at all is skipped before its vector is fetched, since it could only ever produce a
  one-row group.

  | population | before | after |
  |---|---|---|
  | surfaced (15.6k rows) | 30 s | **7.0 s** |
  | full backlog (130,482 rows) | >600 s (timed out) | **6.6 s** |

### Added

- **`consolidate --themes --backlog`.** Themes can now cluster the never-surfaced majority of the
  corpus — 130,482 rows against 15,610 — which only became affordable with the change above. Like
  the semantic sweep, it bypasses `themeWindow`: a 50,000 cap over a 130k backlog truncates to the
  newest third and then looks converged.

## [0.33.6] — 2026-08-10

### Fixed

- **Theme co-retrieval evidence was filtered by the WORKER's project id, not the cluster's.**
  `loadDreamInputs`' `projectId` filters the recall *event's* `project_id` — the project a query was
  made from — against whatever the caller passes. The theme pass passed `opts.projectId`, which is
  the worker's own id and is `default` on a normal install. Observations carry their own
  `project_id`, and `findThemeClusters` already partitions candidates by `(project_id, branch)`, so
  cross-project evidence cannot produce a cross-project cluster — membership is enforced downstream
  either way.

  So the filter never scoped evidence to the cluster's project. It scoped it to recalls tagged
  `default` (16.4% of the audit log) and discarded everything else, **including every
  the two busiest projects' (16.8% and 3.9%) recall** — clusters in the busiest projects
  were scored on evidence that excluded their own project.

  | co-occurrence pairs | count |
  |---|---|
  | `projectId='default'` (before) | 20,321 |
  | unfiltered (after) | **49,395** |

  On the live corpus: 18 clusters instead of 16, and the new candidates are the busiest projects' own
  work — exactly the projects the filter was suppressing.

## [0.33.5] — 2026-08-10

### Fixed

- **Themes reported "0 considered" on every run, and could never have reported anything else.**
  Not a quiet corpus and not a broken clusterer — run against live data with production
  dependencies, `findThemeClusters` returns clusters perfectly well. The pass had converged on a
  fixed point of its own making: a declined cluster is remembered for a week so the judge is not
  re-asked the same question every tick, while candidates came from dedup's 5,000-row
  **global-recency** window — so the only clusters still visible were the ones already refused.

  | window | rows | clusters found | **not already declined** |
  |---|---|---|---|
  | 5,000 (before) | 5,000 | 10 | **0** |
  | 50,000 | 15,585 | 16 | **7** |

  Zero, by construction, permanently. `themeWindow` is now its own setting
  (`CAPTAIN_MEMO_QM_THEME_WINDOW`, default 50,000) instead of borrowing dedup's. The wider walk
  costs 30 s against 4 s — coarser than the semantic pass because theme partitions are
  `(project, branch)` rather than per-session — and is affordable because the clusterer yields.

  **Live result: 4 themes written on the first pass** (5 considered, 1 declined); themes went from
  2 to 7 live.

- **An abort inside the cluster walk was invisible.** It returned `[]`, `runThemePass` never
  entered its loop, and the run recorded `0 considered, aborted=false` — indistinguishable from a
  corpus with nothing to propose. Third instance of that same reporting bug in this release series.

### Notes for tuning

Of 20,040,228 in-scope pairs on the reference corpus, 9,933 pass the co-retrieval gate and only
**427 pass cosine 0.93** — cosine is the binding constraint for themes, not the evidence gate. 68
pass both; the merge guard and the cross-session rule reduce that to 12 edges and 16 clusters.

## [0.33.4] — 2026-08-10

### Added

- **`consolidate --semantic --backlog` — a one-off sweep that can reach the 88% of the corpus no
  pass has ever seen.** Both candidate queries require `surfaced > 0`: folding targets what
  actually reaches you, and a never-recalled row bloats nobody's context. On a mature corpus that
  gate hides most of the collection — 118,471 of 135,060 observations on the reference corpus had
  never surfaced. Measured at cosine 0.94:

  | population | rows | groups | foldable | time |
  |---|---|---|---|---|
  | surfaced only (steady state) | 15,565 | 82 | 90 | 9.9 s |
  | everything (`--backlog`) | 134,016 | 3,005 | 4,035 | 247 s |

  Opt-in per run, never a new default: 247 s is far too much for a recurring idle pass, and it is
  a one-time backlog — once folded, duplicates accrue only as fast as new observations arrive.

  **Live result:** archived 1,007 → 4,955 — **3,948 duplicate observations folded** against 4,035
  predicted, with health sampled once a second throughout and **0/300** failures. Reversible with
  `captain-memo dedup --undo`.

### Fixed

- **The sweep aborted on its first breath, and reported it as "nothing to fold".** `shouldAbort`
  fires whenever ingest is queued, which on a working machine is nearly always, so the walk gave up
  32 rows in — every time. A *scheduled* pass should step aside; there is always another tick. An
  operator-typed sweep over 134k rows never finishes that way, and yielding (321 ms worst stall) is
  what protects the engine, not abandoning. Worse, the abort happened inside `candidates()`, so the
  slice's own loop never ran and the run recorded `0 scanned, aborted=false` — indistinguishable
  from a clean corpus. Both fixed: sweeps are exempt from ingest preemption, and an abort inside
  the candidate walk is now recorded and logged.

- **Steady-state bounds a sweep must not inherit.** `semanticMaxGroups: 200` made it re-scan 134k
  rows fifteen times over to fold what a single scan had already found; `semanticWindow: 50,000`
  silently truncated the backlog to its newest third, so the sweep converged after 1,031 rows with
  ~3,000 still foldable further back. Both are steady-state safety caps and are now lifted for a
  sweep only.

## [0.33.3] — 2026-08-10

### Fixed

- **The semantic fold pass shared dedup's 5,000-row window, and therefore found nothing — ever.**
  `sameSessionCandidateRows` took the 5,000 most-recently-surfaced rows *globally*. Duplicates are
  same-session by construction, so both halves of a pair must land in the window together — and a
  global recency slice across 143 projects reduces each one to a sliver in which no session keeps
  two rows. Measured on a 135k-observation corpus at cosine 0.94:

  | window | rows scanned | groups | foldable rows |
  |---|---|---|---|
  | 5,000 (shared, before) | 5,000 | **0** | 0 |
  | whole eligible population | 15,565 | **82** | **90** |

  The two walks have different shapes, which is why sharing one constant was wrong: dedup groups
  the surfaced set as a single O(n²) population, so its 5,000 is a measured compromise; the
  semantic finder buckets by `(session, project, branch)` first and sessions are small, so its cost
  is near-linear in rows. The eligible population is only ~15k, so the honest window is all of it.
  New `CAPTAIN_MEMO_QM_SEMANTIC_WINDOW` (default 50,000) is a safety cap, not a target — it exists
  so a corpus ten times this size still cannot wedge a pass. Cost 9.9 s with a 235 ms worst
  event-loop stall, affordable only because the finder yields as of 0.33.2.

  Rejected on measurement and recorded so it is not retried: per-project fair share of the same
  budget. With 143 projects an equal split gives the busiest project 34 rows instead of 5,000 —
  1,599 rows scanned, 6 groups, worse than the bug. Splitting a budget is not the fix when the
  budget itself was the mistake.

### Known, unfixed

- **87.7% of observations are invisible to every housekeeping pass.** Both candidate queries
  require `(from_auto + from_search + from_drill) > 0`, and on the reference corpus 118,471 of
  135,060 observations have never been surfaced. Everything above is found within the 15,565 that
  have. Unlocking the rest is a larger change and is not attempted here.
- Themes additionally require co-retrieval evidence; their "0 considered" is not yet explained.

## [0.33.2] — 2026-08-09

### Fixed

- **Housekeeping blocked the engine thread for up to 49 seconds.** Running `captain-memo
  consolidate` on a 135k-observation corpus took the worker down: `/health` reported `engine
  unresponsive 48965ms (idle)`, `/stats` timed out, and writer RPCs 503'd. The CLI's "socket
  connection was closed" was a symptom — its `/stats` poll hit a wedged engine, not a dead one.

  The cause is that `findThemeClusters`' cost is **inverted**. Its seed loop breaks at
  `maxClusters`, so finding clusters is cheap and finding *nothing* is the worst case — nothing
  stops it walking every seed against every candidate. Measured on a copy of the live corpus,
  same input: **928 ms when 5 clusters are found, 10,747 ms when none are** (2,359,673 pairs,
  largest partition 1,999 rows). A corpus that reports "0 considered" every run — which this one
  does — paid the worst case every time, synchronously, past the 5 s heartbeat window.

  Both finders now **yield**: `findThemeClusters` and `findSemanticGroups` breathe every 32 rows
  in both synchronous loops (vector resolution and the pair walk) and honour `shouldAbort`, so
  ingest preempts them — the pattern `runQmDedupSlice` already used. Fixing only the theme walk
  left 14 of 90 health checks failing; the semantic finder is the same defect in the sibling pass,
  and they share a forced tick.

  The theme walk also now tests **co-retrieval before cosine**. The two are a pure AND so the
  verdict is unchanged, but co-retrieval is one map lookup against 1024 multiply-adds and is far
  the more selective (427k pairs of evidence against the 2.36M a window compares).

  After, same input: **10,747 ms → 604 ms, worst event-loop stall 18 ms**. Re-running live the
  exact command that broke it, sampling health once a second for 90 s: **0/90 failures**.

- **`consolidate --semantic --for 30m` also ran the theme pass.** `--for` armed a global forcing
  flag that the recurring timer applied to both passes — model calls included — every 30 s. The
  one-shot start already honoured `pass=`; only the window did not.

## [0.33.1] — 2026-08-09

### Fixed

- **`doctor`'s `worker config` line reported the CONFIGURED provider chain as though it were the
  live one.** It reads `worker.env` and never asks the worker, so after a runtime failover it would
  print `summarizer=claude-oauth` while the worker had been serving `agy` for hours — the same
  green-line-hides-the-truth failure the 0.33.0 displays were added to close, one check further
  down the page. It now names the running provider and the demoted ones whenever they disagree, and
  WARNs instead of PASSing.

### Changed

- **The summarizer verdict is an exported pure function (`summarizerVerdict`) with unit tests.** It
  had grown to four states — never built, exhausted at runtime, cooling down, running (clean / on a
  fallback) — inline and untested, in a file whose whole convention is extract-verdict-then-test.
  Six tests now pin the wording that matters, including that a runtime exhaustion must NOT say "the
  worker built no summarizer" (a boot-time diagnosis for a death at hour 30), and that a worker
  healthy on its fallback is never green. Cooling down after a failover now also says the SUCCESSOR
  is the one failing, rather than reading as the original provider's problem.

## [0.33.0] — 2026-08-09

### Added

- **The summarizer provider chain now fails over at RUNTIME, not only at boot.** 0.32.0 probed
  `CAPTAIN_MEMO_SUMMARIZER_PROVIDER`'s ordered chain once at startup and committed to the winner for
  the worker's lifetime — deliberately, because per-call failover on subprocess CLIs is easy to get
  wrong. The gap that left: an OAuth token that expires at hour 30 turns every later batch into a
  401, and every one of those observations was dead-lettered even though the next provider in the
  chain could have summarized them fine. The worker ran for days looking healthy and distilling
  nothing.

  A provider that fails in a provider-shaped way is now retired and the next entry takes over, with
  the batch requeued rather than discarded.

### Changed

- **`permanent` is now a verdict about the PROVIDER, not always about the data.** `summarize()`
  failures classified `permanent` used to go straight to `markPermanent()` — dead-lettered, gone. A
  failure to *reach* a provider is not a judgement about the observation, so the requeue-or-
  dead-letter decision moved to AFTER the failover attempt: a replacement provider means requeue
  **without** a retry increment; an exhausted chain means dead-letter exactly as before, so one
  genuinely poisoned row still terminates instead of wedging the queue head.

- **The classifier can tell 401 from 400.** `classifySummarizeFailure` lumped every 4xx into
  `permanent`, which would have retired a working provider over one malformed request. New
  `isAuthShapedFailure()` splits out the provider-fatal shapes — 401/403, and statusless "no OAuth
  token" / "command not found" / ENOENT for the subprocess providers — keeping status authoritative
  exactly as the classifier does (a 400 whose body happens to contain the word "authentication" is a
  bad request, not an auth failure). Auth-shaped demotes immediately; other permanents demote only
  after three consecutive batches.

- **The summarizer transport is now a stable indirection.** The theme judge, the promotion judge and
  `/remember`'s frontmatter `generate` each captured `opts.summarizerTransport` — at boot for the
  first two, per request for the third. A failover would have swapped the summarizer and left all
  three calling the dead provider: green dashboard, dead feature. One wrapper that delegates to the
  current transport makes every existing consumer follow the swap.

### Anti-flap rules (deliberate, not omissions)

- A demoted provider is **never re-selected** in a running worker: no cooldown-then-retry, no health
  re-check, no re-promotion. A wedge loop between two half-broken providers is worse than one honest
  dead summarizer. A restart re-walks the whole chain.
- **Chain exhausted ⇒ summarizer disabled** plus the loud doctor FAIL, rather than looping.
- `last_error` survives the new provider's first success — the demotion is history worth showing.
- A failover clears the dead provider's overload backoff: the successor does not inherit a
  ten-minute cooldown earned by the API it replaced.

### Diagnostics

- `/stats.summarizer` reports the provider running **now** (not the configured head) and gains
  `demoted[]` — `{provider, reason, at_epoch}` — alongside 0.32.0's `skipped[]`. The two are
  different failures: skipped never started, demoted was working and then died.
- `doctor` no longer prints a green line for a worker running on its fallback. A failover is a WARN
  naming the demoted provider, the reason and the time; a runtime chain exhaustion is a FAIL that
  says so, instead of the boot-time "no usable credentials" message that would have been false.
- `/promote/slice` answers 503 with the real reason after an exhaustion, instead of 500ing on a
  transport that rejects.

## [0.32.0] — 2026-08-09

### Added

- **`CAPTAIN_MEMO_SUMMARIZER_PROVIDER` accepts an ordered chain.** `codex,claude-oauth,agy` means
  "prefer codex, else Claude, else agy". At boot the worker walks the list, probes each candidate,
  and the **first one that can actually run** becomes the summarizer for that worker's lifetime.

  A comma used to be an *error* here — it fell back to `claude-oauth`, which on a box with no Claude
  login summarized nothing. A single value keeps exactly its previous meaning, so every existing
  `worker.env` is unaffected, and the existing variable is extended rather than joined by a second
  one (two flags that can contradict each other is the problem, not the solution).

  **Why this exists:** the summarizer's model chain only ever protected against one failure mode
  (`model_not_found`). A `claude-oauth` token expiry, or a 401, still stopped observations and every
  cross-AI capture source dead — on a host with perfectly good `codex` and `agy` transports sitting
  idle. This closes that at the layer where it belongs.

  **Deliberate scope — probe-at-boot, NOT runtime failover.** `codex` and `agy` are subprocess CLIs
  whose failures are exit codes and stderr strings, where "not logged in" is not reliably
  distinguishable from "flag renamed" or "binary missing". Misclassify once and you either burn the
  chain on a transient or wedge on a dead provider. A static choice is honest; doctor already FAILs
  loudly when the summarizer is dead, and a restart re-walks the list. Switching provider
  *mid-lifetime* (a token expiring at hour 30) needs cooldown and in-flight-batch handling and is
  explicitly left as its own piece of work.

  Probes are **structural** — token present and unexpired, binary on PATH, endpoint or key set —
  not a live model call: a real call against codex or agy spawns a subprocess and costs seconds plus
  tokens at *every* worker start. The common case, a healthy first entry, costs one cheap check, and
  entries after the first success are never probed at all. The trade is stated in the code: a
  provider whose binary exists but is logged *out* is still selected and fails at first use, where
  doctor reports it.

  A pinned `CAPTAIN_MEMO_SUMMARIZER_MODEL` binds to the **head** of the chain only. Handing a Claude
  slug to `codex exec` is an instant 400, so later providers use their own defaults — the same class
  of mistake as the judges passing a literal `'haiku'`, one layer up.

  One bad entry costs that entry, not the chain: `codex,gpt4,agy` runs `codex -> agy` and warns.

### Changed

- **doctor WARNs when a preferred provider was skipped**, naming which and why. An ordered chain can
  be perfectly healthy and still not be the provider you asked for — `codex,claude-oauth` quietly
  serving claude-oauth because codex is not installed is exactly the state a green line would hide.
- **`/stats.summarizer.provider` now reports the provider actually SELECTED**, plus `skipped[]`. It
  previously re-resolved the env var, which with a chain is no longer ground truth for "which one is
  running?" — the very question that field's own comment says it exists to answer.
- The claude-oauth boot line no longer prints `token expires in ~150090216061 min` for an
  env-supplied token (which carries no visible expiry); it says so instead.

## [0.31.1] — 2026-08-09

### Fixed

- **The summarizer's fallback chain was entirely dead — it had no fallback at all.** Both entries of
  `DEFAULT_SUMMARIZER_FALLBACKS` (`claude-haiku-4-6`, then the "safe" `haiku` alias) return **404**.
  If the primary ever became unavailable the summarizer would build nothing, and with it go
  observations and all cross-AI capture — the exact failure doctor already FAILs on ("provider has no
  usable credentials, so the worker built NO summarizer").

  Probed against `api.anthropic.com` with this account's own OAuth credentials:

  | model id | |
  |---|---|
  | `claude-haiku-4-5` | 200 — primary |
  | `claude-haiku-4-5-20251001` | 200 |
  | `claude-sonnet-5` | 200 |
  | `claude-sonnet-4-5` | 200 |
  | `claude-haiku-4-6` | **404** — was fallback #1 |
  | `haiku` | **404** — was fallback #2 |
  | `sonnet` | **404** |

  The load-bearing error is the "safe alias" assumption: **api.anthropic.com resolves full model ids
  only**, so no bare alias can ever serve as a last resort. It is the same root cause as the promotion
  and theme judges passing a literal `'haiku'` and therefore never once reaching a model (0.39.0).

  The chain now degrades along two independent axes — a **date-pinned build** of the same model
  (survives an alias being retired), then a **different family** (survives haiku being unavailable
  outright): `['claude-haiku-4-5-20251001', 'claude-sonnet-5']`. Sonnet costs more per token and only
  ever runs when the cheap path is already broken; a dearer summary beats none.

  **Known gap, not fixed here:** fallback is within ONE provider. `CAPTAIN_MEMO_SUMMARIZER_PROVIDER`
  takes a single value, so a claude-oauth token expiry still stops the summarizer even on a host with
  working `codex` or `agy` transports configured. A provider-level chain is the natural next step.

## [0.31.0] — 2026-08-09

### Added

- **`captain-memo promote --shadow` — evaluate the promotion judge against real observations, writing
  nothing.** Promotion has always shipped OFF, modelled on Quartermaster ("opt-in, shadow-test, then
  decide"), and the soak was never done. Doing it found the feature inert three times over, each
  failure wearing the mask of a valid negative result.

  1. **No memory of "no".** `runPromotionSlice` stamped `promoted_at` only on a successful WRITE, so a
     judged-and-declined row stayed NULL and the candidate query — `ORDER BY created_at_epoch DESC
     LIMIT n` — returned the identical head next tick. Measured: **12,103 candidates, 0 promoted**, and
     at 5-per-run on a 6h timer the backlog is never reached at all. Migration v22 records the same
     defect on the *theme* path in its own words: *"279 clusters considered, 279 declined, 0 written —
     the same 5 clusters judged 56 times."* v23 gives promotion what v22 gave themes.
  2. **The judge had never called a model.** It passed `model: 'haiku'` — a literal that goes on the
     wire as a model id and 404s, then walks the chain to `claude-haiku-4-6`, which 404s too.
     `memory-writer` passes `model: ''` ("transport resolves its own chain") and works. `theme-judge`
     had the identical bug — so v22's 279 clusters were never declined, they were never judged.
  3. **Every failure read as "nothing qualified".** Five `return []` paths — transport error, missing
     text block, unparseable JSON, schema mismatch, genuine empty — collapsed into one value. Harmless
     while nothing recorded the answer; once a decline is stamped, one truncated response permanently
     retires 20 observations that were never judged. Now `JudgeOutcome`: `ok:false` means we learned
     nothing and the slice stamps NOTHING. It earned this on the first live run, surfacing the 404
     instead of silently declining 60 rows. (`max_tokens` was also 1500 against verdicts carrying full
     distilled bodies — truncation at ~3 survivors, into that same hole. Now 8000. And
     `sourceObservationId` is coerced, because the model quotes it and a strict `z.number()` rejected
     entire batches over one pair of quotes.)

  `POST /promote/slice` (60s ceiling, same as `/remember` — one model call, not a corpus scan) and
  `POST /promote/shadow-report`. The CLI loops one slice per request, so progress is visible and
  Ctrl-C loses nothing. `--re-judge` re-runs the rows already in the ledger, which is the only way to
  compare two prompts on identical input; without it "re-run the shadow" silently judges the *next*
  batch and measures nothing.

### Changed

- **`CAPTAIN_MEMO_PROMOTE_ENABLE` is one knob with three values** — `'1'`/`'on'`, `'shadow'`, and
  anything else off. Two flags could contradict each other; this cannot, and a typo still fails to
  "didn't run" rather than "ran unsupervised against your memory dir".
- **The promotion judge's prompt is rewritten against measured behaviour.** The original said "MOST
  observations are NOT worth promoting; be selective" and kept **44%** — so a stronger adjective was
  never the fix. It now carries one decision test ("useful in six months to someone who doesn't know
  what happened this week?"), the anti-patterns actually observed in the shadow run, and a base-rate
  anchor.

### Measured

Paired re-judge over the identical 80 observations, plus a control run of the same prompt twice:

| | keep rate | agreement |
|---|---|---|
| original prompt | 35/80 (44%) | — |
| tuned prompt, run 1 | 33/80 (41%) | **70%** vs original |
| tuned prompt, run 2 | 36/80 (45%) | **94%** vs run 1 |

The judge is **stable** — 94% self-agreement, so shadow measurements are trustworthy and the 30%
churn between prompts is a real effect, not noise. The tuning worked on *composition*: every named
anti-pattern flipped to decline (`hourly SLA-breach monitoring loop`, `schedule async checkpoint for
Task 2`, `multi-phase investigation workflow`), while durable references stayed (`VSOL driver
webaccess_ip fields`, `RC-probe gates capability by CLI version`).

It did **not** move the *rate*. ~44% holds against an instruction of 15%, and 44% of 12,103 is ~5,300
new memories against a curated corpus of 812. **Promotion therefore stays OFF.** Controlling the rate
needs a structural cap, not better wording — that is the next piece of work, and this harness now
measures it in an afternoon rather than a week.

## [0.30.12] — 2026-08-09

### Changed

- **`remember` no longer silently folds one memory into another. It reports and lets you decide.**

  A write used to become an in-place update of a *different* memory whenever semantic similarity
  cleared a threshold — and that update is an LLM rewrite of the existing body with **no backup, no
  ledger and no undo**. The project's other auto-merge, Quartermaster, ships disabled by default,
  reversible via `--undo`, behind a `merge_events` ledger. This one had none of the three and was on
  by default.

  Measurement is what settled it. Across the live 812-memory corpus, cosine to the nearest OTHER
  memory: **max 0.9554, p99 0.9326, p95 0.8983, p90 0.8781, p50 0.7909** — while the gate sat at cos
  0.98875. Against today's corpus it would fire **zero times**. (It cannot be shown it *never* fired:
  a fold consumes the pair that would evidence it.) Meanwhile the duplicates it existed to catch are
  right there, just below it: `aj_table_gen_param_binding_bug` vs `aj_table_gen_bound_params_fatal`
  (0.9554), `bump-deploy-version` vs `bump_erp_version` (0.9479), `no_fa4_icons` vs `use_fa6_icons`
  (0.9389), `sql-insert-null-coercion-trap` vs `null-binding-trap` (0.9323).

  So it was a feature that did nothing, and whose only way of doing something was destructive.
  Simply lowering the number would have switched on an unlogged LLM rewrite for the first time.

  Now:
  - a **fold** happens only on an explicit **filename collision** — you reused that slug, so the
    intent is unambiguous. Unchanged behaviour.
  - **semantic similarity is advisory**. The memory is written as asked, and the response carries
    `near_duplicate: { path, doc_id, score }`. Surfaced by the CLI and the MCP tool, not just in the
    JSON — a report nobody sees is the same dead end as a fold that never fires.
  - `CAPTAIN_MEMO_REMEMBER_DEDUP_THRESHOLD` now gates that **report**, and moves `0.99 -> 0.93`,
    sitting in the measured gap between related material (p95 0.8983) and true duplicates (0.93+).
    A false positive now costs one line of output instead of editing a memory you never named.

  **Note for anyone running promotion** (`CAPTAIN_MEMO_PROMOTE_ENABLE=1`, off by default): the
  promotion judge supplies `type`/`name`/`description` but no `slug`, so promoted memories never
  collide by filename and were relying on the semantic fold for idempotency. They now get an advisory
  instead — which nothing reads in a background job. If you enable promotion and see duplicate
  promotions, give it a deterministic slug; that restores idempotency through the explicit path.

## [0.30.11] — 2026-08-09

### Changed

- **The dedup threshold is now a real cosine, and says so.** `remember` decides whether to fold into
  an existing memory by comparing a similarity score against `CAPTAIN_MEMO_REMEMBER_DEDUP_THRESHOLD`.
  That score was `1 - L2distance` straight out of `vec0` — which is *monotonic* with cosine, so it
  ranked correctly and nothing ever looked broken, but it is **not** a cosine. On unit vectors L2
  spans `[0,2]`, so `1 - L2` spans `[-1,1]`, and the documented `0.85` gate was actually firing at
  **cos 0.98875** (`d = 1 - 0.85 = 0.15`, `cos = 1 - d²/2`). A constant that reads "85% similar" and
  behaves like 99% is a trap for whoever tunes it next.

  `searchMemory` now converts properly via a named, tested `cosineFromL2()`, and the default moves
  `0.85 -> 0.99` so the **behaviour is unchanged** — a hair stricter, deliberately in the safe
  direction. A fold REWRITES an existing memory through an LLM, so a false positive silently edits an
  entry the caller never named; fewer merges is the right way to be wrong.

  Verified live, gate unchanged: identical text under a new slug still folds (`updated`), genuinely
  different text still creates. Converted in the query rather than re-declaring the table with
  `distance_metric=cosine`, which would mean re-inserting all 153,884 vectors and rebuilding the IVF
  centroids to recover a number that is exactly derivable for free. Safe to change because the score
  has exactly one consumer — the dedup gate — and is not a search ranking or part of any response.

  The conversion is exact only for **unit** vectors. That holds today (voyage-4-lite returns
  normalized embeddings; 500 random rows from `vec_chunks_p` all measure L2 norm 1.000000) and is now
  documented as a contract of the embedder rather than a happy accident.

## [0.30.10] — 2026-08-09

### Fixed

- **Corrects 0.30.9's account of why `/remember` was slow, and one wrong claim in a code comment.**
  The 60 s ceiling itself stands and was necessary — the slow path really does measure 9.3–14.0 s
  against a 10 s deadline. What 0.30.9 got wrong was the *reason*, and it published a table that
  invites the wrong conclusion.

  0.30.9 tabulated create-vs-update against **body size**. Size is not the variable. Those "create"
  figures (1.8 / 2.1 / 2.9 s) were taken with `description` omitted, so every one of them included a
  `fillFrontmatter` LLM call; the spread between them is model-latency noise, not cost scaling with
  bytes. Re-measured with `name` + `description` + `slug` all supplied, so no model call runs at all:

  | path | measured |
  |---|---|
  | create, frontmatter supplied, 4 back-to-back distinct 12 KB bodies | **0.67 / 0.69 / 0.76 / 0.82 s** |
  | create, `description` omitted (`fillFrontmatter` runs) | 2.1–10.6 s, high variance |
  | update (`mergeBody` runs) | 9.3–14.0 s |

  So the storage work — dedup embed, vector search over a 149k-chunk corpus, chunk, embed, index — is
  **~0.7 s and flat in body size**. Everything above it is one or two model calls.

  **What actually triggers the slow path.** `findUpdateTarget` returns an update target on a filename
  collision *or* on semantic similarity `>= 0.85` (`DEFAULT_REMEMBER_DEDUP_THRESHOLD`) within the same
  directory, and an update runs `mergeBody` — an LLM call carrying BOTH bodies and generating up to
  1200 tokens. A brand-new memory that merely *resembles* an existing one therefore silently becomes a
  merge into it, at ~9 s. That is the behaviour worth knowing, and it is what the earlier benchmark was
  really measuring: every body in it was near-identical text, so each write matched its predecessor.
  With genuinely distinct bodies the alternation vanishes entirely.

  Also corrects `findDocumentsByBasename`'s comment, which claimed passing `channel` "hits
  idx_documents_project_channel and narrows 148k documents to 813". It does not: that index is on
  `(project_id, channel)`, so constraining `channel` alone leaves the leading column unconstrained and
  the index unusable. Measured on 148,676 documents it is a full scan either way — **67.08 ms with the
  channel filter, 66.96 ms without**. The parameter stays because it is a correctness narrowing across
  channels; 67 ms is acceptable for a rare, confirmed, interactive delete.

## [0.30.9] — 2026-08-09

### Added

- **`captain-memo forget <doc_id|path>` — a memory could be written but never removed.** `remember`
  created and updated; nothing forgot. `ingest.deleteFile()` already did the whole job — drops the
  vectors, and the `documents` row cascades to `chunks` with `chunks_fts` cleaned by its own AFTER
  DELETE triggers — but it had no route and no command, so it was only ever reachable from the file
  watcher.

  **Deleting the `.md` by hand does not unpublish a memory**, which is the trap this closes: the
  document, its chunks and its vectors stay indexed and keep answering searches, so the entry lives
  on with no file behind it. `maintenance` prunes only orphaned *vectors* (the reverse case) and
  reindex does not drop documents whose source has vanished. The only workaround was to overwrite the
  body via another `remember` and leave a husk.

  ```
  POST /forget { doc_id | path, dry_run }
  captain-memo forget <doc_id|path> [--path] [--dry-run] [--yes]
  ```

  Deletes the file too, deliberately — left on disk under a watched directory it is re-indexed on the
  next tick and the memory comes back. Index first, file second: the reverse can leave a document
  indexed with its source already gone if the process dies between the two, which reads to every later
  search as a live memory that cannot be opened. Only ever deletes something the index already knows
  about, so this is not a file-deletion primitive for any path the worker can reach. Confirms by
  default and prints what it is about to remove; a basename resolving to two documents is refused with
  both candidates rather than guessed at.

### Fixed

- **`capture:<source>` called a working source dead.** `events_ingested` arrived as
  `ALTER TABLE ... NOT NULL DEFAULT 0`, so every row written before it reads back as "this session
  produced nothing" — exactly what `ingestedSessions()` counts. A source last captured *before* that
  migration is pinned at 0 however well it worked, while one captured after gets real counts and
  passes; that is the only difference between them. Where this was found, two sources sat at 0 while
  the corpus already held **246** and **15** of their observations. The printed remedy could never
  clear it either: `wasIngested()` skips any session whose marker is unchanged, so `capture backfill`
  never re-extracts those files and never recounts. The extractors were fine throughout.

  doctor now reads `observations.by_origin`, which `/stats` already sends; no worker change. An
  additive column default is not neutral — it asserts a value about history it knows nothing about, so
  it must never become a diagnostic's ground truth.

- **The hook-latency line named a deadline nothing had been measured against.** `over_deadline` is
  counted against the *caller's* `deadline_ms`, and the hook resolves `CAPTAIN_MEMO_HOOK_TIMEOUT_MS`
  from its own process env — Claude Code's. The worker never reads that key, so scraping `worker.env`
  for it answered a different question: **2000 there against the 10000 the hook was actually sending**.
  Symptom was `p95 2229ms · max 2350ms` reported as "0/26 over the 2000ms deadline", with the
  `p50 >= 0.8 x deadline` clause scored against a deadline that was not in force. `inject_latency` now
  reports `deadline_ms` (most-recent non-null in the window) and the verdict prefers it, falling back
  to the old lookup only for a worker too old to report it.

- **`/remember` had no deadline of its own.** `LONG_WRITE_PATHS` covers `/reindex` and `/consolidate`;
  everything else took the 10 s default, while `/remember` does an LLM frontmatter `generate` **plus**
  a semantic dedup search **plus** a chunk-embed pass. Measured on a 149k-chunk corpus with an external
  embedder, wall-clock at the endpoint:

  | body | create | update |
  |---|---|---|
  | 2 KB | 1.8 s | — |
  | 10 KB | 2.1 s | **14.0 s → 503 at 10.003 s** |
  | 30 KB | 2.9 s | **11.3 s** |

  Creates always fit; updates never did — an ordinary 30 KB update was a *guaranteed* 503, not an edge
  case. The timeout only abandons *main's* wait: the writer runs on and **completes** the write, so the
  caller was told "failed" about a write that had landed, which makes a retry duplicate work that
  already succeeded. Now `REMEMBER_DEADLINE_MS` = 60 s (env `CAPTAIN_MEMO_REMEMBER_MS`), ~4x the
  measured worst case. The same request returns 200 `updated` in 3.68 s.

  **Refines 0.30.8's note.** That release capped FTS query tokens and read the `/remember` timeout as
  one of its symptoms. The cap was real and its measurements stand, but this measurement was taken
  *with* the cap in place and the update still crossed the deadline: the dedup search was never the
  dominant cost on this path.

## [0.30.8] — 2026-08-08

### Fixed

- **A long query took the whole search path down, and the cost was hiding in the keyword half.**
  `searchKeyword` OR'd *every* token of a query into a single FTS5 `MATCH` with no cap. FTS5 unions
  one posting list per OR'd term **before** bm25 ranks anything, so cost is linear in token count and
  the ranking cannot rescue it — the common words whose posting lists span most of the index are
  exactly the ones being unioned.

  Measured on a 149,179-chunk corpus, `MATCH` alone with no embedding involved:

  | tokens | 2 | 30 | 60 | 120 | 250 |
  |---|---|---|---|---|---|
  | before | 271 ms | 1.06 s | 2.15 s | 4.93 s | **14.04 s** |
  | after | — | 626 ms | 712 ms | 688 ms | **656 ms** |

  That is ~54 ms per token, crossing the 10 s thread-RPC deadline at roughly 185 tokens. A 1 KB body
  is about 170 tokens, so `POST /search/all` with one measured **10,003 ms and returned 503
  `thread_rpc_timeout`** — the 10,003 being the deadline itself rather than the work finishing. The
  same path is why `/remember` timed out when updating an existing memory with a large body: that
  update runs a dedup search over the body.

  Queries are now deduped and capped at 32 tokens, chosen longest-first because token length is a
  cheap proxy for selectivity, with the original word order preserved. Retrieval quality is
  unaffected in practice: a distinctive term buried in 500 stopwords still ranks first, and there is
  a test asserting exactly that.

## [0.30.7] — 2026-08-08

### Fixed

- **Backup and restore were completely broken on Windows.** GNU tar reads an absolute `C:\…` path
  passed to `-f` as a REMOTE `host:path` spec — so it tried to `rsh` to a host called "C" and died
  with `Cannot connect to C: resolve failed`. The MSYS2 tar shipped with Git for Windows additionally
  mangled backslashes in `-C` into `C\:\Users\…`. Every Windows user was affected; there was no
  workaround short of copying the data directory by hand.

  Fixed by naming the archive by **basename** with `cwd` set to its directory, and rewriting `-C`
  paths to forward slashes **on Windows only** — a backslash is a legal filename character on POSIX,
  so that rewrite must not happen there. Portable across GNU tar and the bsdtar Windows ships, unlike
  the GNU-only `--force-local`.

- **The repo-root cache kept negative lookups for a full minute.** `detectRepoRootSync` returns null
  both for "this is not a repository" and for "git did not answer within its 2 s spawn timeout", and
  `repoRootCache` cached that null for the whole 60 s TTL. One slow spawn under load therefore
  stripped `repo_root` from every worknote for a minute, silently disabling repo contention. Caught
  in the act: a full-suite run poisoned the cache for a directory that an uncached probe resolved
  correctly milliseconds later. Negative results now expire after 5 s (`REPO_ROOT_NEGATIVE_TTL_MS`).

Both were found while making the test suite pass on Windows, and both are genuine production bugs
rather than test problems. Verified on Windows at 1546 pass / 1 skip / 0 fail with `tsc` clean.

## [0.30.6] — 2026-08-08

### Fixed

- **Two of 0.30.5's new goose tests failed on Windows, and the tests were the thing that was wrong.**
  The adapter builds every path with `join()`, which is correct on all three platforms, but the
  assertions compared against hardcoded forward-slash strings — so the `windows-latest` CI runner saw
  backslashes and failed. Both expectations now go through `join()` as well. No change to shipped
  behaviour on any platform; 0.30.5's goose support was itself fine.

### Security

- **Cleared a high advisory in `nanoid`** ([GHSA-28wg-ghj8-5hjv](https://github.com/advisories/GHSA-28wg-ghj8-5hjv)
  — the non-secure generators can loop indefinitely on a negative `size`). It is a direct dependency;
  the floor moves from `^5.0.7` to `^5.1.16`. `bun audit` is clean again.

## [0.30.5] — 2026-08-08

### Added

- **goose is now a wired tool — `captain-memo connect goose`.** [goose](https://github.com/block/goose)
  is Block's open-source coding agent, and the eleventh surface to share the one local corpus. It has no
  non-interactive way to register an MCP server (`goose configure` is an argument-less TUI, `goose plugin
  install` takes git repositories only, `goose mcp <SERVER>` runs a *bundled* server), so the adapter merges
  a `captain-memo` entry into goose's own `config.yaml` — preserving your other extensions and goose's
  top-level `GOOSE_*` keys, and reporting `already registered` on a re-run without touching the file.

  Where that file lives differs per OS, because goose resolves it through the `etcetera` crate's
  per-platform app strategy: `~/.config/goose/` on Linux, `~/Library/Application Support/Block.block.goose/`
  on macOS, `%APPDATA%\Block\goose\config\` on Windows, and `$GOOSE_PATH_ROOT/config/` when that variable
  holds an absolute path. The adapter probes all of them and uses whichever already exists. The Linux path
  is verified against goose 1.45.0; the macOS and Windows layouts are derived from goose's and etcetera's
  sources and have not yet been seen on a real machine — which is why it probes instead of trusting one.

  The skill is deliberately **not** installed: `goose skills list` reads `~/.claude/skills/`, which belongs
  to Claude Code, and that already receives the skill from the plugin install.

- **`AGENTS.md`** — a short orientation file for AI agents contributing to this repository: runtime, the
  real commands, the `src/` layout, and the four conventions that are easy to get wrong (DCO sign-off, no
  build step, no casual dependencies, and the `.md`/`.mdc`-only discovery globs).

### Fixed

- **The tool-detection probe used `which` on every platform, and Windows does not have it.** The shipped
  equivalent there is `where.exe`, so the probe errored on **all** adapters under Windows and detection
  silently degraded to the config-directory check alone — a tool that was installed but not yet configured
  read as absent. Now branches on the platform.

## [0.30.4] — 2026-08-07

### Security

- **Cleared five advisories in transitive dependencies of `@modelcontextprotocol/sdk`** — two high,
  three moderate. `fast-uri` (host confusion via a backslash authority introducer, reached through
  `ajv`), `ip-address` (leading-zero octets decoded as decimal while resolvers read them as octal,
  plus two related trust-boundary misclassifications, reached through `express-rate-limit`), and
  `hono` (ReDoS in the CORS middleware, reached through `@hono/node-server`).

  Two of the three were already pinned here from an earlier clear-out, at `hono ^4.12.30` and
  `fast-uri ^3.1.3` — the new advisories simply moved past those floors, and `ip-address` had never
  been pinned. The overrides now sit at `fast-uri ^3.1.5` (a patched 3.x exists, so no major bump),
  `hono ^4.12.34`, and `ip-address ^10.4.0`. `bun audit` reports no vulnerabilities.

  Nothing in the source changed: the suite is 1520 pass / 11 fail before and after the bumps, the
  11 being pre-existing Windows-only backup failures measured against a pristine-master baseline.

## [0.30.3] — 2026-08-07

### Fixed

- **Compressed codex rollouts were skipped in total silence, so cross-AI capture stopped dead.**
  The codex capture source matched only `rollout-*.jsonl`. Newer codex writes its transcripts as
  `rollout-<ts>-<uuid>.jsonl.zst` under `~/.codex/sessions/YYYY/MM/DD/`, and those were ignored with
  no error, no warning and no log line — after a codex upgrade capture simply produced nothing,
  which from outside reads as "memory mysteriously does nothing".

  Compressed rollouts are now decompressed with the native `Bun.zstdDecompressSync` (no new
  dependency), and the session-id regex tolerates the `.zst` suffix so a compressed rollout keeps
  its identity instead of falling back to its path and re-ingesting forever. A rollout that matches
  the name pattern but cannot be read, decompressed, or parsed now **warns naming the file**, and so
  does one that parses but yields no turns — previously that case was recorded as ingested, which
  let `doctor` report healthy while nothing was captured.

### Added

- **`doctor` reports a capture source that should have captured something and did not.** The signal
  is deliberately narrow: sessions **newer than that source's capture cutoff** which produced
  nothing. Directory existence is not enough — one abandoned rollout from months ago would
  otherwise make a source permanently "active" and warn forever on a machine that does not use the
  tool. A fresh install is not an error either: the driver seeds a cutoff on its first tick, so
  pre-existing sessions are skipped by design, and the finding is a WARN whose remedy leads with
  `captain-memo capture backfill`.

- **`captain-memo connect claude-desktop`** wires the Claude Desktop chat app to the local captain
  over stdio, instead of a hand-edited `claude_desktop_config.json`. The entry names an **absolute**
  interpreter path: the app launches configured MCP servers with a minimal PATH, so a bare `bun`
  works in a terminal and fails silently inside the app. Windows Roaming is verified; the Linux path
  (`$XDG_CONFIG_HOME/Claude`, else `~/.config/Claude`) follows Electron's `userData` convention and
  is labelled unverified in the code until confirmed on a Linux box with the app installed.

  `docs/cross-ai-tools.md` gains a tier table so a new user can see which surface gives them what:
  Claude Code gets everything, Codex gets everything but auto-injection, and the chat app gets tools
  only — it has no hook surface, so recall there is tool-driven and there is no passive capture.

## [0.30.2] — 2026-08-03

### Changed

- **The vector index was 70% empty space, and queries paid to scan it.** vec0 allocates a
  fixed-size chunk per partition and scans whole chunks. Its default is 1024 vectors/chunk while
  `targetPerCluster` is 300, and real clusters are heavily skewed — measured on a live
  144k-vector store: min 1, median 120, max 3153. The result was 483,328 allocated slots for
  144,004 vectors, a median chunk 147/1024 full, and **1,325 MB of the 1,888 MB store empty**.

  Rebuilt at `chunk_size=128`, measured on a copy before anything live was touched, same probes
  and same centroids:

  | chunk_size | storage | p50 query | agreement with old index |
  |---|---|---|---|
  | 1024 (was) | 1888 MB | 62.7 ms | — |
  | **128** | **578 MB** | **36.4 ms** | **1.000** |

  Smaller *and* 42% faster with byte-identical results, because the query stops reading 7/8ths
  empty space.

  New stores get this automatically. Existing stores are re-laid by `captain-memo vacuum` — not
  by the background sweep, because `chunk_size` is fixed at CREATE time and `ALTER TABLE ...
  RENAME` is quietly destructive on a vec0 table (it moves the main table but not its shadow
  tables). The re-lay is copy-out/drop/recreate/copy-back in one transaction, which needs the
  exclusive lock `vacuum` already holds with the worker stopped.

### Fixed

- **`vacuum` reported savings the WAL had not delivered.** VACUUM rewrites the whole database and
  in WAL mode that rewrite goes *through* the WAL, but the command only checkpointed beforehand —
  so it printed "saved 1.17 GB" with a 734 MB `-wal` still on disk. It checkpoints afterwards now,
  and `fileSize()` counts `-wal`/`-shm` so the figure reconciles with `du`.

## [0.30.1] — 2026-08-03

### Fixed

- **The cross-AI capture tick blocked the engine thread for up to 2.5 s every minute.** `extract()`
  has no cursor, so a live session's whole file is re-parsed on each tick and the already-ingested
  prefix discarded. Measured on a real install: **2,486 ms** to re-extract every session (codex
  alone 1,670 ms of 105 MB). The tick was synchronous, so that was 2.5 s in which the worker could
  serve nothing — which is why `/stats` timed out at ~9 s while `/health` answered in 1 ms.

  The tick is async now and yields between sessions, after each one is recorded rather than
  between extract and record — a yield in that gap would let a shutdown land on a session that was
  parsed but not accounted for, and it would be re-parsed in full on the next boot. Overlapping
  ticks are skipped, not queued, since a yielding tick can now outlive its own interval.

  This redistributes the CPU rather than reducing it; total duty is unchanged at ~4%. What goes
  away is the stall. The underlying cursorless re-parse remains, bounded by live-session size.

- **The committed `plugin/dist/mcp-server.js` was stale after the version bump**, so the plugin
  reported the previous version. There is a test for exactly this and it caught it; the bundle is
  rebuilt.

## [0.30.0] — 2026-08-03

### Added

- **Clustered vector search (IVF), on by default.** Every vector query compared the query against
  *every* stored embedding — exact, and linear in corpus size. On a 143,720-vector store that
  measured **1166 ms p50**, for one leg of one search, before anything was ranked. The corpus is
  now grouped into clusters (one centroid per ~300 vectors) and a query reads only the nearest
  few. Switch off with `CAPTAIN_MEMO_IVF_ENABLED=0`.

  The trade is recall, so it ships measured rather than asserted — exhaustive scan as ground
  truth, 50 probes drawn at a fixed stride so they span the corpus rather than one ingest batch,
  k=10:

  | clusters probed | p50 | recall@10 |
  |---|---|---|
  | all (flat scan) | 1166 ms | 1.000 |
  | 8 | 27.2 ms | 0.858 |
  | **16** (default) | **47.5 ms** | **0.938** |
  | 32 | 95.2 ms | 0.978 |

  Defaulting it on is safe because it degrades to a no-op, not to wrong answers: nothing happens
  below 3,000 vectors, every query **also probes the not-yet-assigned partition unconditionally**
  so a half-built or abandoned index never silently loses a result, and below ~16 clusters the
  probe reads the whole corpus anyway. The approximation only bites once a store is genuinely
  large, which is exactly where the 25x is worth it.

  Recall figures are a mild over-estimate and say so: probe vectors are drawn from the corpus, so
  each has a guaranteed self-match, while a real query is embedded from typed text and has no
  anchor. Reported as measured, not adjusted.

- **The background build has two cadences, because one interval could not serve both phases.**
  A slice costs ~376 ms. At the old fixed 60 s that is 0.6% writer duty and **37 hours** to index
  143k vectors — so the feature appeared to do nothing for a day and a half, and the obvious
  response was to lower `CAPTAIN_MEMO_IVF_SWEEP_MS`. That is a trap: the sweep never terminates,
  it only runs out of new work, after which it rebalances forever at whatever cadence was left
  behind. Set to 2 s for a build and left there, it pinned a CPU core continuously.

  The sweep now runs at `CAPTAIN_MEMO_IVF_BUILD_MS` (2 s: ~19% writer duty, 143k vectors in
  ~75 min) while there is anything left to assign, then drops to `CAPTAIN_MEMO_IVF_SWEEP_MS`
  (60 s) once converged. Nobody needs to touch either knob.

- **`probeClusters` raised 8 → 16.** 8 was chosen by convention and never measured; it silently
  dropped one true neighbour in seven (recall 0.858). A whole recall — embed, both legs, fuse,
  boost, Tide — measures 509-674 ms end to end, so 16 costs under 4% of what a caller waits for.

- **Existing installs migrate themselves.** `add()` and `query()` operate only on the new
  partitioned table, so the background sweep copies the old `vec_chunks` corpus across — and it
  runs even when clustering is switched off, because otherwise a `=0` install would strand its
  entire corpus in a table nothing reads.

## [0.29.2] — 2026-08-02

### Fixed

- **The theme pass re-judged the same clusters forever.** A full night of consolidation produced
  75 runs, 279 clusters considered, 279 declined and nothing written — because every run examined
  the *same* five. Candidates come back in a stable order and the pass takes the first few, so it
  kept re-asking about its own head while everything behind it was unreachable.

  It now remembers what it has already ruled on and moves to clusters nobody has judged. Refusals
  expire after a week, since a cluster that gains members deserves a fresh look. Verified across
  three consecutive passes: five judged, then a *different* five, then correctly nothing left.

## [0.29.1] — 2026-08-02

### Fixed

- **Themes were discarding two-thirds of what they should have found.** The minimum cluster size
  was 3, borrowed from the folding path where "two is a pair, not a theme" is sound because the
  survivor already states the fact. For a theme it is backwards: the whole phenomenon is the same
  standing fact learned in one session and *again* in another weeks later, so two separate
  learning events **is** the signal. On the same corpus: 3 members yields 4 candidate clusters,
  2 yields 14.

- **A forced pass no longer abandons its turn.** `consolidate` skipped the idle wait but still
  stepped aside for any queued work — and on a machine in use the queue is rarely empty, so a
  forced pass could examine nothing at all and report zero. A forced run now waits for the coast
  to clear; a scheduled one still steps aside, since it comes round again shortly.

- **The stats panel could not tell "found nothing" from "never looked".** Both printed as
  `0 considered`, which reads as a claim about your corpus rather than about the scheduler. An
  interrupted pass now reads `skipped · ingest was busy`, and the Themes line shows its last run
  at all — previously it showed only a live count, so a pass running every tick looked dead.

- `--for` now ticks every 30 seconds while its window is open rather than inheriting the
  ten-minute background interval, which had made `--for 10m` worth about one extra pass.

### Known

- Themes currently consider only observations that have been **retrieved at least once** — on a
  large corpus that can be a small fraction of it. Widening that is not a matter of raising a
  limit: comparing every pair across a full corpus runs to over a billion comparisons. The route
  is nearest-neighbour search against the vector index instead of brute force, written up in
  `docs/specs/2026-08-02-theme-reach.md`.

## [0.29.0] — 2026-08-01

### Added

- **`captain-memo consolidate` — run the passes now, or force them for a window.** Consolidation
  waits for a quiet machine, which on a machine in daily use can mean hours. This is the lever for
  when you want to watch it happen, verify a change, or clear a backlog before a demo.

  ```
  captain-memo consolidate               # both passes, now
  captain-memo consolidate --themes      # one pass
  captain-memo consolidate --for 30m     # keep forcing for a window
  ```

  `--for` opens a window during which every scheduled tick skips the idle wait, so the backlog is
  worked down back-to-back rather than one pass and then silence. It expires by itself, is capped
  at four hours, and the stats panel reads `forcing · every tick for the next 29m` while it holds.

  This overrides **scheduling only**. Protected rows stay untouchable, project and branch scope is
  still enforced, every similarity guard still runs, a pass still yields the moment new work
  arrives, and a pass already running is reported rather than started twice.

## [0.28.2] — 2026-08-01

### Fixed

- **Semantic folding never folded anything.** It grouped candidates by session alone — but a
  session is not a scope. Switching repositories mid-session is ordinary, and one real session
  spanned 27 project/branch pairs across 1,564 observations. The finder emitted groups whose
  members belonged to different projects, the writer correctly refused every one of them, and
  the pass reported "scanned 10, folded 0" indefinitely. Nothing in the counters distinguished
  *found nothing* from *found things the writer will always reject*.

  Folding now partitions by project and branch as well as session — the same scoping themes
  received earlier today, which folding was missed on.

## [0.28.1] — 2026-08-01

### Fixed

- The last of the Windows CI failures. `reclaims disk` was timing out rather than failing: it
  inserted 2,000 rows and then vacuumed, which the runner's disk could not finish inside the
  30-second limit. 600 rows proves the same behaviour decisively (876 KB down to 24 KB) and runs
  in about a second. With this the Windows leg is green for the first time in months.

## [0.28.0] — 2026-08-01

**The Captain now consolidates its own memory.** Everything below shipped in one day as a run of
patch releases; this is the version that names what they add up to.

Until now the corpus only ever grew. Duplicates piled up, the same fact got re-learned in session
after session, and nothing ever tidied it. The housekeeping passes existed but were opt-in, which
in practice meant nobody had them — on the heaviest known install, version-supersede had recorded
**zero runs in two months**. Consolidation is now on by default, runs only when your machine is
idle, and every single thing it does is reversible.

### Added

- **Semantic folding.** Two observations that describe the same event in different words are now
  found and folded. Previously dedup gated on *title* similarity and only then confirmed with
  embeddings, which measured on a 124k-row corpus meant the embedding check never fired once — the
  title gate filtered everything first. Cosine now finds; every existing guard still applies.

- **Themes.** When the same standing fact is learned again in a *different* session weeks later,
  folding it would erase the evidence that it never stuck. Instead the Captain writes one theme
  stating the durable fact, with the originals archived beneath it and restorable. Clusters form
  only where semantic similarity **and** co-retrieval evidence agree — grouping by what you
  actually recall together, not merely by what shares vocabulary.

- **An idle scheduler.** The heavy passes wait for a genuinely quiet machine: nothing queued, no
  assistant mid-session, nothing recalled for thirty minutes. A busy week simply defers them.

- **`captain-memo theme list | show <id> | undo <id>`**, a **Themes view in `top`** (uppercase
  `T`), a **Housekeeping section** in `captain-memo stats`, and a **countdown** telling you when
  the next pass will start — or what is holding it back.

### Fixed

- The merge guard was inert on exactly the titles it existed for: dotted versions leaked their
  component digits, so any two version bumps sharing a `0` or a `1` looked like duplicates. Ten
  distinct releases sat in one group, one command away from collapsing into a single row.
- `captain-memo dedup --apply` folded rows the automatic sweep protects — the manual tool was
  more destructive than the automatic one.
- The supersede sweep never converged, re-proposing finished work every hour forever.
- Memory stability grew without a ceiling: a 45-day-old row had reached the equivalent of 32
  years, making it permanently un-forgettable. A migration brings existing rows back into range.
- "Top recalled" printed a number it was not sorted by.
- The Windows CI leg, red for months.

## [0.27.55] — 2026-08-01

### Changed

- **A theme now requires recall evidence, not just similar wording.** Themes shipped grouping by
  embedding similarity alone — but similarity groups everything that shares a vocabulary, which on
  a real corpus is most of a project. A candidate now joins a cluster only when **both** signals
  agree: it reads like the rest, *and* you have actually pulled them up together.

  The evidence comes from the recall audit log, which has been quietly accumulating since long
  before this pass existed — 14,669 co-retrieval pairs for a single project on the reference
  corpus, built from searches you already ran. The ratio divides by each observation's own
  surfacing count, so a row that appears everywhere cannot dominate a pair just by being popular.
  No audit log means no evidence, which means no themes.

  Measured on a live corpus, the same clusters survive the added requirement — meaning those
  groupings were independently corroborated by how the memories are actually recalled, not only
  by how they happen to be worded.

## [0.27.54] — 2026-08-01

### Fixed

- **A written theme was never indexed, so consolidation removed knowledge from search.**
  `createTheme` inserted the generated row directly and archived its members — but archived rows
  are dropped from every search and auto-inject surface, and the theme itself had no chunks, no
  vectors and no document, so it was invisible to all of them. Each accepted cluster took 3+
  observations out of retrieval and put nothing reachable in their place. Themes are now indexed
  like any other observation, and the write is awaited so an embedding failure is reported as a
  failure rather than as a theme nobody can find.

- **Themes could span unrelated projects and branches.** Nothing in the theme path scoped by
  `(project_id, branch)`: three separate repos phrasing a bug the same way would cluster on
  similarity alone and be archived beneath a single theme, filed under whichever project the
  worker happened to be running as. Measured on a live corpus before the fix, *all five* clusters
  the next pass would have processed crossed a scope boundary. The clusterer now partitions first,
  exactly as the fold path always did.

- **The theme pass was starved.** It shared a timer interval with the semantic fold pass and
  skipped its turn whenever folding had any work at all — which, on an active corpus, is every
  turn.

- **The `top` Themes tab showed the wrong list.** The worker's view whitelist was never extended
  with `themes`, so it silently fell back to Surfaced and rendered those rows under a Themes
  header.

- **Memory stability grew without a ceiling.** `CAPTAIN_MEMO_TIDE_STAB_CAP_DAYS` is named a cap
  and documented as the point where hot rows plateau, but only ever damped the growth rate. A
  45-day-old observation had reached the equivalent of 32 years of stability from 81 searches,
  which made it permanently un-forgettable — precisely what the tiering system exists to avoid.
  The ceiling is now enforced, and a migration brings existing rows back into range.

- **The Windows CI leg, red for months.** Every failure was in the tests rather than the product:
  a home-directory check asserted a leading `/` when the real contract is "a usable absolute
  path", a launchd assertion hard-coded forward slashes, and eight queue tests deleted their temp
  directory without closing the database first — which POSIX allows and Windows does not.

## [0.27.53] — 2026-08-01

### Added

- **A Housekeeping section on `captain-memo stats`.** Four passes now mutate the corpus — dedup,
  supersede, semantic folding, themes — and none of them appeared anywhere an operator looks.
  They were reachable only by reading the `/stats` JSON or querying `qm_runs` by hand.

  ```
  Housekeeping ────────────────────────────────────────
   consolidation passes — all reversible, none delete
   Dedup       on  cos 0.95   0 folded · 1 scanned · 1 h ago
   Supersede   on  cos 0.93   150 link(s)
   Semantic    on  cos 0.95   never run
   Themes      on  cos 0.93   0 live
   Semantic and Themes run only after 30 min of no activity.
  ```

  "Never run" is a distinct state from "ran and found nothing", and a pass stopped by its own
  switch reads differently from one the master switch stopped. Older worker payloads omit the
  section entirely rather than showing an empty header.

- **A Themes view in `top`, on uppercase `T`.** Themes join surfaced / recalled / recent as one
  more population, so sorting, filtering, paging and drill-in work on them for free. Uppercase
  because lowercase `t` has cycled the type filter since long before themes existed.

## [0.27.52] — 2026-08-01

### Added

- **The Captain now writes a theme when it keeps re-learning the same thing.** Stage 2 of
  semantic consolidation, completing a goal the dreaming spec set out and never built — its
  schema columns have been in the database, unwritten, since migration v6.

  Stage 1 folds restatements *within* one session. This handles the other population: the same
  standing fact learned again in *different* sessions, weeks apart.

  ```
  [2026-05-09] update-status skill available in acme-app
  [2026-05-12] update-status skill command verified and available
  [2026-07-21] Confirmed update-status skill availability in acme-app
  ```

  Three separate learning events across 74 days. Folding one into another would claim a
  continuity that never happened and hide that the knowledge failed to stick. Instead one
  generated observation states the durable fact, the originals are archived beneath it, and
  `captain-memo theme undo <id>` restores them.

  Cross-session is the *definition*, not a filter — a single-session cluster is stage 1's work
  and never reaches the model. Minimum three members, because two is a pair.

  This is the only part of the system that **generates** text, so every ambiguous outcome writes
  nothing: a transport error, an unparseable reply, or an explicit refusal all leave the cluster
  exactly as it was. Declining is expected and correct — the finder groups things that *sound*
  alike, and only a reader can tell whether they *say* the same thing.

- **`captain-memo theme list | show <id> | undo <id>`** — read what the Captain wrote and reverse
  any of it. Generated text you cannot inspect or undo would not be acceptable, so the command
  ships with the pass rather than after it.

## [0.27.51] — 2026-08-01

### Added

- **The Captain now consolidates its own knowledge while the machine is idle.** Dedup has always
  gated candidacy on *title* similarity and only then confirmed with cosine, which measured on a
  live 124k-observation corpus makes the confirm dead code: **zero** semantically-similar pairs
  reach it at any threshold from 0.90 to 0.97, because nothing survives the title gate. A fact
  restated in different words was structurally unreachable:

  ```
  cos 0.964  A: Clarify role permissions in ONU port config SOP documentation
             B: Clarify Advanced Port Configuration access control to Admin/Super Admin only
  ```

  The new pass inverts the order — cosine *finds* — and changes nothing else. It emits the same
  candidate shape the existing sweep consumes, so every guard still applies: the cosine confirm,
  the drilled/anchored protection, the project/branch scoping, archive-rather-than-delete, and
  abort-when-ingest-arrives.

  **Same-session only**, which is the safety property rather than a limitation. At cos ≥ 0.95,
  83% of surviving pairs are same-session — one event the summarizer described twice. The rest
  are not duplicates: cross-session pairs weeks apart are the same standing fact *re-learned*
  (those want a theme, not a fold), and the middle bands hold build progressions — three stages
  of one feature scoring 0.971–0.979 — that no threshold separates from restatements.

  **Idle-gated**, because the scan is O(n²) over the corpus (~50 s measured). It runs only when
  ingest is quiet, the queue is empty, no co-session is live, and nothing has been written or
  surfaced for 30 minutes. Signals rather than a clock: a fixed nightly window fires happily
  while you are working late; a busy machine simply defers this at no cost.

  Folds are recorded as `job='semantic'`, so they are distinguishable from title-found folds and
  separately reversible. Off with `CAPTAIN_MEMO_QM_SEMANTIC=0`.

## [0.27.50] — 2026-08-01

### Fixed

- **The dedup merge guard was inert on exactly the titles it exists for.** Found by reading a real
  dry-run before applying it: ten distinct captain-memo release events sat in one duplicate group,
  a single `--apply` away from collapsing the version history into one row.

  Rule 2 treats a single shared identifier as grounds to allow a merge, and two holes fed it:

  1. **A dotted version leaked its own components.** The bare-number pattern ran over the raw title,
     so `0.10.1` contributed `0`, `10` and `1` alongside the version itself. Any two versions then
     shared a `0` or a `1`. Patterns now blank the spans they consume before the next, broader
     pattern runs, so a specific match can no longer be re-read as its parts.
  2. **Consecutive bumps chain.** The "to" of one release is the "from" of the next, so
     `3.11 → 3.12` and `3.12 → 3.13` genuinely share `3.12` while being two events. A new rule
     decides on the version *set*: both sides carrying dotted versions that are not the same set
     blocks on its own.

  Version facts belong to the supersede pass, which demotes the older and leaves **both** rows
  intact — never to dedup, which archives the member and takes the history with it.

  On a 124k-row corpus the dry-run archivable count moves 850 → 846 (protected rows spared) → 828
  (hole 1) → 819 (hole 2), and folds of differing version sets drop from 7 to **zero**.

## [0.27.49] — 2026-08-01

### Fixed

- **`captain-memo dedup --apply` folded rows the automatic sweep protects.** The background pass
  skips any member that was drilled into or explicitly anchored — "a protected memory is never
  archived automatically" — but the manual command called the merge directly and never consulted
  that gate. The manual tool was therefore *more* destructive than the automatic one it supplements,
  which is exactly backwards, and it mattered the moment the automatic pass started shipping on.

  Filtered when the groups are built rather than at apply time, so the dry-run stops promising folds
  that will not happen. On a 124k-row corpus the dry-run drops from 628 groups / 850 archivable to
  626 / 846.

### Changed

- **`captain-memo dedup` now documents that its gate differs from the hourly sweep's.** It decides on
  title similarity alone; the sweep additionally requires an embedding cosine ≥ 0.95. That gap is the
  reason the command exists — the sweep is bounded to the most-recently-surfaced
  `CAPTAIN_MEMO_QM_DEDUP_WINDOW` rows, and folding slides that window only by as much as it folds, so
  on a 14,409-row surfaced corpus it reaches a fixed point after about three sweeps having folded 212
  of 846 foldable rows and then goes quiet. This command is the unbounded pass that clears the rest.
  Reach in exchange for a looser gate, which is why it is dry-run by default. An operator should not
  have had to read the source to learn their manual tool judges differently from the automatic one.

## [0.27.48] — 2026-08-01

### Changed

- **Both Quartermaster housekeeping passes are now ON by default.** Auto-dedup and version-supersede
  were each opt-in. On the heaviest known install, supersede had recorded **zero** rows in `qm_runs`
  after 1,241 dedup runs — the env var it needed had never been set, so in two months of running it
  had never executed once. A default nobody enables is a feature nobody has.

  Neither pass is as destructive as the opt-in default implied. Dedup **archives** a near-duplicate
  into a survivor rather than deleting it, skips any row that was ever drilled into or explicitly
  anchored, partitions by `(project, branch)` so a fold can never cross scopes, and requires **both**
  a title-similarity gate and a cosine confirm. Supersede applies a reversible 0.5× score demotion.
  `captain-memo dedup --undo` and `captain-memo supersede undo` reverse them.

  Turn either off with `CAPTAIN_MEMO_QM_DEDUP=0` / `CAPTAIN_MEMO_QM_SUPERSEDE=0`, or both with
  `CAPTAIN_MEMO_QM_ENABLED=0`. (Both env reads were `=== '1'`, which ignored the shipped default
  outright; they are now `!== '0'`.)

- **`CAPTAIN_MEMO_QM_DEDUP_WINDOW` default raised from 500 to 5,000.** The 500 was never measured —
  it came from the original design plan, specified in the same breath as the 0.98 cosine threshold
  that later proved unsatisfiable. Measured on a 14,409-row surfaced set across 211 partitions
  (grouping is O(n²) per partition):

  | window | grouping cost | foldable rows visible |
  |---|---|---|
  | 500 | 37 ms | 9 |
  | 2,000 | 131 ms | 44 |
  | **5,000** | **401 ms** | **200** |
  | 14,409 (all) | 3,076 ms | 850 |

  So 500 hid 94% of the duplicates that existed, and the symptom was visible in the audit table:
  11 merges across 1,241 runs. Scanning everything is not the fix either — `candidates()` is
  evaluated synchronously before the slice's first yield, so the full set means a 3-second stall.
  5,000 sits just under the ~450 ms whole-corpus scan the supersede pass already runs hourly.

### Fixed

- **The supersede sweep never converged.** Its candidate scan selected on `archived = 0` alone, so a
  pair stayed a candidate forever after being linked. `linkSupersede` is idempotent, so nothing was
  ever corrupted — but every hour the sweep re-proposed the same finished work and paid a vector read
  plus a cosine compare for each re-proposal. An already-superseded row is never the newest version of
  its entity, so excluding it cannot hide a head. Harmless while the pass reached nobody; not harmless
  once it is on by default.

- **`supersedeCandidateWindow` ignored its own window limit.** The parameter was declared, documented
  as "caps how many PAIRS are emitted", and never read, so an operator lowering
  `CAPTAIN_MEMO_QM_DEDUP_WINDOW` to bound the work got no effect at all. Now honoured — which is only
  safe because of the convergence fix above: without it, a cap would have permanently starved
  whichever partitions sorted last.

- **`/stats` reported one Quartermaster pass under the other's heading.** Both passes write to
  `qm_runs`, and `qm.last_run` read the latest row of *any* job. With supersede switched on, a
  supersede sweep showing `merges: 0` appeared beside `dedup_enabled` and `cosine_threshold` — reading
  exactly like a dedup sweep that found nothing. `qm.last_run` is now scoped to `job='dedup'`, and
  supersede gets its own block carrying its enabled flag, threshold and last run.

- **"Top recalled" printed a number it was not sorted by.** The list is ranked by drill count alone,
  but each entry displayed its `auto + search + drill` total, so on a real corpus it read
  `9× 7× 8× 7× 38×` — indistinguishable from an unsorted list, and reported as one. The order was
  correct throughout: every entry was tied on drill count and fell through to recency. Each top list
  now prints the metric that ranks it; the provenance triplet beneath still carries the full
  breakdown.

### Added

- **`docs/CONFIGURATION.md`** — a reference for all 133 environment variables: what each defaults to,
  which subsystem owns it, and a single table of every kill switch. Coverage is verified
  mechanically, so no setting the code reads is missing and no setting listed is one the code ignores.
  It opens by arguing you should set none of them, and against pinning values you are not deliberately
  overriding — several of the defaults changed in this release precisely because opt-in reached
  nobody, and a pinned value would not have benefited.

## [0.27.47] — 2026-07-31

### Changed

- **Memory tiering (Tide phase 2) is now ON by default.** It had been built, tested and left
  switched off, so it had never moved a row. The reason was misread as "the flag is off"; measuring
  showed the real cause is that `ageFloorDays` is 90 and the oldest observation on the heaviest known
  install is 83 days old — nothing has ever been *eligible* to ebb. On that 123,166-row corpus the
  first sweep moves **zero** rows, and a brand-new install stays inert for its first ~109 days.

  Ebbing is non-destructive. A sunk observation is dropped only from the **auto-injected context
  envelope**; it stays fully searchable, is merely down-ranked by buoyancy, and a single recall
  re-floats it. Nothing is deleted, no vector is removed, and rows that came from a drill or are
  anchored are excluded from the sweep entirely.

  Turn it off with `CAPTAIN_MEMO_TIDE_TIERING=0`. (The env read was previously `=== '1'`, which
  ignored the shipped default outright — it is now `!== '0'`, matching how `CAPTAIN_MEMO_TIDE_ENABLED`
  already behaved.)

### Fixed

- Corrected a source comment that blamed a measured test-suite slowdown on the code, when the cause
  was concurrent test processes on the machine doing the measuring.

## [0.27.46] — 2026-07-30

### Added

- **`captain-memo maintenance [--apply] [--retention-days N]`** and an hourly automatic sweep in the
  worker (plus one at boot, so an upgrade repairs immediately). Nothing ever deleted from
  `observation_queue` — `markDone` only flipped a status — and nothing ever removed embeddings whose
  chunk had gone. One live install carried 235,899 finished queue rows in a 610.9 MB `queue.db` and
  57,373 orphaned vectors (29.3%) in an 807.9 MB store. Applying it reclaimed **357 MB**.
  `CAPTAIN_MEMO_QUEUE_RETENTION_DAYS` tunes the window (0 disables).

  Two details that decide whether this works at all: `VACUUM` alone does not shrink a WAL database — the
  rewrite lands in the `-wal` sidecar, so the checkpoint is what returns the pages. And the orphan
  cleanup refuses to run without the `sqlite-vec` extension loaded, because `vec_chunk_meta` is an
  ordinary table that deletes fine without it while the index does not: a half-clean would strand every
  embedding in the opposite direction, invisible to the check that found it.

### Fixed

- **Dedup could never fire.** `dedupCosineThreshold` shipped at 0.98, above what two phrasings of one
  fact reach in this embedding space. Measured on 122,647 observations: 400 pairs with *identical*
  titles scored median 0.9467, p95 0.9779, max 0.9896 — only 3.5% reached 0.98, while unrelated pairs
  sit near 0.50. Dedup merged 5 rows after examining 16,679 candidate groups across 1,204 runs. It was
  never blocked by the merge guard or the partitioning; one unsatisfiable constant. Now 0.95, with
  supersede split onto its own `supersedeCosineThreshold` (0.93) since it applies a reversible demotion
  where dedup archives a row.
- **Supersession could never see a pair.** Its candidate window reused the surfaced-rows query — 11.7%
  of the corpus — and required both halves inside one 500-row recency slice, while real version chains
  span months. Of 294 version pairs present corpus-wide, the live window contained 0. It now scans all
  live rows (~450 ms hourly; only ~2% of titles parse a version), and requires creation order to agree
  with version order so a calendar-style version like `2026.0512.24` cannot mark a *newer* note stale.
- **`files_modified` was empty on every observation.** The hook decided "was this a modification?" by
  sniffing the tool *response* for a `success` key, which Claude Code's Edit/Write responses do not
  carry — so every file-touching tool was recorded as a read (198 of 400 sampled events had
  `files_read`, zero had `files_modified`). Classification is by tool name now; an unknown tool degrades
  to "read" rather than claiming a false modification.

## [0.27.45] — 2026-07-30

### Added

- **`captain-memo queue dedupe`** — a repair tool for installs that accumulated duplicates before the
  capture fix in 0.27.44. That release stopped the amplification but could not undo it: an affected
  queue still holds re-summarisations of turns the corpus already has, and each one is a real LLM call.
  One live install sat at 30,564 pending. Dry-run by default; `--apply` removes.

  Identity is `(session_id, prompt_number)` — stable across re-extracts of an append-only log, and
  deliberately not the whole payload (a session without timestamps gets a `ts_epoch` seeded from
  `now()`, which drifts between extracts of the same turn). Exactly two classes are removed: a pending
  turn already marked `done`, and pending rows duplicating an earlier pending row (earliest kept). Rows
  in `processing` are never touched, nor used to justify removing a sibling, so a row being summarised
  cannot vanish under the worker. Safe to run with the worker up.

## [0.27.44] — 2026-07-30

### Fixed

- **Cross-AI capture re-enqueued a growing session's whole history on every tick.** The dedup key is
  the session file's `mtime:size`, which changes on every append, and `extract()` has no cursor — it
  returns the entire file each time. A session growing to N turns therefore cost **N(N+1)/2** enqueues
  instead of N (a 50-turn codex session: 1,275 items instead of 50), and every one of those is a
  summarizer LLM call. Seen on a light install: codex at 8,950 observations — 97.8% of the corpus —
  with 30,564 more queued and 12.1 M tokens distilled. `capture_ingested` now carries an event cursor
  and only the new tail is enqueued; a file that comes back *shorter* was rotated, so it is re-ingested
  whole rather than silently skipped.
  *This stops further amplification but does not shrink a queue that already contains duplicates.*
- **The queue line now says why it is not draining.** Showing the count was half the job — 30,000
  waiting looks the same whether it is a backlog being worked through or a queue nothing will ever
  process. `/stats` has carried `summarizer.last_error` since it was added with nothing rendering it.
  It now reads `stalled — no summarizer configured` or `retry in 45s — <error>`.

## [0.27.43] — 2026-07-30

### Changed

- **The recall audit log is ON by default, so Dreaming works out of the box.** It was opt-in on privacy
  grounds and Dreaming reads it, so the feature shipped dead — the stats page reported it disabled and
  pointed at a setting. The privacy rationale does not survive contact with the filesystem: the log
  never leaves the machine (nothing indexes it into the searchable corpus, nothing relays it to a peer
  or hub — every reader is local), the raw prompts are already in the Claude transcript on that same
  disk, and the memory snippets are already in `observations.db` on that same disk. Set
  `CAPTAIN_MEMO_RECALL_AUDIT=0` to opt out.
- **The audit log is now bounded.** One live host reached 24.7 MB with nothing to stop it; default-on
  without a bound fills a disk. Past 32 MB (`CAPTAIN_MEMO_RECALL_AUDIT_MAX_BYTES`) it rotates to
  `recall-audit.jsonl.1`, keeping one generation.

### Fixed

- An empty audit log no longer renders as a red **"— off"** with a "set this env var" hint. It is on by
  default now, so an empty log means "nothing retrieved yet" — the old wording read as a fault on a
  fresh install and sent people looking for a setting that was already enabled.

## [0.27.42] — 2026-07-30

### Fixed

- **`doctor` honours `CAPTAIN_MEMO_WORKER_PORT`.** mcp-server, restart and upgrade all read it; doctor
  alone hardcoded the default, so on a captain moved to another port every probe hit an empty port and
  doctor reported the worker down while it was serving fine — a diagnostic tool confidently
  misdiagnosing the one thing it exists to check.
- **Stats labels name what they actually count.** The all-time total bills sessions AND agents but was
  labelled with the session count alone, so the reader divided a two-population total by one
  population; it also dropped `oldest_epoch_ms`, leaving "all time" with no start date. Dream
  co-retrieval counted doc_ids from every channel while calling them "observations" and dividing by
  the observation count, which both misnames the set and lets the percentage exceed 100%. And "since
  worker start" appeared only in the zero-data branches, so the qualifier vanished exactly when there
  were numbers to misread as lifetime totals.

## [0.27.41] — 2026-07-30

### Fixed — doctor

- Schema health is judged by **evidence, not by a claim**. doctor counted rows in `schema_versions`,
  but a migration that aborted partway was still recorded as applied — so it reported "20/20 applied"
  while the column it was supposed to add did not exist and every query touching it threw. It now
  builds the canonical schema by running the real store constructors into `:memory:` and diffs
  `PRAGMA table_info` against the live file, so there is no hand-maintained column list to rot: the
  migrations stay the single source of truth and a new one automatically extends what is verified.
  `pending_embed.db` is included because it has no `schema_versions` at all — which is exactly why the
  missing `last_error` column broke every existing install with nothing to catch it.
- The migration report now reaches the PASS/WARN/FAIL list. It printed as loose text outside the
  verdict, so a captain with pending migrations still ended on "All systems go" and exit 0.
- `/health` green + `/stats` broken is a FAIL with a remedy, not a remedy-less WARN and exit 0. That
  combination means the worker cannot serve a single read — the cockpit shows the captain as
  unreachable — and it is what a schema change that outran its migration looks like from outside.
- A hosted embedder endpoint is no longer PASSed on sight. The default install IS hosted, so the one
  backend everybody runs was the one never checked; a 429-throttled queue with stuck observations
  reported clean. doctor now judges it by what the worker says its embed queue is doing, and
  distinguishes a rate limit (drains on its own, remedy optional) from an auth failure (retrying never
  fixes a bad key).

### Fixed — metering, storage

- `injectedBySession` advanced a shared read cursor across an `await`; with no per-message dedupe on
  that path, an overlapping read genuinely double-counted and then left the offset past what it had
  consumed, which never self-heals.
- Window totals counted agents as sessions under a field named `sessions` (the mislabel already fixed
  on the all-time figure), and dropped finished workflow agents from what is a spend figure, not a
  liveness one.
- `busy_timeout = 5000` on `observations.db`. It was SQLite's default 0 — a locked database throws
  `SQLITE_BUSY` instantly rather than waiting, which with WAL and several processes on one file turns
  routine contention into hard errors, and is precisely what leaves a migration half-applied.

## [0.27.40] — 2026-07-30

### Fixed
- **A migration that aborts partway was permanently marked applied, silently discarding data.** Each migration ran bare, so a multi-statement `up` interrupted by a crash, OOM, restart-during-upgrade or `SQLITE_BUSY` left half its statements committed. The retry then hit *"duplicate column"* on statement 1 — which the runner reads as idempotent-recovery — and **recorded the migration as applied**, so the rest never ran. Proven with a kill sweep, not argued: every offset in a ~400 ms window left all four v5 `ALTER`s committed and the backfill rolled back, and the next boot marked v5 applied and **discarded 200,000 rows of retrieval history with no error raised**. The harsher variant leaves later migrations throwing `no such column` on every boot forever while `doctor` still reports "20/20 applied ✓". Six existing migrations are multi-statement. Each now runs in one transaction, so a partial `up` rolls back whole and the retry re-runs it cleanly.
- **The workflow-name cache blanked every workflow after a session's first.** Keyed on `sessionId`, it held *the set of workflow ids that existed when that session was first scanned* — and a session runs many workflows (ten in one session here). Every later workflow rendered as anonymous `wf_` hex with no description, for the life of the worker: the exact failure the naming feature exists to prevent, reintroduced by its own performance optimisation hours later. A miss now invalidates and re-reads, which leaves the measured 490 ms saving intact because a hit is every poll and a miss is a new workflow.
- **Releasing a transcript's message-id map moved a full re-read onto the 10-second poll.** Sealing an idle transcript bounded memory, but the all-time scan seals essentially everything — so resuming a session after a break made the next live poll re-read the entire file, and the release could land between a concurrent scan's read and its digest, doubling those bytes. Replaced with a bounded ring of recent ids: no sealing, no rebuild branch, no race window. Measured while tuning it, because the obvious theory was wrong — varying the ring 32x moved RSS by less than run-to-run GC noise, so the id map is not the dominant memory and there is nothing to tune.

## [0.27.39] — 2026-07-30

### Fixed
- **HOTFIX: `/stats` returned 500 on every existing install — *"no such column: last_error"*.** The previous release added `last_error` and `last_error_at_epoch` to the `pending_embed` schema, but `CREATE TABLE IF NOT EXISTS` is a no-op on a table that already exists, so those columns were never added to any database that had run before. The first query touching them threw, `/stats` 500'd, and because `/health` does not touch that table it stayed green — so the cockpit reported the captain **unreachable** rather than one endpoint broken. A fresh install worked perfectly, which is exactly why the tests passed: every one of them built the database from scratch, leaving the entire upgrade path unrepresented. The queue now migrates additively on open (read `PRAGMA table_info`, add only what is missing), and the regression test creates the OLD table explicitly before opening the queue over it.
- **The team-lead and workflow-name lookup caches survived a test reset.** Both are module-level and keyed by a name rather than by the config directory they were resolved under, so a test running earlier under a different `CLAUDE_CONFIG_DIR` left a cached MISS that a later test inherited — the team-lead test passed alone and failed in the suite. `_resetNativeUsageCache()` clears them now. Same class as the render-loop bugs fixed earlier: state that outlives the scope it was computed for.

## [0.27.38] — 2026-07-29

### Fixed
- **A failed embed reported a count and never a cause.** The pending-embed queue stored `retries` and `next_retry_at_epoch` but not WHY a chunk failed, so the cockpit showed "19 failed" and an operator had to open `worker.log` to discover a Voyage free-tier rate limit — HTTP 429, *"you have not yet added your payment method … 3 RPM"*. Nothing was lost and nothing was broken: the queue had been retrying with per-row exponential backoff the whole time. But a self-healing configuration state rendered as damage. The queue now records the error text (clamped to 400 chars — it is an upstream body headed for a dashboard) and classifies it, because the remedies differ: `rate_limited` needs nothing at all, `auth` will never recover without action, `unreachable` is transient, `other` is shown verbatim rather than guessed at. `/stats` carries `embed_pending`, `embed_error`, `embed_error_class` and a timestamp beside the count.

## [0.27.37] — 2026-07-29

### Fixed
- **Agent output tokens were under-counted ~30x: a repeat is not always a copy.** The per-message dedupe added in 0.27.33 keeps the first copy of a usage block, which is exact for session transcripts and wrong for agents — agents stream PARTIAL usage, rewriting one message id with identical input and a growing `output_tokens` (`39 → 197 → 2742`). Measured across a 400-file sample of each: sessions had 9,684 duplicated ids with **zero** differing, agents had 3,762 of which **3,112 (83%) differed**, and agent output read 142,777 against a true 4,694,491. The earlier "exact, not a heuristic" claim was measured on the four largest transcripts — all of them sessions — and generalised. Usage is now accumulated as the **largest value seen per id**, adding only the increment: a no-op for a true copy, and it cannot walk a total backwards if a smaller copy arrives late. Fleet-wide token totals barely move (output is small against cache reads); what changes is attribution — agents' share of all output goes from ~2.5% to ~36%.

## [0.27.36] — 2026-07-29

### Fixed
- **The all-time token total was understated by 27%.** Retiring finished workflow agents (0.27.34) is right for "what is running now" and wrong for "what has this ever cost" — but one rule served both, so the lifetime scan silently dropped every agent whose workflow journal recorded a result. On this machine that was **2,634 agent transcripts holding 188.9M billed tokens**; the host's all-time figure went from 700.1M to 886.3M once the two questions were separated. `readNativeSessionUsage` now takes `{ includeFinished }`, which `allTimeTotals()` sets and the live board does not.

## [0.27.35] — 2026-07-29

### Fixed
- **The vibe adapter and `mergeVibeMcpConfig` shipped with no tests.** Both are in this line, but their coverage existed only on another branch — so the TOML merge and the `connect vibe` path were untested here. Ported back (3 tests). A test that exists on one of two mirrored lines protects neither.

## [0.27.34] — 2026-07-29

### Fixed
- **`install` looked hung during "Wiring other AI tools", and an operator killed it.** Every line that step printed came *after* its work finished, so a slow tool left nothing on screen but the section header. Measured: detection is 19 ms for eight `which` probes, while wiring runs each tool's own CLI and **`gemini mcp add` alone takes ~5 s — 91% of the step**. It now announces what it is about to do and names each tool *before* probing or wiring it, so whatever line is last on screen says what it is waiting on. `connect` narrates identically, since that is the command an operator is told to re-run after a stall. Nothing was ever at risk here: wiring is the last step, and indexing runs asynchronously inside the worker service, not in the installer.
- **A stuck `PATH` entry could hang the installer indefinitely.** Detection shells out to `which`, which walks every `PATH` entry — one network mount or stale automount and it blocks with no ceiling. Detection now has a 5 s ceiling and reads a timeout as "not installed" (a timed-out probe returns `status: null`, which detection already treated that way). Wiring gets its own, far longer ceiling: a single shared 5 s limit would have killed `gemini mcp add` at 5,031 ms, right at the boundary, breaking Gemini wiring intermittently.
- **A workflow's finished agents lingered on the fleet board as ACTIVE.** Liveness is transcript mtime inside the activity window — correct for a session, where a person idles between prompts, and wrong for an agent, which is a one-shot task that either writes or is done. A completed 12-agent workflow stayed listed for the rest of the window with its tokens counting toward "what is running now". The workflow journal records a `result` line per finished agent, so those are dropped; the journal is re-read per poll rather than cached (it grows while the workflow runs), and a missing journal reports every agent, because absence of evidence is not evidence of completion.
- **Concurrent scans could silently LOSE tokens.** `accumulate()` computed its read range and advanced the shared offset *after* two awaits, so a foreground poll overlapping the unawaited 365-day scan left the offset ahead of the bytes actually digested — and everything later written into that gap was skipped permanently, since the truncation self-heal never fires once the file grows past it. The read position is captured before the awaits and the write is now a max, so a duplicated read is harmless.
- **A workflow's name went unread when its script was filed under a different project directory.** A session whose cwd differs when it launches a workflow persists the script under *that* project's dir while its agents stay under the session's own — one session id, two directories. Both of this machine's own workflows hit it and rendered as bare `wf_` ids.

## [0.27.33] — 2026-07-29

### Fixed
- **Every reported token figure was 2.4x-3.2x too high.** `digest()` summed `message.usage` once per JSONL record, but Claude Code writes ONE assistant response as several records — thinking, tool_use, text — and each carries an identical copy of the same usage block, because the usage describes the *message*, not the record. Measured on four large real transcripts: 43.8M fresh tokens reported against 13.9M actually billed (3.15x), 56.1M against 19.7M (2.84x), 77.7M against 32.8M (2.36x). Usage is now counted once per `message.id`. This is exact rather than a heuristic: across **7,276 message ids appearing more than once, not one carried differing usage**. The id is claimed only *after* the usage check — a message's leading records (a thinking block) carry no usage at all, and claiming the id on one of those made it swallow the id so the record holding the real numbers was skipped, reporting zero. Dedupe state lives on the accumulator, not the chunk, because the transcript is read in appended slices and copies of one message routinely land in different reads.

## [0.27.32] — 2026-07-29

### Added
- **A teammate reports the full session id of its team lead (`teamLeadSession`).** `teamName` carries only `session-<8hex>`, so a teammate's parent had to be resolved by matching those eight characters against whatever sessions happened to be listed — a guess that silently fails when the parent is outside the activity window, and that would nest under the wrong session entirely if two shared a prefix. Claude Code records the answer: `~/.claude/teams/<team>/config.json` holds `leadSessionId`, the parent's full uuid. **19 of 19 teams on this machine carry it.** Reported as-is; a team with no config on disk reports no lead rather than a guessed one.

## [0.27.31] — 2026-07-29

### Added
- **A workflow reports what it is FOR, not only its name (`workflowDescription`).** Read from `meta.description` in the script the Workflow tool persists — which that tool requires to be a pure literal, so it needs no evaluation. Scoped to the `meta` block deliberately: workflow scripts routinely define JSON schemas whose properties carry their own `description:` keys, and an unscoped match would return one of those as the run's purpose. Cached per script path, which never changes once written. Per-agent labels are deliberately NOT reported: they exist only in the process running the workflow (absent from every transcript, and the journal keys on a content hash), so any mapping would be a guess.

### Fixed
- **0.27.30 shipped with mismatched version manifests.** `package.json` was bumped without `plugin.json`, `marketplace.json`, or a rebuild of the committed `plugin/dist/` bundle — so the plugin manifests and the bundle still declared 0.27.29 while the release called itself 0.27.30. This repo has guards for exactly that (`tests/unit/plugin-manifest.test.ts`) and they caught it; the bump had simply been made after the last full run. All four now move together.

## [0.27.30] — 2026-07-29

### Added
- **Agent sessions now report a name instead of a bare hex id.** `/sessions/usage` returned agents as `agent-a3bfc79ec25585f22` — eight characters that say nothing about what is spending 250k tokens. The name already existed: when an agent is dispatched, the parent transcript records the operator's description (`"QA 35-point review"`) against the agent's id, at **spawn** time (`status: async_launched`), minutes before the agent finishes — so it is available while the agent is still running, which is the only time it is useful. Rows now carry `agentName`. It costs no extra I/O: the parent transcript is already read on the same poll for its token counts, so the map is harvested during that pass. On this machine the dispatch record covers 663 of 682 agent transcripts.
- **A workflow's fan-out is named by the workflow that ran it (`workflowName`).** Workflow agents are dispatched by the Workflow tool rather than the Agent tool, so no dispatch record exists for them — their parent transcript does not contain their id at all, the workflow journal keys on a content hash, and their own metadata says only `"agentType": "workflow-subagent"`. Seven of them ran as anonymous hex while burning roughly a million tokens between them. The run *is* named, in the script the Workflow tool persists as `workflows/scripts/<name>-<wf id>.js`; that filename is now matched on the exact workflow id, so two runs under one session can never inherit each other's name. A workflow with no persisted script leaves the agent unnamed rather than borrowing a sibling's.

## [0.27.29] — 2026-07-28

### Fixed
- **macOS: the worker could not start at all — SQLite has no extension support.** Apple ships `libsqlite3` built with `SQLITE_OMIT_LOAD_EXTENSION` and Bun links against the system library, so `sqlite-vec` died with *"This build of sqlite3 does not support dynamic extension loading"* on the first vector open. launchd then relaunched it faithfully, forever, so the agent looked healthy while the worker never came up. Bun is now pointed at a Homebrew SQLite via `Database.setCustomSQLite()` before the first connection is opened (it is process-global and ignored afterwards), and the error, if it still occurs, carries the remedy — `brew install sqlite` — instead of naming `sqlite-vec`'s internals. Pre-flight probes for it too, so the wizard says so before the crash loop rather than after.
- **The "worker unreachable" message named a file that does not exist.** `top` hardcoded `~/.captain-memo/logs/worker.log`: the wrong directory on macOS (the LaunchAgent wrote to `~/Library/Logs`), the wrong filename everywhere (the daemon writes `captain-memo-worker.log`), and the wrong mechanism on Linux, where systemd sends output to the journal and no such file is ever created. It now names the real location per platform — and the LaunchAgent writes to `LOGS_DIR` like every other platform, so there is one log directory and one message rather than two of each.
- **`uninstall` reported "No Captain Memo install detected" on macOS.** It looked only for systemd units. It now finds LaunchAgents, and removes them with `launchctl bootout` before deleting the plist — a plain file delete leaves the job running until logout.

## [0.27.28] — 2026-07-28

### Fixed
- **The macOS install aborted with `spawnSync launchctl ETIMEDOUT`.** Three launches were stacked into one throttle window: `bootstrap` starts the job via `RunAtLoad`, `install()` then ran `kickstart`, and the caller ran `restart()` on top. launchd refuses to respawn a job more than once per `ThrottleInterval` (ours is 10 s, which is launchd's floor) and `kickstart` **blocks** while throttled — against a spawn timeout that was also 10 s. The plist installed correctly; only the redundant third launch timed out. `install()` no longer kickstarts when `RunAtLoad` already started the job, the caller no longer restarts on top, the launchctl timeout is 90 s, and a timeout is now checked against the job's real state before it is called a failure — a stopwatch is not evidence. A test pins the timeout at ≥3× the plist's throttle interval so the collision cannot come back.
- **`install()` now verifies the agent is actually running** before reporting success, instead of treating `bootstrap` as proof. A plist that loads but whose program cannot exec reports here, with the `launchctl print` command and the log path to look at.

### Added
- **`AssociatedBundleIdentifiers` in the LaunchAgent plists.** macOS names a background item in *Login Items & Extensions* after the code-signing identity of the program it runs — for us that is `bun`, so users were told "software by Jarred Sumner can run in the background", which is accurate and useless to someone who installed Captain Memo. This is Apple's hook for re-attributing the job. Honest limit: it fully re-labels the entry only when a bundle with that identifier is installed and signed by the same team, so without a signed Captain Memo bundle macOS may still fall back to Bun's signature.

## [0.27.27] — 2026-07-28

### Added
- **macOS support: the worker now runs as a launchd LaunchAgent.** A third `ServiceManager` implementation alongside systemd and Windows Scheduled Tasks, writing `~/Library/LaunchAgents/com.captainmemo.worker.plist` and driving it with the modern `launchctl` verbs (`bootstrap` / `bootout` / `kickstart`), scoped to the user's GUI domain so nothing needs root. The interface was designed for this and no command needed changing — only the factory. Where launchd differs from systemd, deliberately: `stop` is `bootout` rather than `launchctl stop`, because with `KeepAlive` set the latter is undone within seconds; `restart` is `kickstart -k`, one atomic job, so a caller dying mid-way cannot strand the worker stopped; and there is no `EnvironmentFile=` equivalent because none is needed — the worker calls `loadWorkerEnv()` itself at startup, the same arrangement Windows uses.

### Fixed
- **The installer reported success for commands that never ran.** `installWorkerService()` fired `daemon-reload`, `enable` and `restart` and checked none of their exit codes, printing "worker service enabled + started" unconditionally. On macOS all three failed with ENOENT and it still printed the green tick — *after* its own pre-flight had reported `systemctl not found`. Reported from the field 2026-07-28. Each call is now checked, and a failure says what failed. An installer that lies about what it did is worse than one that refuses to run.
- **`getent` was assumed to exist.** It is a glibc tool; macOS has no usable one, so `getent passwd $USER` returned empty and the wizard resolved every derived path against `""`. Replaced at all four call sites with one `homeOf()` helper that shells out to nothing for the case that actually occurs — the current user — and falls back to `dscl` on macOS or `getent` on Linux only when resolving a *different* user (the sudo case). Diagnosed by the reporter, who also supplied a fix for the first of the four sites.
- **Pre-flight and closing hints named the wrong tools for the platform.** It probed `systemctl` on a Mac, then recommended `journalctl` and `loginctl`, none of which exist there. It now probes the supervisor that will actually be used and points at `~/Library/Logs/captain-memo/`.

## [0.27.26] — 2026-07-28

### Added
- **`stats` now reports token spend**, window and all-time, with cache reads stated as excluded. The panel could say what memory costs to *store* but nothing about what the work costs to *run*, while `allTimeTotals()` sat in the tree with no callers. The two figures are separate lines on purpose: they differ by three orders of magnitude, and one unlabelled number invites reading a lifetime total as a rate. Cache reads bill at roughly a tenth of input and on a real corpus are 95%+ of the raw count, so folding them in produces a headline dominated by the cheapest tokens.
- **Sessions report the name they were started under.** `claude --resume <name>` records it as `agentName`/`customTitle`, so a UI can show `CPT-TOP` rather than `f9b5463d` — eight hex characters distinguish nothing when a dozen sessions share one project. The hub bridge id each bridged session carries is reported alongside. Deliberately NOT interpreted as evidence of parentage: the name is just a name and the bridge id is on every bridged session, so reading either as "this is a sub-task agent" mislabels an operator's own named session.

## [0.27.25] — 2026-07-28

### Added
- **Token usage is now windowed for real, not approximated.** Each session keeps per-minute buckets keyed off the ISO timestamp Claude Code writes on every record, so "the last 30 minutes" means tokens whose messages were *written* in those 30 minutes. Previously a window could only select *which* sessions to include while each contributed its whole lifetime — two individually reasonable halves whose product means nothing. A long-lived session writing one message would rejoin the window and drag days of accumulation with it. History is pruned past 24h, bounding memory at 1 440 buckets per session.
- **All-time totals across every transcript on disk**, computed in the background behind a 5-minute TTL (~19 s cold over 1 479 transcripts, 253 ms warm). Reports `null` until the first scan completes, so a cold start shows "computing…" instead of a small wrong number that later jumps.
- **A displacement proxy (`src/eval/displacement.ts`)** comparing discovery-tool use (Read/Grep/Glob) in turns that received an injection against turns that did not — **with the permutation test built into the report, not bolted on after**. Memory's *cost* is directly measurable; its *saving* requires a counterfactual that leaves no trace, so any single "saved: N" figure is invented. The first real run showed a 13% reduction at **p = 0.38** — noise, and reported as noise. Turns are split on real prompts only: the API returns tool results with role `"user"`, so a naive split counted ~10 tool round-trips as 10 turns and flattened both arms toward zero.

## [0.27.24] — 2026-07-27

### Added
- **The `[m]` token-flow tab now labels each session with its project**, read from the transcript's own `cwd`. This is the only *reliable* label available: a tmux session name cannot be joined to a session id from outside the process — the CLI does not hold its transcript open, several panes routinely share one cwd, `--resume` makes a transcript predate its process so start-time correlation fails, and `CLAUDE_CODE_SESSION_ID` is **inherited** by child processes (three panes here all reported the same id). The transcript's `cwd` is self-reported by the session itself, so it is exact. Sessions running in other terminals were always in this tab — each carries its own session id — they are now identifiable at a glance.

## [0.27.23] — 2026-07-27

### Added
- **Memory's cost is now measurable, per corpus and per session.** `injected_tokens` is recorded on every auto-injection and aggregated into `stats` (`Injected 12.9 k tok · 23 injections · ~562 avg   since 27 Jul`), with the new `GET /sessions/usage` breaking it out per session. The "since" travels with every total on purpose: the field only began being written in this release, so the figure is not all-time and a bare number would overstate it.
- **`top` gained an `[m]` tab: live per-session token flow — native sessions included.** A session started by hand talks straight to the provider, so nothing on this machine meters it. But it writes a transcript, and every assistant message in it carries the **provider's own** `usage` block — the numbers were on disk all along. The join is free because the transcript filename **is** the `session_id`, the same id the recall audit records each injection against. `cache-read` is shown dim and separate rather than folded into an input total: it is the same context re-sent each turn, so a share measured against it compares a one-time write against N re-reads of itself.
- **`Max pair age gap` on every dreaming dry-run**, plus a warning naming the exact `--tau-days` fix when `--since` is wider than that ceiling.

### Fixed
- **The snippet cap was silently overriding the token budget.** Injection advertised 4 000 tokens and spent a mean of **736** across 89 real injections — 18%. Not relevance running out: a fixed 600-character slice was applied per hit *before* the envelope, and `formatEnvelope` already enforces the budget and truncates proportionally. So the pre-filter was quietly acting as the enforcer and the two numbers had never been reconciled. The cap is now derived from the budget, floored at the old 600 so a small budget can never make recall worse than before. Same queries after the change: 1 254 and 1 521 tokens, still 5 hits — the remaining gap is content, which is the correct place for the limit to live.
- **The dry-run reported signal weights it could not prove**, and **an age ceiling the code denied having** — see 0.27.22.

## [0.27.22] — 2026-07-27

### Fixed
- **The dry-run reported signal weights it could not prove.** `orchestrate.ts` hardcoded `temporal: 0.3 / 0.8, coRetrieval: 0.5 / 0.8` for the report while `weightedSimilarity` renormalized `DEFAULT_WEIGHTS` internally — two hand-maintained copies of one calculation, so tuning the weights would have left the report confidently describing the old ones with no test to catch it. Both now derive from a single exported `effectiveWeights()`. The duplication also produced the visible symptom: `0.3 / 0.8` evaluates to `0.37499999999999994`, so `toFixed(2)` printed `0.37` for a weight that is exactly `0.375`. Weights now print at 3dp — they are exact eighths, and anyone verifying a cluster by hand starts here.
- **A hard ceiling on pair age that the code denied having.** `distance.ts` claimed cross-month pairs still cluster "unless the co-retrieval signal carries them". They don't, and it can't: requiring `0.625·coRet + 0.375·e^(−Δt/τ) ≥ 1 − eps` caps Δt at `−7·ln(0.025/0.375) ≈ 18.96 days` even at a **perfect** co-retrieval score of 1.0. So `--since 30d` could not cluster across its own window however strong the evidence, and nothing said so.

### Added
- **`Max pair age gap` on every dry-run**, computed by the new `maxBridgeableGapDays()`. No default was changed — the shipped pairing is coherent (a 14d window under a 19d ceiling), so re-clustering everyone's corpus to fix a problem that does not occur out of the box would have been the wrong trade. The run simply stops being silent about a limit it was already enforcing.
- **A warning when `--since` is wider than that ceiling**, naming the exact fix: `Use --tau-days 12`. `tauDaysForWindow()` reads the per-day constant off `maxBridgeableGapDays` at τ=1d rather than restating the logarithm, so the advice cannot drift from the limit it advises about.
- **Where the name "dreaming" comes from**, in `README.md` and `docs/GLOSSARY.md`. Anthropic shipped [Dreams](https://platform.claude.com/docs/en/managed-agents/dreams) in Claude Managed Agents in May 2026: a pass that reads an agent's memory store alongside its past session transcripts and emits a reorganised store, leaving the input intact. Their split is the one worth borrowing — memory captures what an agent learns *as it works*, dreaming refines it *between sessions*. Ours differs in where it runs and what it reads: local SQLite files, grouped by co-retrieval rather than by a model re-reading transcripts. Deliberately not repeated: several third-party write-ups attribute a REM-sleep metaphor and a "Harvey 6×" figure to Anthropic; neither appears in Anthropic's own doc or blog.

## [0.27.21] — 2026-07-27

### Changed
- **The dashboard uses the width it always had.** Measured at a 160-column panel: 69 rows with **5 873 unused cells — 85 blank columns per row, 53% of the panel** — because only a few blocks were laid out in columns and the rest hugged the left margin. `Tide │ Dream` and the status block now pair side by side when the panel affords it, each pair with its own minimum width so a block is never squeezed below its natural size — below the threshold it stacks exactly as before. **69 rows → 50.** `Embedder` deliberately keeps a full-width row of its own: with the 0.27.20 queue tail it reaches ~101 columns and a half-panel would wrap it.
- **Percentages dropped the repeated `of corpus`.** It appeared on four separate lines (Recall Surfaced/Recalled, Tide Strengthened, Dream Co-retrieval) and the section heading already establishes the denominator. `(10.5% of corpus)` → `(10.5%)`. This is also what takes Tide's widest row from 81 columns to 71, which is what lets it pair inside a 145-column panel instead of needing 165.
- **AI sources moved to the foot of the panel.** It has a dedicated `top` tab (`[a]`), so it is the right section to lose first when a short terminal clips the frame.

### Fixed
- **`top` no longer scrolls its own header off the screen.** The render loop wrote every frame line from `HOME` with no clip to `dims.rows`. The alt-screen buffer scrolls *gracefully*, so a panel taller than the terminal silently pushed the wordmark off the top and you saw the **bottom** of the dashboard with no indication anything was missing — and any change in row count moved everything on screen, which is what made an appearing queue row read as "the whole screen shifts". `clipFrame()` now pins the two header rows and the hint bar and drops from the bottom of the body; a frame that already fits is returned untouched.

### Added
- **A description of Local Dreaming** in `README.md` and `docs/GLOSSARY.md` — what the offline pass does, why it clusters on co-retrieval rather than embedding similarity, and an explicit note that `--dry-run` is the only path shipped. The glossary's `Dream` section now says outright that it lists the pipeline's **inputs**, not its output.

## [0.27.20] — 2026-07-27

### Changed
- **The observation backlog rides on the `Embedder` line instead of claiming a row of its own.** 0.27.18 added the `Queue  2 949 waiting · 20 in flight · 678 failed` row, pushed only when the queue is non-empty — which under `top` means the whole panel below it drops a line the moment work arrives and springs back when it drains. Since `top` re-renders the entire panel on every refresh, that read as the screen jumping. The counts now render as a tail on the `Embedder` row, so the status block is a fixed height whether or not there is a backlog: `Embedder  voyage-4-lite · https://api.voyageai.com/v1/embeddings   Queue 0 waiting · 6 in flight`. Same three counts, same colours, still silent when the queue is idle. Known ceiling: below roughly 110 columns the combined row can wrap when all three states are non-zero (the endpoint alone already overflows the 60-column default).

## [0.27.19] — 2026-07-26

### Fixed
- **Observations are no longer lost when the model leaves an interior quote unescaped.** Requeuing 675 dead-lettered rows surfaced repeated `failed to parse JSON: Expected '}'` / `Unterminated string`. Replaying a failing batch against the live API disproved both obvious theories: `stop_reason=end_turn` and `output_tokens=307` of a 4096 budget rule out truncation, and the greedy extraction regex captured 929 of 941 characters correctly. The real cause is that the model escapes *some* interior quotes and not others — reliably so when the observation is **about punctuation**:
  `"...a straight ASCII double-quote (\") instead of the proper closing " (U+201D)..."` — first escaped, second bare. Content-dependent and deterministic, so all three retries fail identically and the row dead-letters.
  `repairJsonQuotes()` now makes a second parse attempt: a JSON string can only end where the next non-space character is `,` `:` `}` `]` or EOF, so every other `"` inside a string is provably a literal and can be escaped without a second API call or model cooperation. Verified against the verbatim reply that killed rows 41682/41683 — both now summarize on the first attempt with the Bulgarian quotes intact.
- **`max_tokens` truncation reports itself instead of masquerading as malformed JSON.** `stop_reason` was never inspected, so a response cut off at the token limit produced `Unterminated string` — indistinguishable from the model emitting junk, and the two need opposite fixes (raise the budget vs. fix the prompt). The transport now surfaces `stop_reason` and `summarize()` raises an explicit truncation error before attempting a parse.
- **`claude-oauth` honours the caller's `max_tokens`.** It hardcoded `4096` and silently discarded every `args.max_tokens` the transport contract passes (`Summarizer` 800, `mergeBody` 1200, `fillFrontmatter` 400), so no caller could control its own truncation point. Now `max(1024, args.max_tokens)` — floored because the observation schema does not fit in the smaller asks.

### Changed
- Parse failures now include a length-capped echo of the model's actual reply. Diagnosing the above required replaying the payload against the API because the error threw the evidence away; `last_error` in `stats` now shows the offending text directly.
- The summarizer system prompt explicitly requires escaping interior double quotes, naming the punctuation-describing case that triggers the failure. Prompting alone proved insufficient (hence `repairJsonQuotes`), but it reduces how often the repair is needed.

## [0.27.18] — 2026-07-26

### Fixed
- **`remember` merge/frontmatter fills no longer 400 on the default provider.** `Summarizer.getTransport()` returned the *bare* transport, but three separate comments described it as "the model-fallback transport" — the chain actually lived inside `summarize()`, which that path never calls. `writeMemory` passes `model: ''` to mean "you pick"; `codex`/`agy` tolerated it (they guard on `args.model &&` and fall through to the account default) but `claude-oauth` (the default) and `claude-code` put the empty string on the wire, so every merge failed with `HTTP 400: model: String should have at least 1 character` and silently fell back to appending instead of merging. `getTransport()` now wraps a shared `runWithModelChain()`, and the `''` sentinel is documented on `SummarizerTransportArgs` so a bare transport can't be handed to a `''` caller again.

### Added
- **The observation backlog is visible in `stats` and `top`.** `queue_pending`/`queue_processing` were already in the `/stats` payload but rendered nowhere, and `queue_failed` was not exposed at all — so ~2 900 observations stalled behind a dead summarizer looked exactly like an idle system. Both surfaces render through `renderStats`, which now emits `Queue  1 642 waiting · 20 in flight · 678 failed` whenever there is anything to report (silent when idle).
- **The summarizer says *why* it stopped.** `/stats.summarizer` gains `cooldown_until_epoch`, `last_error` and `consecutive_failures`; the worker hoists the failure reason out of `processBatch` (where it was a local that died with the call) into `lastSummarizerError`. The status dot has three states instead of two — previously it was driven by `enabled`, which only means "a provider resolved at boot" and therefore stayed **green** through a 21-hour rate-limit outage. Now:
  `Summarizer ● claude-oauth · claude-haiku-4-5 · paused, retries in 2d 1h`
  `           ↳ reason: claude-oauth: HTTP 429: …rate_limit_error…`
  A fully clean cycle clears the reason; a batch that summarizes 19 of 20 keeps it.

## [0.27.17] — 2026-07-22

### Fixed
- **Glossary link now points to `/glossary.html`.** The site host (Cloudflare + origin) does no extensionless routing — `/glossary` returns 404 — so the `top` help and README now link to [captain-memo.ispcq.com/glossary.html](https://captain-memo.ispcq.com/glossary.html), the page that actually resolves. The full glossary is also committed as [`docs/GLOSSARY.md`](docs/GLOSSARY.md).

## [0.27.16] — 2026-07-22

### Added
- **`top` help now includes a stats glossary + a link to the full one.** The `?` help screen explains every dashboard term (Compression, Dedup, AI sources, Surfaced/Recalled, Drill-in rate, Tide/floor, Strengthened, Dream, …), and points to the full, detailed glossary at [captain-memo.ispcq.com/glossary.html](https://captain-memo.ispcq.com/glossary.html) — also committed as [`docs/GLOSSARY.md`](docs/GLOSSARY.md). Every definition is what the code actually computes. README `top` section updated with the `a` AI-sources tab and the glossary link.

## [0.27.15] — 2026-07-22

### Fixed
- **`/stats.summarizer.enabled` was always `true` — the summarizer-down surfacing (0.27.13) never fired.** `summarize` is `opts.summarize ?? null`, so it's `null` (never `undefined`) when no summarizer was built — but the field computed `summarize !== undefined`, and `null !== undefined` is `true`. So `doctor` reported the summarizer green even when it was completely off (no token → whole obs + capture pipeline dead), exactly the case 0.27.13 was meant to catch. Now `summarize != null`. `doctor` (and `capture status`) now correctly go red when the summarizer isn't running.
- **Corrected the claude-oauth token-storage note.** Verified against Claude Code's auth docs: on Windows the token is a plain JSON file at `%USERPROFILE%\.claude\.credentials.json` (NOT the Windows Credential Manager, as an old comment speculated). The file token expires ~24h and Claude Code does not auto-refresh it, so a long-running daemon should set `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`, ~1-year) in `worker.env` — now documented in the code.

## [0.27.14] — 2026-07-22

### Changed
- **`capture status` / `capture backfill` name the real cause when capture is off.** Both used to say "no cross-AI capture sources active" / "(none detected)" even when the actual reason was that the summarizer isn't running (capture is gated on it). They now read the worker's summarizer state and say "gated OFF — the summarizer is not running; run `captain-memo doctor`" instead — consistent with the `doctor` surfacing (0.27.13).

## [0.27.13] — 2026-07-22

### Fixed
- **`doctor` now surfaces a non-working summarizer** instead of hiding it. When the resolved summarizer provider has no usable credentials, the worker builds NO summarizer — which silently disables the ENTIRE observation pipeline (Claude Code AND cross-AI capture). That only ever went to `worker.log`, so `doctor` looked all-green while nothing was being distilled, and the capture line misleadingly read "on — no non-Claude tool sessions detected." `doctor` now reads the worker's live summarizer state (`/stats.summarizer.enabled`/`cooling_down`) and **fails loudly**: red when the summarizer isn't running (`claude-oauth`: no valid OAuth token found by the worker — run `claude login`, or set `CLAUDE_CODE_OAUTH_TOKEN` in `worker.env`) and red when it's built-but-failing (in error-backoff — most often an expired token → 401). The capture check now says "gated OFF — the summarizer is not running" in that case rather than blaming missing tool sessions.

## [0.27.12] — 2026-07-22

### Changed
- **Cross-AI capture logs the resolved path + availability of every source at boot.** Previously a source that resolved to the wrong directory (or whose home didn't resolve) failed *silently* — `doctor`/`stats` just said "no non-Claude tool sessions detected," with no way to see WHERE it looked. The worker now logs one line, e.g. `cross-AI capture armed (tick 60s): agy=watching[/home/u/.gemini/antigravity-cli/conversations] codex=absent[/home/u/.codex/sessions] …`, so a misresolved path is visible in `worker.log`. Added `describe()` to the `CaptureSource` contract.

## [0.27.11] — 2026-07-22

### Fixed
- **The capture-state SQLite handle is now closed on worker shutdown.** With capture armed on every boot (0.27.9), `CaptureState` opens `capture-state.db` at startup — but `stop()` never closed it (the handle was hoisted out of the capture block's scope). On Windows an open handle blocks the temp-dir cleanup (`EBUSY` — red CI), and in production it would hold a lock a `restart`/`vacuum` needs released. `stopResources()` now closes it alongside the other stores.

## [0.27.10] — 2026-07-22

### Fixed
- **`capture-state.db` is co-located with `observations.db`** instead of the module `DATA_DIR` constant. With capture now armed unconditionally (0.27.9), a worker started with custom store paths but a default `DATA_DIR` (a threaded writer that doesn't inherit a runtime-set `CAPTAIN_MEMO_DATA_DIR`; the test harness) would open its state file in the wrong directory — or fail to open it if that directory didn't exist. It now sits beside the stores it accompanies (in production both are `DATA_DIR`, so this is a no-op there). Prevents a latent split-brain where capture state and observations lived in different dirs.

## [0.27.9] — 2026-07-22

### Fixed
- **Cross-AI capture now picks up a tool used *after* the worker booted — no restart needed.** The capture source list was filtered by `available()` **once at boot**, so a captain that started before a tool's data dir existed (e.g. `~/.gemini/antigravity-cli/conversations` for agy) never captured that tool — and if *no* tool's data existed at boot, the capture tick wasn't even armed. Now every **enabled** source is armed and the driver re-checks availability **each tick** (it already seeds a per-source cutoff the first time a source appears, so pre-existing history is skipped, not bulk-ingested). `/stats.capture.sources` is refreshed each tick, so `doctor`/`stats` reflect a newly-appeared tool within one tick (≤60s). Regression test covers a source that becomes available on a later tick.

## [0.27.8] — 2026-07-22

### Fixed
- **agy capture no longer re-ingests the same session every ~60s** (duplicate-observation loop). The agy `CaptureSource` marker folded in the `-wal`/`-shm` mtime+size. But a readonly open of a WAL-mode SQLite db **creates/touches those sidecars** (verified: they don't exist until we open the db), so our own read bumped the marker → the next tick saw "changed & quiesced" → re-ingest → open → bump, on a loop with period = the quiesce window. The effect was one near-duplicate observation per minute from a single stale session (and a `/stats` cache invalidation every minute). The marker is now **content-derived** (`stepCount:maxIdx`, read through the WAL), which is stable across our own reads and moves only when agy actually appends a step. Only agy was affected — codex/gemini/kimi read append-only JSONL whose mtime/size change only on real new content. Regression test asserts the marker is stable across repeated `discover()` calls.

## [0.27.7] — 2026-07-21

### Performance
- **`/stats` recall/token queries indexed — ~1040ms → ~100ms.** The stale-while-revalidate cache (0.27.6) stopped *most* polls blocking, but the refresh still runs its DB reads **synchronously on the event loop**, so the poll that triggers a refresh stalled ~1s (and stalled every concurrent request with it). Measured, the cost was four un-indexed full scans: the recall aggregate (243ms), the surfaced/recalled candidate scans (191+169ms), the recently-surfaced scan (170ms), and the paired-token SUM (185ms). Added four indexes (migrations 17–20): a **covering partial** index on the recall score `(from_auto+from_search+from_drill)` (surfaced rows are only ~12% of the table), partial indexes on `from_drill>0` and `last_surfaced_at`, and a **covering** index on `(work_tokens, stored_tokens)`. The recall aggregate is also rewritten to sum over surfaced rows only (non-surfaced rows contribute 0), making it a covering index-only search. Each query dropped to single-digit ms; net `/stats` synchronous cost ~10×. (Supersedes the v15 note that these "aren't cheaply indexable".) Indexes build once on upgrade (~0.7s) and add ~8 MB.

## [0.27.6] — 2026-07-21

### Performance
- **`/stats` cache is now stale-while-revalidate.** Under the 0.27.4 cache, an idle `top` poll that landed after the TTL expired still blocked on the ~1s recompute (an occasional ~4s clock step). Now a cached snapshot is served **instantly**; a past-TTL poll returns the cached body and kicks the refresh into the **background**, so an idle poll never blocks. Only a *missing* cache (fresh boot, or just-invalidated by a write) computes synchronously — which is what keeps read-your-writes exact.

### Fixed
- **Generation guard closes a stale-count race the background refresh could widen.** A refresh reads its counts, then yields at `await getDreamStats`; if a write landed during that yield (nulling the cache), the resolving refresh would overwrite the null with its *pre-write* snapshot. The refresh now captures a generation counter at kickoff and only writes the cache if no invalidation happened meanwhile — so the cache never holds counts older than the last write. Also: a failed background refresh can no longer surface as an unhandled promise rejection.

## [0.27.5] — 2026-07-21

### Security
- **Clears a new `bun audit` advisory** (GHSA-4c8g-83qw-93j6, high): `@modelcontextprotocol/sdk › ajv › fast-uri <3.1.3` (host confusion via failed IDN canonicalization). Added `fast-uri: ^3.1.3` to `overrides` (resolves to 3.1.4). Lockfile + bundle rebuild only.

## [0.27.4] — 2026-07-21

### Fixed
- **`/stats` cache now preserves read-your-writes.** The 0.27.3 short-TTL cache could serve a stale snapshot — a retrieval bump or a newly-created observation wasn't reflected until the TTL expired (broke integration tests and would mislead `top`). The cache is now **invalidated on the mutations `/stats` reports**: retrieval bumps (`from_auto`/`search`/`drill`) and observation creation. Idle `top` polling still hits the cache; any state change serves fresh immediately. (Also fixes: the TTL being shorter than `top`'s 2s refresh meant every poll missed the cache and blocked on the ~1s recompute — now the default TTL (5000ms) exceeds top’s 2s refresh, so idle polls are cache hits.)

## [0.27.3] — 2026-07-21

### Performance
- **Short-TTL `/stats` cache with in-flight dedup.** `top` polls `/stats` every ~2s, and `/stats` is expensive (recall scans, dream digest, Tide counts). Under a busy worker a poll could land while the previous computation was still running, piling requests onto the engine. `/stats` now serves a cached snapshot for `CAPTAIN_MEMO_STATS_CACHE_MS` (default 1500 ms) and shares a single in-flight computation across concurrent requests — so `top`'s polling can no longer stack up on the engine. (Verified: `uptime_s` is frozen across rapid calls, i.e. served from cache.)

## [0.27.2] — 2026-07-21

### Security
- **Clears a new `bun audit` advisory** (GHSA-frvp-7c67-39w9, moderate): `@modelcontextprotocol/sdk` transitively pulled `@hono/node-server <2.0.5` (path traversal in `serve-static` on Windows via encoded backslash). Added `@hono/node-server: ^2.0.5` to `overrides`. Lockfile-only.

### Performance
- **Faster first `/stats` / `top` load.** The Dreams co-retrieval digest reads `recall-audit.jsonl` incrementally, but the *first* call after boot digested the whole file from offset 0 (~1.4s on an 18 MB log) on the request path. The worker now pre-warms that digest at boot (fire-and-forget), so the first `/stats` returns without the cold-digest stall. (Note: on a busy federation worker, periodic engine contention can still add latency — separate from this.)

## [0.27.1] — 2026-07-21

### Changed
- **AI sources chart folds legacy `(unclassified)` into `claude-code`.** Pre-capture observations carry no `origin_agent` (null), but Captain Memo was Claude-Code-only before cross-AI capture — so those *are* Claude Code. The chart now attributes them to `claude-code` instead of a large `(unclassified)` bucket.

### Performance
- **Indexed the hot `/stats` counts** (run every ~2s under `top`, previously full-table `SCAN`s on the whole observations table): `idx_obs_origin` makes the "AI sources" GROUP BY a covering-index scan; **partial** indexes `idx_obs_stability` (`stability_days IS NOT NULL`) and `idx_obs_anchored` (`is_anchored=1`) make the Tide `strengthened`/`anchored` counts index lookups (empty ⇒ instant when Tide is off), at near-zero write cost. Keeps `/stats` flat as the corpus grows. (The paired-token `SUM` and recall's computed `ORDER BY` read most rows and aren't cheaply indexable, so they remain scans.)

## [0.27.0] — 2026-07-21

### Added
- **"AI sources" chart — see observations per AI tool.** Now that codex/agy/gemini/kimi/opencode all feed observations, `captain-memo stats` gains an **AI sources** section: a horizontal bar chart of observation counts per originating AI (sorted, with counts + % of corpus; legacy pre-capture rows shown as `(unclassified)`). `top` gains a dedicated **Sources tab** (press **`a`**) showing the same chart full-width and live-refreshing, and the drill-in **detail view** now shows each observation's `source`. Backed by a new `/stats.observations.by_origin` breakdown (`obsStore.countByOrigin()`). Bars use the panel's cyan accent — the reserved gold/cyan/green provenance triad is untouched.

## [0.26.2] — 2026-07-21

### Security
- **Clears the `bun audit` CI advisory** (GHSA-v422-hmwv-36x6, low): `express` (via `@modelcontextprotocol/sdk`) transitively pulled `body-parser@2.2.2`, vulnerable to a DoS when an invalid `limit` silently disables size enforcement. Added a `body-parser: ^2.3.0` entry to the existing `overrides` block so every resolution uses the patched line. Lockfile-only; no code or behavior change. (The advisory was published upstream and had reddened CI since 0.25.2 — unrelated to any feature here.)

## [0.26.1] — 2026-07-21

### Fixed
- **agy sessions are now actually captured — the lingering-WAL trap.** The agy capture source skipped any conversation `.db` that had a `-wal` sibling, treating it as "session still live". But agy **never checkpoints its WAL on exit** — the `-wal`/`-shm` linger indefinitely (and the freshest transcript lives *in* the WAL), so agy sessions were **never** ingested by the normal tick. Fixed: `discover()` now gates on the freshest mtime across `.db`/`-wal`/`-shm` (the WAL is the real last-write) instead of requiring the WAL's absence, and folds the WAL's size/mtime into the dedup marker so a resumed session re-ingests. Extraction already read the WAL correctly (a readonly open applies it). Verified end-to-end on a live captain: a real agy session now produces an observation. (codex/gemini were unaffected and already worked.)

## [0.26.0] — 2026-07-21

### Added
- **Cross-AI observation capture — non-Claude tools now submit their own observations.** Until now only Claude Code fed the observation pipeline (via its plugin hooks); every other wired tool was recall-only. A new worker-side capture driver reads the per-session transcripts these tools persist to disk and enqueues them into the same summarize→embed→store pipeline, stamped with the right `origin_agent`. **Five sources ship on by default** (each activates only when its tool's session dir exists on the host):
  - **codex** — `~/.codex/sessions/**/rollout-*.jsonl` (JSONL)
  - **agy** (Antigravity CLI) — `~/.gemini/antigravity-cli/conversations/*.db` (SQLite; heuristic text extraction, since the payload is an undocumented protobuf)
  - **gemini** (Google Gemini CLI) — `~/.gemini/tmp/*/chats/session-*.json` (JSON)
  - **kimi** (MoonshotAI kimi-cli) — `~/.kimi/sessions/*/*/context.jsonl` (JSONL)
  - **opencode** — `~/.local/share/opencode/opencode.db` (SQLite `session`/`message`/`part`)
  - All live-verified against real sessions producing real observations. Sessions are aggregated **per user turn** (Claude-like granularity), deduped by a change marker, and a **first-run cutoff** means enabling capture never floods on pre-existing history. `origin_agent` gained `agy` and `kimi`.
- **`captain-memo capture <status|backfill>`** — `status` shows which sources are active and how many sessions each has ingested; `backfill` ingests pre-cutoff history on demand (`POST /capture/backfill`).
- **`doctor` + `config show` report capture** — doctor gains a `cross-AI capture` line (active sources from `/stats`); `config show` shows the tick interval and any opt-outs.

### Config
- `CAPTAIN_MEMO_CAPTURE_<CODEX|AGY|GEMINI|KIMI|OPENCODE>=0` to opt a source out; `CAPTAIN_MEMO_CAPTURE_<TOOL>_DIR` / `_OPENCODE_DB` to override a location; `CAPTAIN_MEMO_CAPTURE_TICK_MS` (default 60s) and `CAPTAIN_MEMO_CAPTURE_QUIESCE_MS` (default 60s) to tune cadence.

### Notes
- `cursor` / `vibe` / `vscode` persist transcripts too and are a documented next batch (build when there's a live install to test against). `jetbrains` keeps no local transcript (IDE-only) and is not capturable without an in-IDE plugin. Suite: 1147/1147.

## [0.25.2] — 2026-07-21

### Fixed
- **Embedding-dimension mismatch now has a real fix and honest guidance.** When the embedder returns N-dim vectors but the vector index was built at M dims (e.g. after switching to `voyage-4-lite` (1024) on a 2048 index), every write (`remember`) throws at `vector.add()` and **vector search silently falls back to keyword-only** — reads "work" while writes are dead. Three changes:
  - **`captain-memo reindex --redim <n>`** — one guarded command that rebuilds the index at a new dimension: stop worker → persist `CAPTAIN_MEMO_EMBEDDING_DIM=<n>` → drop the derived `embeddings.db` (never `observations.db`) → restart → re-embed everything from source. Replaces the error-prone "hand-edit env + hand-delete files" dance.
  - **`captain-memo doctor` gains an `embedding dim` check** — compares the embedder's measured dim against the index dim and **FAILs** with the exact remedy. The worker now reports both `embedder.dim` and `vector_store.dim` in `/stats`.
  - **The boot-time `DIM MISMATCH` message was actively misleading** — it said "set `CAPTAIN_MEMO_EMBEDDING_DIM` and restart", which does **not** fix an existing index (the vec0 table is locked to its original dimension). It now names the real symptom (keyword-only search) and points at `reindex --redim`.

## [0.25.1] — 2026-07-15

### Changed
- **You can't run two summarizers, and now the tooling says so** — a customer ran `captain-memo install` twice (codex, then agy) expecting both; only ever one is active. Three idiot-proofing fixes:
  - **The install wizard announces the swap.** Re-running with a different provider prints `summarizer changed: codex → agy (this REPLACES it — only one summarizer runs at a time)`. It was silently overwriting before.
  - **An unrecognized `CAPTAIN_MEMO_SUMMARIZER_PROVIDER` fails LOUD instead of silently falling back.** A combined value like `codex,agy`, or any typo, now logs the valid list and — special-cased — calls out "you set more than one provider … only ONE is supported". It still falls back to `claude-oauth`, but the log now says that fallback needs a Claude login, so a no-Claude box isn't silently dead. (Resolution extracted to a pure, unit-tested `resolveSummarizerProvider`.)
  - **`captain-memo stats` / `top` now show the active summarizer.** A new `Summarizer` line reports the RESOLVED provider (post-fallback — so a bad `codex,agy` shows as its real `claude-oauth` fallback, not the raw string), its model, and whether it's actually summarizing (`○ … (resolved, but NOT summarizing)` when the transport couldn't be built, e.g. `claude-oauth` with no login). `/stats` gained a `summarizer` field.
- Docs: USAGE gains a "pick exactly ONE" callout up front — install replaces (not adds), a combined value is invalid, and how to check which one is live.

### Notes
- Suite: 1125/1125.

## [0.25.0] — 2026-07-15

### Added
- **Opt-in autonomous self-update for git-clone installs (`CAPTAIN_MEMO_AUTO_UPDATE=1`).** A marketplace install already self-updates via Claude Code, but a local `git clone` install sat on old code until someone ran `git pull` + `captain-memo install`. With this flag, on session start Captain **fast-forwards the checkout to the newest stable `vX.Y.Z` tag on its own `origin`, runs `bun install`, restarts the worker, and shows a `⚓ Captain Memo auto-updated` banner** — then verifies the worker booted and **rolls back** if it didn't. Off by default (auto-pulling a developer's checkout should be a choice); no-op on a non-git / marketplace install. Throttled to one `git fetch` per 6h (`CAPTAIN_MEMO_AUTO_UPDATE_INTERVAL_MS`). The git mechanics are a moat-safe re-lift of the federation self-updater (which can't be shared directly — it lives under `src/worker/federation/`).

### Security
- **The feature was adversarially reviewed BEFORE release; two serious holes were found and fixed, so they never shipped:**
  - **Command-injection → RCE (git argument-injection).** The current branch name from `git rev-parse --abbrev-ref HEAD` flowed unsanitized into `git fetch … origin <branch>`; a repo whose HEAD is a branch named `--upload-pack=…` executed arbitrary code on an opted-in user's next session (reproduced end-to-end on git 2.47.3, and it fired *before* the clean-tree / ff-only gates). Fixed two ways: the branch positional is **dropped from the fetch entirely** (tag discovery doesn't need it), and any dash-leading branch/tag/sha is **refused** (`isSafeRefName`). Re-verified: a real dash-named-HEAD repo now bails before any git command runs.
  - **Origin invariant was not enforced.** Candidate tags came from `git tag --list` — the *entire* local tag namespace — so a contributor who added a fork remote could get a malicious `v99.0.0` fast-forwarded in, despite the "only from your own origin" promise. Now candidates are scoped to `git ls-remote --tags origin`, and `git fetch --tags --force` guarantees a name in that set resolves to origin's exact sha.
- Also hardened from the same review: **rollback** if the new code crash-loops (captures the prior HEAD sha, resets + reinstalls + restarts the old code); a **repo-identity gate** (only touch a checkout whose `package.json` name is `captain-memo`, so a marketplace install nested in an unrelated git repo can't mis-target it); a **concurrency lock** (only one session updates at a time); **`bun install` gets its own 300s budget** instead of the 20s `git fetch` cap (a half-written `node_modules` would crash the worker); **`GIT_TERMINAL_PROMPT=0` + ssh `BatchMode`** so an auth prompt can't stall session start; and suppression of a **redundant second worker restart**.

### Notes
- 20 dedicated unit tests (fake git port, no real git) cover every gate and the two exploits; the git path was also dry-run and the RCE reproduction re-run against the real repo. Suite: 1119/1119.

## [0.24.2] — 2026-07-15

### Fixed
- **`agy` summarizer was broken on Windows — two platform bugs, both now fixed.** The provider shipped in 0.24.0 assuming POSIX:
  - **Home isolation silently failed on Windows.** agy is a Go binary using `os.UserHomeDir()`, which reads `$HOME` on POSIX but `%USERPROFILE%` on Windows. The transport set only `HOME`, so on Windows agy ignored it, fell back to the real user profile, and would have **polluted the user's real `~/.gemini` history** (and grown it unbounded) — the exact thing the isolated home exists to prevent. Now sets **both** `HOME` and `USERPROFILE`.
  - **The OAuth token was symlinked, which throws `EPERM` on Windows.** `fs.symlinkSync` needs Administrator or Developer Mode on Windows, so every summarize would have crashed. The token is now **copied** on Windows (and re-copied when the real token is newer, so a re-login still propagates), while POSIX keeps the symlink (token refresh flows through the real home for free).
  - Home setup is now fail-safe: a missing token or a placement failure no longer throws — agy surfaces its own auth error on spawn, which is the better signal, and never crashes the worker.
  - New unit tests exercise the Windows branch (copy-not-symlink, re-copy-on-newer, POSIX-symlink, missing-token-no-throw) via injectable `isWindows`/`tokenSource`, so they run on the POSIX CI. Linux behavior re-verified live: real `~/.gemini` conversation count stays at delta 0. Suite: 1099/1099.

### Note
- This only affects `CAPTAIN_MEMO_SUMMARIZER_PROVIDER=agy` on Windows. `claude-oauth` (recommended on Windows) and `codex` were never affected.

## [0.24.1] — 2026-07-15

### Security
- **Pinned `qs` and `hono` past their advisories via `overrides` — `bun audit` goes from 10 findings (1 high, 9 moderate) to zero.** Both arrive transitively through `@modelcontextprotocol/sdk` (`sdk › express › body-parser › qs`, `sdk › @hono/node-server › hono`). The high was GHSA-88fw-hqm2-52qc: hono's CORS middleware reflecting any Origin with credentials when `origin` defaults to the wildcard.
  - **Reachability, checked before fixing rather than assumed: neither package is ever loaded.** captain-memo imports exactly two SDK entrypoints — `server/stdio.js` and `server/webStandardStreamableHttp.js` — and *neither* pulls in express or hono; the SDK's express-dependent code lives in `server/express.js` and `server/auth/*`, which we never import. The gateway is served by `Bun.serve`, and no file under `src/` or `bin/` references express, hono, or qs. So the advisories were not exploitable here.
  - Fixed anyway, because "unreachable today" is a property of current code, not a guarantee — a future HTTP/auth code path would have silently inherited a known-vulnerable CORS middleware. `overrides` makes it true regardless of what we import later.
  - Both bumps are semver-compatible (`qs` 6.15.1 → 6.15.3, `hono` 4.12.18 → 4.12.30); bumping the SDK itself would not have helped, as it is already at the latest (1.29.0) and still resolves the vulnerable ranges.
  - Suite: 1095/1095, typecheck clean.

## [0.24.0] — 2026-07-14

### Added
- **`agy` summarizer provider — a zero-key summarizer on a plain Google account.** `codex` (0.23.0) closed the gap for ChatGPT subscribers; this closes it for everyone else. `CAPTAIN_MEMO_SUMMARIZER_PROVIDER=agy` shells out to the Antigravity CLI (`agy -p`), authenticating off the Google OAuth token agy already stored. No Claude plan, no ChatGPT plan, no API key. Three of the six providers now need no key at all.
  - **Fastest of the three agent-CLI transports: ~3.4–5.5 s/call** on `Gemini 3.5 Flash (Low)`, the Flash/Haiku tier (measured; also the cheapest). Still an agent-runtime boot rather than inference, and still on the background tick, so it never blocks a prompt.
  - Model names are the **display names** `agy models` prints (`Gemini 3.5 Flash (Low)`), not slugs. An unrecognised value exits 1 and lists the valid ones — a typo fails loudly. The fallback chain still ends at the `default` sentinel (= pass no `--model`).
  - **Runs under an isolated `$HOME` (`<DATA_DIR>/agy-home`), and this is not optional.** `agy` has no `--ephemeral` equivalent and no home-override env var — it derives everything from `$HOME`, and *every* run persists a conversation (measured: **~364 KB and 3 conversation entries per single call**). Unmanaged, a summarizer on the prompt-window tick would grow `~/.gemini` without bound **and poison the user's `agy --continue` history** — their next `agy -c` would resume a *summarizer* conversation instead of their own work. So captain-memo points `$HOME` at a private dir with the real OAuth token **symlinked** in (a symlink, so re-login stays in sync) and prunes its own conversations after each call. Verified: the user's real `~/.gemini` conversation count stays at delta 0.
  - Always passes `--sandbox`; the summarizer must never execute model-authored commands (session tool-logs are semi-untrusted input).
  - **Requires agy ≥ 1.1.1.** Two upstream fixes there are non-negotiable for subprocess use: 1.1.1 fixed `agy -p` **hanging when run inside a subprocess** (it read stdin — a hang would strand `processBatch`'s in-flight guard and silently halt the observation queue), and fixed print mode exiting 0 with empty output on a server-side failure, which is otherwise indistinguishable from success.

### Notes
- **Argument order in the agy transport is load-bearing and is enforced by a test.** `--print`/`-p` is a *string* flag whose value IS the prompt — it is not a boolean. `agy -p --model "<m>" "<prompt>"` makes `-p` swallow the literal string `"--model"`; agy then answers *"I am running on Gemini 3.5 Flash"*, silently discards the real prompt, and **exits 0**. It does not fail — it succeeds against the wrong input. The correct form is `agy --sandbox --model "<m>" -p "<prompt>"`, with the prompt always the final element. `summarizer-agy.test.ts` asserts this so nobody can "tidy" the flags and reintroduce it.
- Suite: 1095/1095. moat-guard green (master carries no federation code).

## [0.23.0] — 2026-07-14

### Added
- **`codex` summarizer provider — the zero-key option for users with no Claude subscription.** Until now every provider assumed either an Anthropic plan (`claude-oauth`, `claude-code`) or a paid API key (`anthropic`, `openai-compatible`); someone with only a ChatGPT Plus/Pro account had no way to get observations. `CAPTAIN_MEMO_SUMMARIZER_PROVIDER=codex` shells out to `codex exec --json` and authenticates off `codex login`. Defaults to `gpt-5.4-mini` (the Haiku-tier pick). Codex reports real token usage, so observations get accurate work-token costs — something the `claude-code` transport cannot provide.
  - **~6–7 s/call, and the model does not change that.** Measured across the whole ladder (`gpt-5.4-mini` → `gpt-5.6-sol`) the latency is flat, because the cost is `codex exec` booting an agent runtime, not inference. A smaller model saves quota, not wall-clock. This never reaches the user: summarization runs on the worker's 5 s background tick and collapses an entire prompt window into a single call.
  - **A ChatGPT account gates the model list server-side** — `gpt-5.4-nano` and every `gpt-5.1-*` slug are rejected with "not supported when using Codex with a ChatGPT account". The fallback chain therefore ends at the sentinel `default`, meaning "send no `-m` at all", which the account always accepts. Users never need to know which slugs their plan allows.
  - Runs with `--ignore-user-config --ephemeral --sandbox read-only`. The first is load-bearing: a user's `~/.codex/config.toml` may set a heavyweight reasoning effort *and register MCP servers* (including captain-memo itself), which would otherwise be booted as child processes on every single summarize call.
- **`CAPTAIN_MEMO_WATCH_MEMORY=auto` — auto-discover every installed assistant's memory.** Captain only ever indexed the one hand-written glob you gave it, which in practice meant Claude's memory and nothing else, even with Codex/Gemini/Cursor installed alongside. The sentinel `auto` probes the machine and expands to whichever memory locations actually exist: `~/.claude/CLAUDE.md`, per-project Claude memories, `~/.codex/`, `~/.gemini/`, `~/.cursor/rules/`, and repo-level `AGENTS.md` / `CLAUDE.md` / `.github/copilot-instructions.md`. It composes with your own globs (`auto,/my/notes/*.md`), and is now the recommended install default.
  - Each indexed doc carries a `tool` metadata tag, so provenance survives — `filename_id` is no longer unique once three assistants can each own an `AGENTS.md`.
  - **Credentials and session logs are structurally unindexable, not blocklisted.** Every discovery glob must end in `.md`/`.mdc`, which is enforced by a test. That single rule is what keeps `~/.codex/auth.json`, `~/.gemini/oauth_creds.json`, `~/.codex/sessions/**.jsonl` (53 MB of transcripts on the dev box) and `*.sqlite` out of the corpus — a blocklist is something you forget to update when a vendor adds a file.

### Fixed
- **The file watcher was blind to hidden directories, so repo-level memory never indexed.** Both glob scans defaulted to `dot: false` (`index.ts` omitted it, `watcher.ts` set it explicitly), which meant `~/projects/*/.claude/CLAUDE.md` matched **zero** files despite existing — as would any `.github/` or `.cursor/` rule file. Both scans now pass `dot: true`.

### Notes
- Suite: 1087/1087. `master` remains free of federation code (moat-guard green).

## [0.22.2] — 2026-07-12

### Fixed
- **Integration tests silently inherited the developer's real `worker.env`.** A spawned test worker calls `loadWorkerEnv()`, which reads `CONFIG_DIR/worker.env` and injects every variable **not already in `process.env`**. On any machine that also runs a real captain, that meant `~/.config/captain-memo/worker.env` — the developer's own live config (`EMBEDDER_ENDPOINT`, `EMBEDDER_API_KEY`, `QM_DEDUP`, `TIDE_*`, `RECALL_AUDIT`, `FEDERATION_*`, …) — quietly became the fixture's config. Tests therefore behaved differently depending on **whose box they ran on**: green in CI, and able to fail (or falsely pass) locally. Every worker-spawning integration test now pins `CAPTAIN_MEMO_CONFIG_DIR` to its own temp dir (`paths.ts` honours it), so no `worker.env` is found and **nothing is inherited**. Suite: 1072/1072.

## [0.22.1] — 2026-07-12

### Fixed
- **Background jobs could write to the database *after* the worker shut it down.** `stopResources()` cleared all six interval timers and then immediately closed the stores — but `clearInterval` cancels the *schedule*, not work already **in flight**. Every background slice (ingest batch, Tide sweep, Quartermaster dedup/supersede, promotion) is async and yields to the loop, so a slice that started before `stop()` kept running and then wrote its result / audit row into a closed DB: `RangeError: Cannot use a closed database`, thrown from a timer callback — an **unhandled rejection with no caller to attribute it to**. `stop()` now drains every in-flight job (`Promise.allSettled`) before releasing the handles.
  - Symptom in the wild: a phantom test failure that attached itself to whichever test happened to be running when an orphaned tick fired, so the "failing test" *migrated between files run-to-run* and never reproduced in isolation. The full suite is green again (1072/1072).

## [0.22.0] — 2026-07-12

### Added
- **`captain-memo connect kimi` — share the corpus with Kimi CLI, and set it up on your own local Ollama.** Registers the captain-memo MCP server into kimi (`kimi mcp add captain-memo -- …` → `~/.kimi/mcp.json`) so Kimi reads the SAME local memory as Claude Code, Codex, Gemini, opencode and the rest. It also writes `~/.kimi/config.toml` for you: the local Ollama provider (`openai_legacy` at `http://127.0.0.1:11434/v1`) plus one `[models."<id>"]` alias per model from `ollama list` — so **Kimi runs entirely on your own machine, with no Moonshot key and no login**, and `kimi -m "<id>"` reaches every model you have pulled. Verified against kimi-cli 1.48.0.
  - Honest by construction: a box with **no** local Ollama models gets **nothing** written (a `base_url`-only config would claim a capability you don't have), and it tells you to pull a model.
  - The root `default_model` is only kept if it still **resolves** to a declared alias, so an `ollama rm` can never leave Kimi pointing at a model that's gone (it would die with "LLM not set" while the installer claimed success).
  - An **embedding** model is never chosen as the default — `ollama list` returns embedders (this project's own docs tell you to pull one) and an embedder cannot chat.

## [0.21.0] — 2026-07-12

### Changed
- **opencode is a first-class cross-AI tool in the `connect` docs.** De-staled the `connect`/install prose and the `KNOWN_TOOLS` comment that still enumerated only "Codex, Gemini, Cursor" — opencode (and the other adapters) are auto-detected and wired by `captain-memo connect`; the help text and comments now reflect that.

## [0.20.0] — 2026-07-11

### Changed
- **Recency-aware ranking — gentle temporal blend.** The `current/latest` temporal re-rank (`applyTemporalRerank`) is now a *gentle, bounded multiplicative blend* rather than a recency-dominant reorder: `final = score · (temporalFloor + (1 − temporalFloor)·exp(−ln2·age_days/halflife))`. Fresh observations win near-ties **without burying a more-relevant older fact**, curated `memory`/`skill` hits are exempt (factor 1 — never demoted below a fresh observation), and undated or future-dated hits stay neutral (×1). Observation half-life default is now **21d** (was 7d). New tunable **`temporalFloor`** (`CAPTAIN_MEMO_TEMPORAL_FLOOR`, default `0.5`) sets the gentleness — a maximally-stale observation keeps ≥ `temporalFloor` of its relevance; lower is sharper, `1.0` disables recency. The `legacy` profile is unchanged (byte-identical); `v2` (the OSS default) now ships the gentle blend.

## [0.19.0] — 2026-07-09

### Added
- **Google Antigravity CLI (`agy`) support.** `agy` is the successor to the Gemini CLI (Gemini CLI is retired for consumer tiers on 2026-06-18). `captain-memo install` / `connect` now detects `agy` and wires captain-memo into its own MCP config (`~/.gemini/config/mcp_config.json`), so an `agy` session gets the full captain-memo memory toolset. Verified live against agy 1.1.0: it discovers all of captain-memo's tools from the wired config. There is no `agy mcp add` subcommand, so the registration is an idempotent config-file merge (top-level `mcpServers`, same stdio shape as Cursor's mcp.json; foreign servers preserved).

### Fixed
- **Manifest version drift.** `.claude-plugin/marketplace.json` had lagged at 0.17.0 while the plugin was 0.18.0; all three manifests (`package.json`, `plugin.json`, `marketplace.json`) are re-synced and the committed `plugin/dist` bundle is rebuilt at the current version, so the version-consistency checks pass again.

## [0.18.0] — 2026-07-08

### Added
- **Shared git checkout coordination on the work board.** `work_set`/`work_active` now treat a shared git working tree as a first-class resource: editing a file in a real repo stamps `{repo_root, branch, is_dirty}` on the claim; `work_active` surfaces `repo_contention[]` (who holds a checkout, its branch, and dirty/clean — host-local) and fires `overlaps_with_mine` on a shared working-tree root, not just an identical file path; and a new advisory `Bash` PreToolUse hook warns before a mutating git op (`checkout`/`switch`/`commit`/`reset`/`stash`/…) on a checkout another session is using, suggesting `git worktree add` instead. Scratchpad claims are unchanged (no false cross-session overlaps). Git detection (`rev-parse --show-toplevel` + `status --porcelain`) is short-TTL cached and fail-open. Advisory only — never blocks.

## [0.17.0] — 2026-07-05

### Added
- **Local device pairing — pair a second device (phone, another machine) to this captain's memory, no hub required.** `captain-memo gateway pair|list|revoke` mints/lists/removes bearer tokens; the worker serves an authenticated HTTP-MCP listener (localhost-only, started only when a device is paired) that the operator reaches via their own reverse proxy + TLS. Full tool access per paired device in this release — no separate identity, no peer concept, no new process to manage.

## [0.16.0] — 2026-07-05

### Added
- **Vendor provenance — tag every captured observation with which AI tool wrote it.** A new closed
  9-member tag (`claude-code`, `codex`, `cursor`, `gemini`, `opencode`, `vibe`, `vscode`, `jetbrains`,
  `unknown`) is stamped on capture and surfaced as `metadata.origin_agent` on every search and
  `get_full` hit. Detection is environment-signal based (an explicit `AI_AGENT` override, or
  `CLAUDECODE`/`CLAUDE_CODE_ENTRYPOINT` for Claude Code) and never fails a capture — an absent or
  unrecognized signal always degrades to `unknown`.
  - Additive SQLite migration (nullable column, no default) — old rows read back as `unknown`, zero
    downtime, zero behavior change for anything that doesn't reference the new field.
  - Foundational: today only Claude Code's hooks actively write observations (the other 7 tools are
    read-only recall via MCP), so this mostly tags existing captures — it's the plumbing a future
    per-vendor capture path needs to already have somewhere to land.

### Fixed
- Cross-AI tool matrix documentation (README, `docs/cross-ai-tools.md`, two CLI help strings) was
  still listing only the original 3 tools (Codex, Gemini, Cursor) even though `opencode`, Mistral
  Vibe, VS Code, and JetBrains adapters already worked — now all 7 are documented consistently.

## [0.15.0] — 2026-07-04

### Added
- **Work-coordination board — file-overlap and semantic-overlap warnings between agents on the same machine.**
  A new `PreToolUse` hook publishes a transient claim ("agent X, session Y is touching these files") before
  every Edit/Write/MultiEdit/NotebookEdit; any other AI tool sharing this captain (Claude Code, Codex, Gemini
  CLI, Cursor) editing overlapping files is flagged at once.
  - Two independent overlap passes: **file** (glob/path intersection, conservative — over-warns rather than
    misses a collision) and **semantic** (embeds each claim's declared intent and flags two agents working on
    the same thing in *different* files, which the file pass can't see). The semantic pass never blocks on the
    embedder — it compares only already-cached vectors and warms the cache in the background, so a brand-new
    claim's semantic overlap surfaces a beat later, not on the very first edit.
  - Claims are advisory leases (default 30 min), not locks — reaped lazily on read, so a crashed session never
    leaves a phantom claim blocking an area.
  - New MCP tools: `work_set`, `work_active`, `work_clear` (see README).

## [0.14.0] — 2026-06-25

### Added
- **Memory backup & restore — move a captain's memories to a new install, or recover them.** New
  `captain-memo backup create|restore|info` produces one portable `.tar.gz` of the durable corpus
  (`meta.sqlite3`, `observations.db`, `vector-db/embeddings.db`), config, and the `worker.env` secrets,
  with a checksummed `manifest.json`.
  - `create` takes a **live hot snapshot** via SQLite `VACUUM INTO` — the worker keeps running, no
    downtime — then writes the archive atomically (`.partial` → rename) and `chmod 600`. The archive
    contains API keys, so a loud warning says so. `--no-vectors` makes a smaller, re-embed-on-restore
    archive; the embedder-identity probe is time-bounded so a wedged worker can't stall a backup.
  - `restore` is **validate-before-touch**: it verifies the manifest and every file checksum before
    stopping the worker or moving a byte. It moves the existing corpus **and** config/secrets aside to a
    recoverable `.pre-restore-*` dir, then replaces in place (refuses a non-empty target without
    `--force`). Vectors are reused when the target embedder matches the backup and otherwise rebuilt
    from source via reindex.
  - `info` prints a backup's manifest (counts, embedder, version, whether it carries secrets/vectors)
    without restoring; untrusted manifest fields are sanitized before display.
- File selection is an explicit allowlist — only the durable corpus, config, and secrets are captured;
  transient and host-specific files are excluded by construction.

## [0.13.1] — 2026-06-23

### Added
- **More tools share the one corpus via `connect`.** New installers register the captain-memo MCP server in:
  **opencode** (merge `~/.config/opencode/opencode.json` — MCP + OpenRouter/local providers + a permissive agent;
  the OpenRouter key is written by `{env:OPENROUTER_API_KEY}` reference, never a literal), **Mistral Vibe**
  (append a managed `[[mcp_servers]]` block to `~/.vibe/config.toml`), **VS Code** Copilot agent mode (merge
  `~/.config/Code/User/mcp.json`), and **JetBrains** AI Assistant (assisted-manual — MCP is UI-only, so it writes
  a paste-ready snippet and points at Settings | Tools | AI Assistant | MCP).
- `captain-memo connect opencode --local-provider <ollama|vllm|lmstudio>` selects the local runtime to configure.

## [0.13.0] — 2026-06-18

### Added
- **Supersede stale facts (conservative first slice).** Version-aware supersede detection — when a newer version of the same fact appears (e.g. "talq v0.51.12" vs "v0.6.0"), the older observation is linked as superseded and **demoted (not hidden)** at search time. Detection is **OFF by default** (`CAPTAIN_MEMO_QM_SUPERSEDE=1` to enable); fully reversible. New `captain-memo supersede list|undo` CLI to inspect and reverse links. No behavior change out of the box.

## [0.12.0] — 2026-06-18

### Added
- **Search quality — hybrid weighted fusion.** Hybrid search now blends real cosine + BM25
  (weighted fusion), with temporal-intent detection that surfaces the newest fact for
  "latest/current/last …" queries, plus a proper-noun boost for rare named entities. Enabled
  by default (the new `v2` rank profile). Set `CAPTAIN_MEMO_RANK_PROFILE=legacy` to restore
  the prior ranking.
- **`captain-memo eval` harness** (freshness oracle + optional LLM judge) for measuring
  ranking quality against a golden query set.

## [0.11.2] — 2026-06-17

### Added
- **`captain-memo restart [--force]`** — restart the local worker (reload config / recover) as a
  first-class command. Linux uses the supervisor restart (`systemctl --user restart`); Windows stops and
  restarts the Scheduled Task. Default drains gracefully via `/shutdown` first; `--force` hard-stops a
  wedged worker.

## [0.11.1] — 2026-06-15

### Added
- **Build edition in `/stats` + the SessionStart banner.** The worker now reports its build
  edition, so the banner reads e.g. `⚓ Captain Memo v0.11.1 (OSS)` —
  derived from the checkout (no per-branch constant), so it's accurate without manual upkeep.

## [0.11.0] — 2026-06-14

### Added
- **`captain-memo doctor` now detects version drift.** Two read-only checks catch the
  "running stale code after an update" traps:
  - **worker version** — flags when the running worker's version is behind the installed
    code (a reinstall that didn't actually restart the worker), with `captain-memo install`
    as the remedy.
  - **checkout** — flags when the local clone is parked on a stale branch (a rebuild would
    reproduce the old version) and recommends switching to the remote branch that *contains*
    your current history, so you're never steered onto a divergent line. Git-only, no network.

## [0.10.1] — 2026-06-14

### Fixed
- **Windows: re-running `install` to update now actually restarts the worker.** The worker
  Scheduled Task is `MultipleInstancesPolicy=IgnoreNew`, so the old `start()` no-op'd when a
  worker was already running — leaving the previous process serving stale code after every
  update. The Windows install path now `restart()`s (force-stop + port reclaim + start).
- **Windows: `install` no longer churns `worker.env` on a no-op reinstall.** The file is now
  rewritten (and re-ACL'd) only when its content actually changes, so an unchanged config
  leaves the file byte- and mtime-identical — settings are never needlessly rewritten.
- **`captain-memo config show` now reflects the real worker config.** It seeds `worker.env`
  (via `loadWorkerEnv()`) before printing, so it shows your actual embedder endpoint/model/key
  instead of the built-in `localhost`/`voyage-4-nano` defaults. Precedence stays
  shell env > worker.env > default.

## [0.10.0] — 2026-06-13

### Added
- **Visible self-upgrade (git-free).** Install the plugin from the GitHub
  marketplace and Claude Code auto-fetches new versions — no git needed. When a newer version
  goes live, the existing SessionStart self-heal restarts the now-stale worker and Captain Memo
  now shows a one-time **`⚓ Captain Memo self-upgraded: vX → vY`** banner, tracked via a
  `DATA_DIR/.install-version` marker. Fully best-effort and settings-safe: it touches only the
  marker + worker process — **never** `worker.env`, config, or corpus data. Opt out of the auto
  worker-restart with `CAPTAIN_MEMO_DISABLE_SELF_HEAL=1`.

## [0.9.0] — 2026-06-13

### Added
- **Captain Remember — a first-class curated-memory WRITE path (the Captain can now *be* the memory).**
  Captain Memo could already *read* the `memory` channel; it can now *persist* curated entries through one
  internal `writeMemory()` primitive fed by three thin callers — a new MCP `remember` tool (beside
  `search_memory`), a `captain-memo remember` CLI command, and an opt-in autonomous **promotion** job that
  distils durable, high-signal observations into curated memory. Caller supplies `body` + `type` (required);
  `name`/`description`/`slug` are optional — the summarizer fills anything missing, with a deterministic
  fallback so a write **never** blocks on the LLM. **Dedup is update-in-place:** an overlapping entry
  (filename/slug collision or semantic similarity) updates the existing file rather than spawning a
  near-duplicate, and the entry is indexed **in-process** (no watcher round-trip). Writes are atomic
  (temp-file + rename) and never silent — a failure returns a structured `{ ok: false, reason }`.
- **Promotion is opt-in and OFF by default** (`CAPTAIN_MEMO_PROMOTE_ENABLE=1`). When on, a heartbeat-safe
  periodic tick (sibling to the Quartermaster timer) judges recent durable observations "remember forever?",
  writes survivors via the same `writeMemory()` path with provenance, is idempotent (never re-promotes), and
  is bounded per run. Promotion targets `CAPTAIN_MEMO_REMEMBER_DIR` (default `~/.claude/memory/`).
- **New config (all optional; surfaced in `captain-memo config show` + `doctor`):**
  `CAPTAIN_MEMO_REMEMBER_DIR` (`~/.claude/memory/`), `CAPTAIN_MEMO_PROMOTE_ENABLE` (`0`),
  `CAPTAIN_MEMO_PROMOTE_INTERVAL_MS` (`21600000` / 6h), `CAPTAIN_MEMO_PROMOTE_MAX_PER_RUN` (`5`),
  `CAPTAIN_MEMO_REMEMBER_DEDUP_THRESHOLD` (`0.85`).

## [0.6.0] — 2026-06-05

### Added
- **Quartermaster — automatic near-duplicate merging (opt-in, OFF by default).** A writer-only,
  heartbeat-safe background curator that folds near-identical observations together with **no human
  in the loop** — but only behind a deliberately strict triple lock: title-similarity **AND** cosine
  **≥0.98** (computed in-process over vectors already in the index — zero new embeddings) **AND** the
  negation/identifier guard. It **never auto-folds a memory you drilled into or pinned** (`is_anchored`),
  every fold is fully reversible via the `merge_events` ledger (`captain-memo dedup --undo`, `restore <id>`),
  and the worst outcome is a reversible archive — nothing is ever deleted. The sweep yields between groups
  (and within large ones) and aborts the instant ingest is queued, so the worker's heartbeat is never
  starved. Enable with `CAPTAIN_MEMO_QM_DEDUP=1`.
- **Quartermaster observability in `/stats`.** A `qm` block reports the switch state, the cosine gate,
  and the last run (`merges`, `rows_scanned`, `skipped_no_vector`, `aborted_for_ingest`, `errored`) from a
  new `qm_runs` audit ledger (migration v10) — so an enabled curator is fully legible: you can see exactly
  what it folded, what it skipped for lack of a vector, and whether a run errored.
- **Quartermaster config (all optional):** `CAPTAIN_MEMO_QM_ENABLED` (master switch),
  `CAPTAIN_MEMO_QM_DEDUP` (the auto-merge job, default off), `_QM_DEDUP_COSINE` (`0.98`),
  `_QM_DEDUP_TITLE` (`0.5`), `_QM_DEDUP_WINDOW` (`500`), `_QM_DEDUP_INTERVAL_MS` (`3600000`),
  `_QM_SLICE_MS` (`150`).

## [0.5.5] — 2026-06-05

### Fixed
- **Dedup safety hardening — `captain-memo dedup --apply` is now safe on a multi-project corpus.**
  Four substrate fixes to the merge engine:
  - **Project-scoped merges.** Dedup now groups and folds **only within the same project (and branch)**.
    It can no longer merge near-identical titles across different projects — which previously summed
    unrelated projects' recall counters into one row, corrupting both.
  - **Meaning-aware merge guard.** Opposite-meaning titles ("users table missing" vs "Inspected users
    table") and rows carrying different load-bearing identifiers ("timeout 30s tenant A" vs "5s tenant B")
    are no longer folded together. Negation is detected even in contractions ("isn't" vs "is").
  - **Append-only merge ledger.** Repeated merges into the same survivor can no longer clobber each
    other's member list, so **`captain-memo dedup --undo` now reliably reverses every merge** — counts
    and recency restored exactly, with no stranded, unrecoverable members.
  - **Crash-safe `reindex --force`.** Re-embeds and swaps vectors in atomically (embed-then-swap). A
    failed embed can no longer leave observations with **no** vector — previously the delete-then-rebuild
    order could drop a row out of dense search on any embed error.

### Added
- **`docs/tide-quartermaster.md`** — the canonical Tide & Quartermaster memory-lifecycle design note
  now ships in the repository.

## [0.5.4] — 2026-06-05

### Added
- **Tide tiering (opt-in).** Idle, low-buoyancy observations now auto-demote through a lifecycle —
  `active → dormant → archived` — via a bounded, heartbeat-safe background sweep. **Dormant and
  archived rows are never deleted and never de-indexed**: they're excluded from the default
  auto-injected context but stay fully reachable (down-ranked) in explicit `/search`, and a single
  recall re-floats them. Strong guardrails: any observation ever drilled into (`get_full`) is
  permanently protected from auto-ebb, plus age gates (default 90d to dormant, 180d to archived) and
  hysteresis. Archive is the worst automatic outcome — deletion stays manual. **Off by default**
  (`CAPTAIN_MEMO_TIDE_TIERING=1` to enable); the v0.5.3 read-time re-rank is unaffected and stays on.
- **`captain-memo restore <id>`** — re-surface a sunk observation (distinguishes a real restore from
  an already-active no-op from a non-existent id). **`captain-memo observation sunk [--archived|--ebbed]`**
  lists the dormant/archived tiers. The stats panel shows tiering on/off.
- **Tiering config (all optional):** `CAPTAIN_MEMO_TIDE_TIERING`, `_EBB_THRESHOLD` (`0.30`),
  `_SURFACE_THRESHOLD` (`0.70`), `_ARCHIVE_THRESHOLD` (`0.05`), `_AGE_FLOOR_DAYS` (`90`),
  `_ARCHIVE_AGE_DAYS` (`180`), `_SWEEP_BATCH` (`256`), `_SWEEP_MS` (`60000`).

### Changed
- **Friendlier CLI errors when the worker is down.** A dead-worker connection now prints an
  actionable "worker not reachable — start with `bun run worker:start`" hint with a non-zero exit,
  instead of a raw stack trace (applies to every command).

## [0.5.3] — 2026-06-05

### Added
- **Tide — memory-lifecycle re-ranking (on by default).** Observation search results are now
  re-ranked by *buoyancy* — how afloat a memory is in its own right, from recall recency and a
  slow-moving per-row *stability* that only grows when a memory is recalled. Buoyancy is applied as a
  **bounded** post-fusion multiplier `B0 + (1−B0)·buoyancy` (floor `B0 = 0.30`), so a stale-but-relevant
  hit is gently demoted but **never** buried under a fresh-but-irrelevant one — relevance always
  dominates. A single recall re-floats a long-dormant memory (its stability survived the dormancy).
  The MVP only re-ranks and strengthens; it never moves, hides, or deletes anything.
- **Tide panel in `/stats`, `captain-memo stats`, `top`, and the TUI.** Shows whether Tide is on,
  the relevance floor, how many observations have been strengthened (the live signal — it ticks up
  with use), the max stability reached, and the lifecycle-tier breakdown (active / dormant / archived).
- **Tide config (all optional, sensible defaults):** `CAPTAIN_MEMO_TIDE_ENABLED` (default on),
  `CAPTAIN_MEMO_TIDE_RELEVANCE_FLOOR` (`0.30`), `CAPTAIN_MEMO_TIDE_S0_OBSERVATION_DAYS`/`_MEMORY_DAYS`/`_SKILL_DAYS`,
  `CAPTAIN_MEMO_TIDE_W20`, `CAPTAIN_MEMO_TIDE_SRC_AUTO`/`_SEARCH`/`_DRILL`, `CAPTAIN_MEMO_TIDE_STAB_GAIN`,
  `CAPTAIN_MEMO_TIDE_STAB_CAP_DAYS`. Every threshold is config-driven — none are code constants.

### Changed
- **Observation search re-rank now uses Tide instead of the older flat recency decay.** The previous
  decay (`exp(−ln2·age/90d)`, floor 0) could fully zero a relevant-but-old hit; Tide's bounded
  multiplier (floor 0.30) is strictly gentler on relevance and carries **zero data movement**.
  Prefer the old behaviour? Set `CAPTAIN_MEMO_TIDE_ENABLED=0` and restart the worker.

### Database
- **Migration v8 (`add_tide_lifecycle`) — additive and safe.** Adds `stability_days`, `tide_state`,
  `tide_state_changed_at`, `is_anchored`, and a partial index on the non-default tier. Applies
  automatically on first start; no reindex, no re-embedding.

## [0.5.2] — 2026-06-05

### Fixed
- **Threaded Workers now load `worker.env`.** A Bun `Worker` does not inherit the main thread's
  runtime-mutated `process.env`. On Linux the systemd `EnvironmentFile=` masks this (the real env is
  inherited by every child), but on Windows (Scheduled Task, no env file) the threaded writer and
  reader engines fell back to defaults — `voyage-4-nano@localhost`, wrong dimension — so vector search
  silently degraded while the main thread looked correct. Each Worker now calls `loadWorkerEnv()` at
  the top of `boot()`, before building its options.
- **`reindex` no longer times out on large corpora.** The main→engine thread RPC used a fixed 10s
  deadline, so a full reindex (which re-embeds the whole corpus — minutes of work) returned a
  `503 thread_rpc_timeout` while the writer was still running, reporting failure on an eventual
  success. Known-long writes (`/reindex`) now get a 30-minute ceiling (override via
  `CAPTAIN_MEMO_REINDEX_MS`); all other ops keep the 10s default.

## [0.5.1] — 2026-06-04

### Added
- **Unified cross-AI install.** `captain-memo install` now auto-detects other MCP-speaking coding
  tools on the machine (Codex, Gemini CLI, Cursor) and wires each to the same local worker — registers
  the MCP server + installs the portable skill — so they share one corpus with zero manual setup. New
  `captain-memo connect` command (`connect`, `connect --list`, `connect <tool>`) does it on demand;
  `install --no-cross-ai` skips it. Best-effort: a wiring failure never fails the core install.

## [0.5.0] — 2026-06-04

### Added
- **Cross-AI memory — one corpus, many AI tools.** The worker is agent-agnostic and ships an MCP
  server, so any MCP-speaking coding agent can share the *same* local memory the way Claude Code does.
  This release adds a portable **skill** (`skills/captain-memo/SKILL.md` — one file that loads in Claude
  Code, Codex, and Gemini CLI alike) that tells the model when to recall, plus a setup guide
  (`docs/cross-ai-tools.md`) for wiring up **Codex** (`codex mcp add`), **Gemini CLI**
  (`gemini mcp add --trust`), and **Cursor**. Verified live: Codex *and* Gemini CLI both recalled an
  observation Claude Code had captured, from the same worker — no duplicated store. The MCP tools are
  recall-only (search + drill); capture stays automatic where the tool has lifecycle hooks.

## [0.4.0] — 2026-06-04

### Added
- **Reader pool — concurrent, restart-proof search.** The threaded worker now runs one **writer**
  engine (ingest, background ticks, and the `/health` heartbeat) plus a pool of **read-only reader**
  engines that serve searches on their own threads. Previously every search ran a synchronous
  sqlite-vec KNN scan (~290 ms over a large corpus) on the single engine thread, so a burst of
  recalls — one fires on every prompt — could stall the heartbeat past its 5 s freshness window and
  get the worker restarted. Reads now run off the heartbeat path entirely: the writer stays
  responsive under load, concurrent searches run in parallel, and the failure mode is graceful (a
  saturated read returns 503, it never blocks the writer). Configure with
  `CAPTAIN_MEMO_READER_POOL_SIZE` (default `2`, range `0`–`8`; `0` restores the single-engine
  behavior). Active only in threaded mode (`CAPTAIN_MEMO_WORKER_THREADED=1`).

## [0.3.2] — 2026-06-04

### Security
- **The worker now binds to `127.0.0.1` (loopback) only — never all interfaces.** The
  worker's HTTP API (search, stats, `/shutdown`) is unauthenticated and was binding
  `0.0.0.0` by default, so on any box with a public IP or an untrusted LAN the corpus was
  reachable off-box and anyone could `POST /shutdown` to kill the worker. It is now bound to
  loopback only, with no opt-out — the captain is a local memory layer and must never be
  exposed off-box. Local clients (CLI, hooks, MCP) are unaffected; they already connect via
  `localhost` → `127.0.0.1`.

### Fixed
- **The observation summarizer no longer discards a whole observation over one unknown
  `type`.** When the model returned a `type` outside the allowed set (e.g. `review`), schema
  validation threw and the entire observation — title, narrative, facts, concepts — was
  dropped. An unknown type is now coerced to the neutral default `change` (and logged); only
  a genuinely structural failure (missing title, etc.) still rejects.

## [0.3.1] — 2026-06-04

### Fixed
- **Threaded worker (`CAPTAIN_MEMO_WORKER_THREADED=1`) now starts on Windows.** Its
  integration test spawned the worker from a path built with `URL.pathname`, which on
  Windows is `/C:/…/index.ts` — a leading slash before the drive that `bun <path>` cannot
  resolve. The spawned worker exited with *"Module not found"* before it ever bound a port,
  so the test timed out as "never healthy" (Windows CI only; Linux was never affected
  because there `URL.pathname` is already a valid absolute path). The path is now built with
  `fileURLToPath`, and the engine thread is spawned from a `URL` object (the portable form)
  instead of a `file://` string.

### Added
- **The threaded flag is now always safe to enable.** If the engine thread cannot come up —
  the Worker constructor throws, it crash-loops past the supervisor cap, or it never posts a
  first heartbeat — the worker now **falls back to the single-threaded path inline** rather
  than leaving a dead, never-listening process. Engine spawn / `error` / `fatal` events are
  also logged now (they were previously swallowed), so a failed engine is visible in the
  worker log. Default-off; the single-threaded path is unchanged.

## [0.3.0] — 2026-06-03

### Added
- **Threaded worker (opt-in via `CAPTAIN_MEMO_WORKER_THREADED=1`).** The worker can now
  run a thin HTTP/health main thread plus a dedicated **engine thread** that owns all
  `bun:sqlite` work — search, ingest, the observation pipeline, the file watcher. Heavy
  *synchronous* work can therefore no longer starve `GET /health`: the main thread answers
  it **instantly from an engine heartbeat** (honest — a genuinely-stuck engine still
  surfaces as `degraded`, with the stalled op + duration logged). This removes the failure
  mode where a busy-but-alive worker was misjudged dead and force-restarted into a thrash
  that caused multi-minute outages. An engine crash is **respawned in-process** (sub-second),
  with a crash-loop cap. **Default-off**; cross-platform; the single-threaded path is
  unchanged and remains the default.

### Fixed
- **Atomic worker restart.** Recovery now issues a single atomic `systemctl restart`
  (one supervisor-owned job) instead of a separate stop-then-start, so a recovery
  interrupted mid-way can no longer leave the worker stopped with nothing to revive it.
  Added `TimeoutStopSec=10` so a stop completes promptly instead of waiting the 90 s default.

## [0.2.21] — 2026-06-02

### Fixed
- **The self-heal no longer thrashes the worker (root cause of the restart storm).**
  `UserPromptSubmit` reclaimed (force-killed + restarted) the worker on a **single**
  failed `/inject/context` — but that endpoint embeds the prompt to search, so a
  slow/flaky Voyage roundtrip makes it time out while the worker is perfectly alive.
  One blip could kill a busy worker mid-embed → it restarts → the next prompt lands
  during the ~10 s (VBS-launcher) startup → reclaim again → a self-sustaining cascade
  (dozens of restarts off one Voyage blip; only **one** genuine crash all day).
  `UserPromptSubmit` now **confirms** the outage with quick `/health` re-probes — the
  same confirm-then-reclaim the watchdog got in 0.2.16 — and only reclaims if `/health`
  stays unreachable. A live worker answers in ms, so the common case adds ~nothing.
  `SessionStart`'s `waitHealthy` budget also went 8 s → 15 s (override:
  `CAPTAIN_MEMO_SESSION_START_WAIT_HEALTHY_MS`) so the slower launcher startup isn't
  mistaken for a dead worker. (`probeHealthOnce`/`probeHealthyWithRetries` moved to
  `src/shared/worker-health-probe.ts`, shared by the hook and the watchdog.)

### Notes
- The rare genuine `0xC0000409` worker crash is a known Bun 1.3.14 Windows defect
  (oven-sh/bun #30031 / #29546 / #27692 — no fixed release yet). The 0.2.18/0.2.19
  backoffs reduce the trigger (Voyage flakiness); this fix stops one crash from
  cascading into a restart storm. Upgrade Bun once a Windows-stability release lands.

## [0.2.20] — 2026-06-02

### Fixed
- **The worker no longer shows a console window (Windows).** The Scheduled Task launches
  `bun` with an interactive token, so the worker popped a console window on every start.
  It now launches through a hidden `wscript` + `scripts/hidden-launch.vbs` wrapper — no
  console, no admin. The wrapper WAITS on the `bun` child, so the task stays "Running" for
  the worker's lifetime (the crash-recovery / `IgnoreNew` lifecycle and the port-based
  reclaim are unchanged) and propagates the child's exit code. S4U needs elevation and
  `conhost --headless` detaches (breaking the lifecycle) — both verified dead ends here;
  the VBScript host is the only no-admin option (validated live: worker runs hidden).
  Trade-off: a few seconds of extra startup latency (the `wscript`→`bun` hop).

## [0.2.19] — 2026-06-02

### Added
- **The embed-retry queue now backs off exponentially too.** Failed embeds (Voyage
  overloaded/down — timeouts, truncated responses) used to retry on a fixed 60 s tick;
  a chunk that keeps failing now waits progressively longer **per row** (~15-30 s on the
  first failure, then exponential with full jitter, capped at 10 min), so a Voyage outage
  stops being hammered while a transient blip still recovers fast. Mirrors the summarizer
  backoff from 0.2.18 (reuses `computeBackoffMs`; new `embedRetryDelayMs` helper, unit-tested).

### Fixed
- `/captain-memo:stats` now surfaces the `Worker  ● online · up …` liveness line (the CLI
  `captain-memo stats` / `top` already did since 0.2.17).

## [0.2.18] — 2026-06-02

### Added
- **The summarizer backs off when the Anthropic API is overloaded or down.** Bursts
  of `HTTP 529 overloaded_error` previously made the obs-batch loop retry every 5 s,
  hammering a struggling API — and after 3 fails it would dead-letter the
  observations. Now an overloaded/unreachable failure (408 / 429 / 5xx / network /
  timeout) puts the whole obs-batch loop into an **exponential-backoff cooldown**
  (full jitter, 15 s → 10 min cap, honoring a server `Retry-After`), and the affected
  observations are **requeued without counting a retry** — so a long outage *delays*
  summarization instead of losing observations. A clean summarize clears the cooldown.
  Permanent errors (auth / bad request / missing model) still dead-letter immediately;
  genuine per-item failures (e.g. a malformed model response) still dead-letter after a
  bounded retry. New pure, unit-tested helpers (`classifySummarizeFailure`,
  `computeBackoffMs`).

## [0.2.17] — 2026-06-02

### Changed
- **Dropped the standalone `captain-memo-watchdog` Scheduled Task.** It probed the
  worker every 5 minutes, but the Task Scheduler launches `bun` with an interactive
  token, so it flashed a console window each tick — and there's no clean no-admin way
  to hide a task's window (S4U needs elevation; `conhost --headless` breaks the task
  lifecycle the reclaim relies on). Autonomous recovery of a dead/zombie worker now
  rides on the `SessionStart` / `UserPromptSubmit` self-heal (reclaim-then-start at
  session boundaries). `install` removes the task if an earlier version registered it;
  `worker-watchdog` survives as a manual command for an explicit probe + reclaim.

### Added
- **Worker liveness on the stats page.** `/stats` now reports the worker's boot epoch
  and uptime, and `captain-memo top` / `captain-memo stats` show a
  `Worker  ● online · up 2h 13m` line — so a silently-restarting worker is visible at
  a glance (offline still shows the prominent "WORKER UNREACHABLE — STALE" banner).

### Fixed
- **No console-window flash from background service-management calls.** The
  `Bun.spawn` invocations of PowerShell / `schtasks` (status / start / stop / reclaim,
  run by the worker, the hooks, and `install`) now pass `windowsHide: true`.

## [0.2.16] — 2026-06-02

### Fixed
- **The watchdog no longer kills a *busy* worker.** `captain-memo-watchdog`
  reclaimed (hard-killed + restarted) the worker on a **single** missed `/health`
  probe. A healthy-but-busy worker — e.g. while the summarizer retried an overloaded
  API (HTTP 529) — could miss one 3-second probe and get killed and re-indexed every
  ~5 minutes, dropping in-flight work (and, on Windows, popping a console window each
  time). The watchdog now **confirms a real outage with spaced retries** (probes up
  to 3× / 2 s apart) and treats the worker as healthy if *any* attempt succeeds, so
  only a *persistent* outage — a true zombie — is reclaimed. Unit-tested
  (`probeHealthyWithRetries`: first-ok / recover-midway / all-fail / recover-on-last).

## [0.2.15] — 2026-06-01

### Fixed
- **Zombie-worker recovery — a worker whose HTTP server died (but the process is still
  alive) is now recovered automatically.** A worker can become a *zombie*: the process
  is up but `Bun.serve` no longer answers `/health`. On Windows this defeated every
  recovery path — a bare `Start-ScheduledTask` is a no-op under
  `MultipleInstancesPolicy=IgnoreNew` while the zombie holds the task "Running", and the
  5-minute watchdog trigger is blocked for the same reason. In the field this left the
  worker unreachable for ~2.7 h until a manual kill. The `SessionStart`/`UserPromptSubmit`
  self-heal now *reclaims* before starting: `stop` gained a `force` option that hard-kills
  whatever `bun` process still holds the worker port (best-effort, never fatal — a reclaim
  failure can't block the restart), so the next start binds a fresh worker. systemd is
  unaffected (`systemctl stop` already kills; `force` is a documented no-op there).

### Added
- **Autonomous watchdog task (`captain-memo-watchdog`, Windows).** A *separate* per-user
  Scheduled Task runs `captain-memo worker-watchdog` every 5 minutes: it probes `/health`
  and, if the worker is unreachable, reclaims the port and restarts it — recovering a
  zombie even with no Claude session open. It must be its own task because `IgnoreNew`
  blocks the worker task's own relaunch while the zombie holds it "Running". Registered by
  `install`, removed by `uninstall`.
- **`top` / `watch` stale-data banner.** When the worker stops answering, the live
  dashboard now shows a prominent "WORKER UNREACHABLE — data is STALE" banner (with the
  last-good timestamp) instead of rendering the last snapshot behind a ticking clock as if
  it were live.

### Tests
- New unit tests: `restartWorker` (reclaim-then-start ordering; `force` always set), the
  pure `runWorkerWatchdog` policy (healthy no-op / unreachable→reclaim / lock-held→skip /
  reclaim-failure / still-down), the `buildReclaimPortCommand` PowerShell builder (exact
  `bun` guard, no `$pid` self-kill footgun, bounded loop, invalid-port rejection), and the
  `top` unreachable banner. Validated end-to-end against a live zombie on real Windows
  Task Scheduler.

## [0.2.14] — 2026-05-31

### Added
- **Worker auto-recovery — a killed worker now returns on its own.** systemd units
  use `Restart=always` (+ `StartLimitIntervalSec=0`, so a flapping worker is never
  permanently abandoned by systemd's start-rate limiter); the Windows Scheduled Task
  gains a 5-minute watchdog repetition trigger (`MultipleInstancesPolicy=IgnoreNew`
  makes it a no-op when the worker is alive). This closes the gap where a clean-signal
  kill (`SIGINT`/`SIGTERM`; Windows `STATUS_CONTROL_C_EXIT` / `0xC000013A`) was NOT
  treated as a restartable failure, leaving the worker dead until a manual restart or
  logon. Applies to both the worker and the embedder.
- **`SessionStart` self-heal.** A dead worker is started, and a *stale* one — running
  code older than the installed `VERSION` — is graceful-restarted (bounded wait), so a
  new session always opens on a healthy, current worker. `UserPromptSubmit` nudges a
  dead worker back without blocking the prompt. The heal policy lives in a pure,
  unit-tested `ensureWorkerHealthy` orchestrator and is serialized across concurrent
  sessions by an advisory lock. Opt out with `CAPTAIN_MEMO_DISABLE_SELF_HEAL=1`.

### Tests
- New unit tests: the Windows watchdog trigger XML, the always-on systemd templates,
  the advisory heal-lock (acquire / TTL-reclaim / idempotent release), and the
  `ensureWorkerHealthy` policy (healthy / unreachable→start / stale→restart /
  lock-held→skip / start-failure→report). The SessionStart and UserPromptSubmit hook
  tests were updated to exercise the self-heal gate.
- `dispatcher-e2e` and the `hook` dev script now reference `bin/captain-memo-hook.ts`
  directly (not the extensionless `bin/captain-memo-hook` symlink), so the suite is
  green on a Windows checkout where `core.symlinks=false` materializes the symlink as
  plain text.

### Notes
- **Local Dreaming** accumulates co-retrieval data only while the recall audit is on.
  It is opt-in and default-off: set `CAPTAIN_MEMO_RECALL_AUDIT=1` in `worker.env` and
  restart the worker. Privacy trade-off — audit lines contain prompt text and stay
  strictly local (`<data-dir>/recall-audit.jsonl`, never transmitted).

## [0.2.13] — 2026-05-31

### Changed
- **Hook failures are now visible instead of silently swallowed.** The v0.2.12 fix
  restored hook *dispatch*, but the handlers still discarded their `workerFetch`
  results — so a worker outage would have reproduced the same silent freeze
  (frozen stats, no banner) with an **empty `hook.log`**, undebuggable. Now every
  worker call in `PostToolUse`, `Stop`, `PreCompact`, `UserPromptSubmit`, and
  `SessionStart` logs non-OK/timeout results via a new `logWorkerFailure` helper,
  and every previously-swallowed stdin-parse error is logged too. Fail-open is
  unchanged — no hook ever throws, exits non-zero, or blocks Claude Code.
- **`SessionStart` shows a degraded banner when the worker is unreachable** —
  `⚓ Captain Memo — worker unreachable / Memory is paused this session …` — instead
  of falling silent, so a missing banner can no longer be mistaken for a broken
  hook. Memory resumes automatically once the worker answers again.

### Tests
- New pure unit tests for `workerFailureMessage` (the OK→no-log path plus the
  timeout / HTTP-error / status-fallback branches), and a behavioral test that
  spawns the committed bundle against a closed worker port and asserts the
  degraded banner is emitted (not silence).

## [0.2.12] — 2026-05-31

### Fixed
- **Every Claude Code hook was a silent no-op (regression in v0.2.3–v0.2.11).** The
  committed plugin bundle (`plugin/dist/captain-memo-hook.js`) dispatched to its
  handlers via `await import(target)` with a **variable** specifier. `bun build`
  only inlines a dynamic import whose specifier is a string **literal** — a variable
  is left as a *runtime* import, which then resolved `../hooks/*.ts` next to the
  single-file bundle (where no such files ship) and threw `Cannot find module`. The
  dispatcher's fail-open `catch → exit(0)` swallowed it, so **the SessionStart stats
  banner never appeared and PostToolUse never captured observations** — yet every
  hook reported success. Fix: `src/hooks/dispatcher.ts` now **statically imports**
  all five handlers and dispatches by function reference, so `bun build` inlines
  every handler into a genuinely self-contained bundle (89 → 359 lines).
- This restores the startup banner, prompt-time memory injection, observation
  capture, the Stop drain, and the PreCompact recap — all of which had been dormant.

### Tests
- New guards so this cannot silently recur: a **behavioral** test spawns the
  committed bundle and asserts it dispatches end-to-end (the prompt echoes back), a
  **self-contained** test asserts every handler body is inlined and no `../hooks/`
  path reference survives, and a **source-rebuild** test builds the bundle fresh
  from source and re-checks the same invariants (catching committed-vs-source drift
  on every OS, not just Linux CI).

## [0.2.11] — 2026-05-31

### Fixed
- **`install` (re-run / upgrade) no longer silently drops the user's config.** A
  re-install — notably `install --yes` — now loads the existing `worker.env` as the
  fallback (precedence: flag → env → existing → default), via a new exported
  `loadExistingConfig()` that reverse-parses `worker.env` into a `WizardConfig`.
  Previously it passed `{}`, so a headless upgrade rewrote `worker.env` from
  defaults and **silently produced a keyless, non-embedding file** (the reported
  bug). Now preserved across an upgrade:
  - the embedder **API key**, model, endpoint, and a **non-default embedding
    dimension** (was reset to 1024 → model/dimension mismatch);
  - the **summarizer provider + model** (anthropic model was reset to
    `claude-haiku-4-5`), and `summarizer=skip` (was flipped to `claude-oauth`);
  - the **watch choice** including `skip` and custom globs (was reset to
    `all-projects`), and a tuned `CAPTAIN_MEMO_HOOK_TIMEOUT_MS`.
  `skip` choices are inferred from the absence of their line (the worker treats an
  unknown provider as "fall back to default", so writing a literal `=skip` would
  wrongly re-enable it — no worker change was made).
- **Embedder-provider inference no longer misclassifies a remote `:8124` endpoint**
  as the local sidecar (which dropped its endpoint/model/dim/key); only a loopback
  `127.0.0.1`/`localhost` `:8124` is treated as the sidecar.
- **`loadExistingConfig` is best-effort** — an unreadable `worker.env` warns and
  degrades to "no preserved values" instead of aborting the upgrade with a stack
  trace.

### Added
- Guard tests for every preservation case above
  (`tests/unit/install-preserve-config.test.ts`) and for the v0.2.10 doctor
  orphan-skip (`tests/unit/doctor-cache.test.ts`; `findCachedPluginRoot` is now
  exported + parameterized by cache root for testability).

### Known limitation
- A hand-edited `CAPTAIN_MEMO_DATA_DIR` is **not** preserved across re-install (it's
  a fixed/computed location, not a wizard field) — the wizard never produces a
  non-standard one, so this only affects manual edits.

## [0.2.10] — 2026-05-31

### Fixed
- **`doctor` now respects Claude Code's plugin-cache grace period.** After an
  upgrade, Claude Code keeps the previous version's cache dir for 7 days (marked
  with `.orphaned_at`) before garbage-collecting it itself. `findCachedPluginRoot`
  now skips orphaned dirs and evaluates only the active copy, so a normal
  grace-period leftover is never mistaken for the install or reported as "stale" —
  which would have wrongly suggested a manual cache cleanup. (Researched against
  the Claude Code plugins reference: there is no sanctioned command to prune stale
  versions and reaching into the cache is unsupported, so the correct behavior is
  to leave the cache to Claude Code and just read it correctly.)

## [0.2.9] — 2026-05-31

### Changed
- **One version, everywhere.** The version is now sourced from a single global
  (`src/shared/version.ts`, re-exporting `package.json`'s version) consumed by the
  CLI banner, the worker `/stats` response, and the MCP `serverInfo`. The MCP
  server had a stray hardcoded `'0.1.0-alpha'`; the CLI and worker each imported
  `package.json` independently. Now there is exactly one place to read from — and
  exactly one place to bump.
- **`package.json`, `plugin.json`, and `marketplace.json` versions are unified**
  (all → 0.2.9) and a guard test asserts they stay identical. Because the
  plugin-cache key is the manifest version, bumping all three every release makes
  the cache key advance each time — so the frozen-cache class of bug (v0.2.8)
  cannot recur, with the `marketplace remove`→`add` refresh as belt-and-suspenders.

### Fixed (review hardening)
- **`install` no longer risks destroying a corrupt `settings.json`.** `readSettings`
  treated a present-but-unparseable file as empty and then wrote a near-empty file
  back over it — a stray trailing comma mid-edit could have wiped a user's hooks /
  model / statusLine on upgrade. It now refuses to modify a file it can't parse and
  surfaces a fix-it message.
- **The plugin-cache refresh `marketplace remove` is now `--scope user`,** so it
  can't silently migrate a deliberately project/local-scoped marketplace to user
  scope. The remove→add order is extracted into a pure, exported
  `pluginRegistrationSteps()` and unit-tested (the v0.2.8 fix was previously
  untested). Added guards for committed-bundle version freshness (catches a
  bump-without-rebuild) and `--no-grant-permissions` parsing.

### Note
- The worker reports its version as of process **start** (it reads the source once
  and Bun doesn't hot-reload), so after upgrading, restart the worker
  (`systemctl --user restart captain-memo-worker`, or `captain-memo install`) for
  `/stats` to show the new number.

## [0.2.8] — 2026-05-31

### Fixed
- **`install`/upgrade now repairs a frozen plugin cache.** A `directory`-source
  marketplace is snapshotted by Claude Code at *add* time, and a bare
  `claude plugin marketplace add` is a no-op once the entry exists — so a plugin
  file that changed after the marketplace was first added (notably `hooks.json`)
  stayed **frozen** in the cache. After the v0.2.3 `bin/`→`dist/` hook move, any
  install whose marketplace had been added at 0.1.0 kept launching the deleted
  `bin/captain-memo-hook`, producing `… /plugin/bin/captain-memo-hook: not found`
  on every hook event. `registerPlugin` now does a best-effort
  `marketplace remove` before `add`, forcing a fresh re-copy of the current plugin
  on **every** install/upgrade.

### Changed
- **`marketplace.json` plugin version synced to `plugin.json` (→ 0.2.4).** It had
  silently lagged at 0.1.0, which is what froze the directory-marketplace cache.

### Added
- **Guard tests (`tests/unit/plugin-manifest.test.ts`).** Assert `marketplace.json`
  and `plugin.json` versions stay in lockstep, and that the shipped hooks reference
  the committed `dist/` bundle (never the deleted `bin/captain-memo-hook` symlink)
  with both bundles present — turning this class of drift into a CI failure rather
  than a field break.

## [0.2.7] — 2026-05-30

### Added
- **`install` now allowlists captain-memo's own MCP tools.** A plugin can't
  self-grant permissions via `claude plugin install` (by design), so in
  restrictive modes like "don't ask" the agent's calls to the plugin's tools
  (`stats`, `search_*`, `get_full`, …) were auto-denied. `captain-memo install`
  now adds `mcp__plugin_captain-memo_captain-memo__*` to the user's
  `~/.claude/settings.json` `permissions.allow` — idempotent and non-destructive
  (existing entries and other settings are preserved) — so the plugin's tools
  work without a per-call prompt. Opt out with `--no-grant-permissions`.
  (Installer/CLI-side only — the plugin bundle is unchanged from v0.2.4.)

## [0.2.6] — 2026-05-30

### Internal / Docs
- `doctor`'s `plugin entry (cache)` check now reports the **active (highest-version)**
  cache dir instead of whichever the filesystem listed first — it could name a
  stale `0.1.0` dir while a newer version was installed. Cosmetic: the check
  already passed; it just named the wrong directory.
- README: documented updating (`claude plugin update captain-memo@captain-memo`,
  fully-qualified id) and that a **local-directory** marketplace needs a
  `marketplace remove` + `add` refresh after a version bump (a GitHub marketplace
  re-fetches automatically).

## [0.2.5] — 2026-05-30

### Fixed (Windows)
- **The no-admin worker install now actually completes.** v0.2.4 added the
  required `<UserId>` to the task XML (correct), but also flipped the XML to
  `encoding="UTF-8"` — and `schtasks /Create /XML` **requires UTF-16 LE + BOM**
  (UTF-8 is rejected: *"unable to switch the encoding"*). The task XML is again
  declared `UTF-16` and written UTF-16 LE + BOM (`toTaskXmlBuffer`), so a normal
  user's `captain-memo install` registers the worker task with no elevation.
  (The plugin bundle is unchanged from v0.2.4 — this is installer-side only.)

## [0.2.4] — 2026-05-30

### Fixed (Windows)
- **The worker Scheduled Task now installs without admin.** v0.2.3 switched to
  `schtasks /Create /XML`, but the generated task XML omitted `<UserId>`, so
  `schtasks` couldn't scope the task to the current user and demanded an elevated
  token (`Access is denied` for a normal user). The `<Principal>` **and**
  `<LogonTrigger>` now carry the current user's `<UserId>`, and the XML
  declaration is `UTF-8` to match the bytes written to disk.
- **Per-release plugin version.** `plugin/.claude-plugin/plugin.json` was pinned
  at `0.1.0`, so the plugin **cache key never changed between releases** and
  `claude plugin update` could reuse a stale (broken) cached copy. It now tracks
  the release version, so an update actually delivers the new bundle.

### Docs
- README marketplace example uses the unambiguous `owner/repo` form.

## [0.2.3] — 2026-05-30

### Fixed (Windows — from a native field-install report)
- **The plugin is now self-contained — no more git symlinks.** `plugin/src` and
  `plugin/bin` were committed as symlinks (`→ ../src`, `→ ../bin`); on a Windows
  checkout (`core.symlinks=false`) they materialized as 6-byte text files, got
  copied into the plugin cache, and the configured entry paths didn't resolve —
  so the **MCP server never started and all 5 hooks were silent no-ops** (and
  `doctor` stayed green). The HTTP-only entrypoints are now bundled into
  `plugin/dist/{mcp-server,captain-memo-hook}.js` (via `bun run build:plugin`),
  the manifests point there, and the symlinks are gone. Works on a fresh Windows
  install with no junction workarounds.
- **Worker Scheduled Task installs without admin.** Replaced the
  `Register-ScheduledTask` call (which needs elevation on Windows 11) with
  `schtasks /Create /XML` (per-user, `InteractiveToken` / `LeastPrivilege`,
  logon trigger, restart-on-failure) — no UAC, matching the installer's promise.

### Added
- **Non-interactive install.** `captain-memo install` accepts flags (`--embedder`,
  `--voyage-key`, `--summarizer`, `--watch`, `-y/--yes`, …) and `CAPTAIN_MEMO_*`
  env fallbacks, so it works over a non-TTY stdin (headless / remote / Windows).

### Internal
- `doctor` now validates the plugin **entry bundles** resolve (FAIL if the
  manifests point at missing/placeholder files) and WARNs on a stale cache copy.
- CI rebuilds `plugin/dist` and fails on drift, so the committed bundles can't
  go stale vs. their source.

## [0.2.2] — 2026-05-30

### Internal
- **Deterministic CI on ubuntu + windows.** No runtime change from v0.2.1 — this
  is test-infrastructure hardening so the green check is trustworthy:
  - All worker-starting tests now bind **OS-assigned ephemeral ports** (`port: 0`,
    reading the actual port back from the handle) instead of hardcoded ports,
    eliminating intermittent `EADDRINUSE` collisions under CI timing / TIME_WAIT.
  - The I/O-bound `VACUUM` tests get a Windows-safe 30 s timeout (SQLite `VACUUM`
    rewrites the whole file and the windows-latest disk is slow).
  - Hermetic git identity in the branch tests; `os.tmpdir()` instead of a
    hardcoded `/tmp` SQLite path; resolved a pre-existing `Observation`-type
    `tsc` error.

## [0.2.1] — 2026-05-30

### Fixed
- **Windows: memory/skill frontmatter is now parsed regardless of line endings.**
  The memory-file and skill chunkers used an LF-only frontmatter parser, so `.md`
  files with CRLF line endings (common on Windows, or an autocrlf git checkout)
  silently lost their frontmatter — its fields (`type`/`name`/`description`) were
  dropped from the index and the `---` delimiters leaked into chunk text. Content
  is now normalized CRLF→LF before parsing.

### Internal
- CI now runs the full suite on both `ubuntu-latest` and `windows-latest` (green
  on both). Fixed test portability the first real Windows run exposed: hermetic
  git identity in the branch tests, `os.tmpdir()` instead of a hardcoded `/tmp`
  SQLite path, deduplicated worker ports, and a pre-existing `Observation`-type
  typecheck error.

## [0.2.0] — 2026-05-30

### Added
- **Native Windows support (x64).** Captain Memo now installs and runs on
  Windows without WSL. The runtime was already portable (Bun, `bun:sqlite` +
  `sqlite-vec`, all CLI↔worker↔embedder IPC over localhost HTTP); this release
  ports the operational layer — install / supervise / uninstall / upgrade /
  doctor — off its systemd + POSIX-shell assumptions.
- **Per-user Scheduled Task supervision.** A new OS-agnostic `ServiceManager`
  interface backs daemon supervision: `systemd` (`systemctl --user`) on Linux,
  a per-user **Scheduled Task** (PowerShell `Register-ScheduledTask`, registered
  at logon with restart-on-failure, no admin/UAC) on Windows. The five lifecycle
  commands call only this interface, never the OS directly.
- **In-process `worker.env` loader (`loadWorkerEnv`).** Replaces the systemd
  `EnvironmentFile=` mechanism that has no Windows equivalent. Runs at the top of
  the worker / MCP / CLI bootstrap on every platform, parsing `KEY=VALUE` lines
  from `CONFIG_DIR/worker.env` (plus `/etc/captain-memo/worker.env` on Linux) and
  seeding `process.env` **without overwriting** vars already set — so a shell
  `export` or systemd `EnvironmentFile` still wins.
- **Optional local Python embedder on Windows.** The `local-sidecar` backend is
  now installable on Windows via a PowerShell port (`install-embedder.ps1`),
  behind a new `EmbedderInstaller` interface (bash on Linux, PowerShell on
  Windows). Hosted Voyage remains the default and needs no installer at all.
- **`CLAUDE_CODE_OAUTH_TOKEN` override** for the `claude-oauth` summarizer — a
  guaranteed escape hatch when the token lives in the OS keychain / Credential
  Manager rather than `~/.claude/.credentials.json`.
- **CI** (`.github/workflows/ci.yml`) on `ubuntu-latest` + `windows-latest`:
  `bun install`, `bun run typecheck`, `bun test`, plus a Windows-only smoke test
  that loads the native `sqlite-vec` `vec0.dll` (`Database` + `sqliteVec.load`).

### Changed
- **Hosted Voyage is the default embedder** on Windows — no Python to
  misconfigure for the recommended path.
- Hook commands in `plugin/hooks/hooks.json` are now interpreter-explicit
  (`bun "${CLAUDE_PLUGIN_ROOT}/bin/captain-memo-hook.ts" <Event>`), dropping the
  `"shell": "bash"` pin and the shebang/extension dependence — identical on
  Linux and Windows. `bin/captain-memo-hook` is renamed to
  `bin/captain-memo-hook.ts` (content unchanged).
- `project_id` resolution now splits the cwd on `[\\/]`, so a Windows
  `C:\Users\…` path keys to the folder name rather than the whole path.

### Fixed
- **Linux behavior is unchanged.** The `systemd` `ServiceManager` reproduces the
  prior `systemctl --user` behavior; `bun test` + `bun run typecheck` stay green
  and `install` / `doctor` / `uninstall` behave exactly as before.

### Notes
- `win32-arm64` is **unsupported**; run x64 Bun (under emulation on arm64).
  `bun install` must run on the Windows x64 target so `sqlite-vec`'s `vec0.dll`
  is present (a Linux-built `node_modules` lacks it).
- **WSL2 remains a fully supported fallback** — run the unchanged Linux installer
  inside the distro and run Claude Code inside WSL too.

## [0.1.16] — 2026-05-29

### Added
- **`captain-memo top`** — an interactive, htop-style live stats TUI. Four modes
  (dashboard ⇄ table ⇄ detail ⇄ help) with sort, type-filter, free-text find,
  near-duplicate collapse, and drill-in. Opening an observation counts as a
  drill, so the tool is self-measuring. Press `?` in-app for the full key map
  and a glossary. A live date/time clock sits top-right and ticks each refresh.
- **`captain-memo dedup`** — fold near-duplicate observations together. Dry-run
  by default; `--apply` archives members into the survivor (counts summed,
  `observations.db` backed up first); `--undo` reverses it; `--threshold N`
  tunes aggressiveness. Fully reversible (archival, not deletion).
- **"Last surfaced" pulse + "Recently surfaced" list** in `stats`, with per-source
  provenance (auto/search/drill).
- **Near-duplicate collapse** in the Top lists (`(+N similar)`), summing counts —
  one token-set-Jaccard similarity primitive shared by `stats`, `top`, and `dedup`.
- HTTP endpoints `/recall/list` (server-side sort/filter/page/collapse) and
  `/observation/full` (drill-in that bumps `from_drill`).

### Changed
- **`captain-memo watch` is deprecated** — it now forwards to `top` (and the
  external `procps`/`watch` dependency is gone).
- Schema **migration v7** adds `last_surfaced_source`, recording which path drove
  each observation's most recent surfacing.
- Archived observations are now excluded from `stats` **and** the live search
  path (reversible post-filter — no vector mutation).

### Fixed
- Hardened via a multi-agent review pass: collapse `total` reports the
  pre-collapse match count (not the group count); deterministic id tie-break in
  collapse ordering; `mergeDuplicateGroup` preserves a NULL `last_surfaced_at`
  instead of coercing it to epoch 0; `dedup --undo` tolerates corrupted
  `theme_member_ids`; `top` sanitizes worker error text against ANSI injection
  and discards stale concurrent fetches via a state-snapshot guard.

## [0.1.15] — 2026-05-28
- Stats panel redesign — locked color discipline, dropped the box header.

## [0.1.14] — 2026-05-28
- Wide responsive stats, DREAM diagnostics panel, and the (now-deprecated)
  `watch` wrapper.

## [0.1.13] — 2026-05-28
- Local Dreaming foundation — `dream --dry-run` cluster preview (read-only).

## [0.1.12] — 2026-05-28
- Retrieval tracking with provenance — split the single counter into
  `from_auto` / `from_search` / `from_drill`.

## [0.1.11] — 2026-05-27
- Retrieval tracking + the RECALL stats section.

## [0.1.10] — 2026-05-16
- Efficiency-ratio fix + Captain's Log.

## [0.1.9] — 2026-05-16
- Snapshot efficiency stats.

[0.2.0]: https://github.com/kalinbogatzevski/captain-memo/releases/tag/v0.2.0
[0.1.16]: https://github.com/kalinbogatzevski/captain-memo/releases/tag/v0.1.16
[0.1.15]: https://github.com/kalinbogatzevski/captain-memo/releases/tag/v0.1.15
[0.1.14]: https://github.com/kalinbogatzevski/captain-memo/releases/tag/v0.1.14
[0.1.13]: https://github.com/kalinbogatzevski/captain-memo/releases/tag/v0.1.13
[0.1.12]: https://github.com/kalinbogatzevski/captain-memo/releases/tag/v0.1.12
[0.1.11]: https://github.com/kalinbogatzevski/captain-memo/releases/tag/v0.1.11
[0.1.10]: https://github.com/kalinbogatzevski/captain-memo/releases/tag/v0.1.10
[0.1.9]: https://github.com/kalinbogatzevski/captain-memo/releases/tag/v0.1.9
