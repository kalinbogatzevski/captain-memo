# Configuration reference

Every setting Captain Memo reads from the environment, what it defaults to, and when you would
change it.

## Read this first: you need none of these

Captain Memo ships with a working default for every setting. A fresh install indexes, recalls,
summarises, dedupes and decays without a single line in `worker.env`.

This document exists for the operator who wants to *change* something, not for the operator who
has to configure something before the product works. If you find yourself needing an env var to
get normal behaviour, that is a bug in our defaults, not a gap in your reading. Report it.

The corollary: **do not copy settings out of this file into `worker.env` "to be explicit."** A
pinned value is a value that stops tracking our defaults when we improve them. Several settings
below were opt-in for months and reached almost nobody; the fix was to change the default, and
installs that had pinned the old value did not benefit. Set only what you are deliberately
overriding.

## Where configuration lives

| Location | Purpose |
|---|---|
| `~/.config/captain-memo/worker.env` | The operator file. `KEY=value` per line, `#` comments. Read at startup by the worker, its engine threads, the MCP server and `captain-memo config show`. Hooks read `CAPTAIN_MEMO_PROJECT_KEY` on demand. |
| Process environment | Anything set in the environment of the process wins over `worker.env`. |
| `~/.config/captain-memo/worker.token` | The secret the worker's local HTTP API asks for. Created by the worker on first start, readable by you only. Not a setting: never edit or share it. Delete it and restart the worker to change it. |
| `~/.captain-memo/` | Data, not config: the SQLite databases, vectors, and audit log. Move it with `CAPTAIN_MEMO_DATA_DIR`. |

Changes to worker settings take effect on worker restart:

```bash
captain-memo restart && captain-memo status
```

**Settings read by the hooks.** Hooks are short-lived processes started by the AI tool. Set hook settings in that tool's environment, such as Claude Code's `settings.json` `env` block, or export them before it starts. Those changes take effect in the next session. Hooks also look up `CAPTAIN_MEMO_PROJECT_KEY` in `worker.env` when their environment omits it. See the Hooks table for settings supplied by the worker. The MCP server reads `worker.env` at startup and gives its own environment precedence.

Booleans are strings. To switch an OFF-by-default setting on, write exactly `1`: `true` and `yes` are
not recognised, and the setting stays off. An ON-by-default setting stays on for any value except `0`, so
`true` leaves it on. `CAPTAIN_MEMO_PROMOTE_ENABLE` also takes `on` and `shadow`. Read the polarity
carefully: some settings are ON unless you write `0`, others are OFF unless you write `1`. Numeric values
that fail to parse fall back to the default rather than becoming `NaN`.

## The kill switches

Everything that can be turned off, in one place. This is the table to reach for when something
misbehaves and you want it to stop.

| Setting | Turns off | Default |
|---|---|---|
| `CAPTAIN_MEMO_QM_ENABLED=0` | All Quartermaster housekeeping: dedup, supersede, semantic fold and theme building (each also has its own switch below) | ON |
| `CAPTAIN_MEMO_QM_DEDUP=0` | Near-duplicate folding only | ON |
| `CAPTAIN_MEMO_QM_SUPERSEDE=0` | Stale-version demotion only | ON |
| `CAPTAIN_MEMO_QM_SEMANTIC=0` | Idle-time semantic consolidation only | ON |
| `CAPTAIN_MEMO_QM_THEME=0` | Idle-time theme building only | ON |
| `CAPTAIN_MEMO_TIDE_ENABLED=0` | Decay re-ranking; back to flat recency | ON |
| `CAPTAIN_MEMO_TIDE_TIERING=0` | Lifecycle transitions (active → dormant → archived) | ON |
| `CAPTAIN_MEMO_RECALL_AUDIT=0` | The recall audit log that feeds dream stats | ON |
| `CAPTAIN_MEMO_PLUGIN_HEAL=0` | The worker installing the plugin into Claude Code again when it is missing (checked at start and every 30 min, on a real git clone only). A removal through `captain-memo uninstall` is respected until `captain-memo install` runs again; removing the plugin by hand with `claude plugin …` while the worker runs is undone, so set this to `0` to keep it removed | ON |
| `CAPTAIN_MEMO_CODEX_APPROVALS=0` | The worker appending the approval for each Captain Memo tool a release adds to Codex's `~/.codex/config.toml` (`%USERPROFILE%\.codex` on Windows; `$CODEX_HOME/config.toml` when `CODEX_HOME` is set in the worker's environment, so put it in `worker.env` too). Runs once per worker start, only where `[mcp_servers.captain-memo]` is already in that file, and only adds blocks that are missing; set it in `worker.env`. `captain-memo doctor` still reports the gap | ON |
| `CAPTAIN_MEMO_BRANCH_BOOST=0` | Ranking preference for the current git branch | ON |
| `CAPTAIN_MEMO_IDENTIFIER_BOOST=0` | Ranking boost for code identifiers in the query | ON |
| `CAPTAIN_MEMO_RARE_TOKEN_BOOST=0` | Ranking boost for rare tokens | ON |
| `CAPTAIN_MEMO_WORKNOTE_SEMANTIC=0` | Semantic matching for work-note collision detection | ON |
| `CAPTAIN_MEMO_CAPTURE_CODEX=0` | Capturing Codex sessions (same for `_AGY`, `_GEMINI`, `_KIMI`, `_OPENCODE`) | ON |
| `CAPTAIN_MEMO_SKIP_EMBED=1` | Embedding entirely (keyword search only) | OFF |
| `CAPTAIN_MEMO_DISABLE_SELF_HEAL=1` | The session-start hook's self-repair | OFF (hook) |
| `CAPTAIN_MEMO_WORKBOARD_ENFORCE=0` | Blocking of an edit or upload over another session's live claim, and of an upload over a server copy that is not yours: both go back to warnings | ON (hook and MCP server) |

Note the asymmetry in the `SKIP_EMBED` and `DISABLE_SELF_HEAL` rows: most switches are *off-by-writing-zero*, but
these two are named negatively, so they are *on-by-writing-one*.

## Common tasks

### Move the data directory

```bash
CAPTAIN_MEMO_DATA_DIR=/mnt/big/captain-memo
```

Everything lives under it: `observations.db`, `queue.db`, `pending_embed.db`, vectors, and
`recall-audit.jsonl`. Stop the worker, move the directory, set the var, start the worker.

### Run two independent corpora on one machine

Give each worker its own port, data directory and project id:

```bash
CAPTAIN_MEMO_WORKER_PORT=39890
CAPTAIN_MEMO_DATA_DIR=/home/me/.captain-memo-experiment
CAPTAIN_MEMO_PROJECT_ID=experiment
```

They will not contend: each worker owns its own SQLite files. Use 39890 rather than 39889: once a device is paired, a worker's gateway listens on its worker port + 1, which is 39889 for the first worker. The hooks and the MCP server find a worker by `CAPTAIN_MEMO_WORKER_PORT` in the environment of the AI tool, so start the AI sessions that should use this corpus with the same value.

### Use a different embedding provider

```bash
CAPTAIN_MEMO_EMBEDDER_ENDPOINT=https://api.voyageai.com/v1/embeddings
CAPTAIN_MEMO_EMBEDDER_MODEL=voyage-4-lite
CAPTAIN_MEMO_EMBEDDER_API_KEY=...
CAPTAIN_MEMO_EMBEDDING_DIM=1024
```

`CAPTAIN_MEMO_EMBEDDING_DIM` **must** match what the model returns. Changing it on a populated
corpus requires a reindex (`captain-memo reindex --redim <n>`); the vectors already stored are
the old width.

### Make the memory envelope quieter or louder

```bash
CAPTAIN_MEMO_SHOW_SAVINGS_PERCENT=0   # hide the "saved N%" line
CAPTAIN_MEMO_SHOW_WORK_TOKENS=1       # show raw work tokens
CAPTAIN_MEMO_SHOW_READ_TOKENS=1       # show raw read tokens
CAPTAIN_MEMO_SHOW_SAVINGS_AMOUNT=1    # show an absolute figure
```

### Give hooks more time on a slow machine

```bash
CAPTAIN_MEMO_HOOK_TIMEOUT_MS=4000
CAPTAIN_MEMO_SESSION_START_TIMEOUT_MS=8000
```

These are read by the hooks, so set them in the environment of the AI tool (for Claude Code, the `env` block of its `settings.json`), not in `worker.env`. They apply from the next session.

Hooks fail open: a timeout costs you the injection for that turn, never the turn itself.

### Make housekeeping more or less aggressive

```bash
CAPTAIN_MEMO_QM_DEDUP_COSINE=0.97          # fold only closer matches
CAPTAIN_MEMO_QM_DEDUP_INTERVAL_MS=1800000  # sweep every 30 minutes instead of hourly
CAPTAIN_MEMO_QM_SUPERSEDE_WINDOW=10000     # cap on version pairs SUPERSEDE emits per run
```

Dedup itself has no window knob: it walks the clusters the vector index already assigned when each
observation was embedded, so its cost tracks the corpus rather than a number you have to tune.
Measured on a 135k-observation corpus, whole population:

```
(project, branch) cross-product   1,456,906,881 pairs   452 s   553 groups
within IVF cluster                   83,980,390 pairs    28 s   882 groups
```

The window is quadratic per project/branch partition. Measured on a 14,409-row surfaced set:
500 rows cost 37 ms, 5,000 cost 401 ms, and the whole set cost 3,076 ms. Raising it past ~10,000
starts to stall the worker's heartbeat, because candidate grouping runs synchronously before the
sweep's first yield.

### Slow down or speed up forgetting

```bash
CAPTAIN_MEMO_TIDE_AGE_FLOOR_DAYS=180   # nothing goes dormant before six months
CAPTAIN_MEMO_TIDE_EBB_THRESHOLD=0.2    # sink only the very cold
```

Nothing is deleted. A dormant row leaves the auto-injection envelope, stays fully searchable, and
one recall re-floats it. Rows that were ever drilled into, or explicitly anchored, never sink.

---

## Full reference

### Core paths and identity

| Setting | Default | Notes |
|---|---|---|
| `CAPTAIN_MEMO_DATA_DIR` | `~/.captain-memo` | Databases, vectors, audit log. |
| `CAPTAIN_MEMO_CONFIG_DIR` | `~/.config/captain-memo` | Where `worker.env` is read from. |
| `CAPTAIN_MEMO_PROJECT_ID` | `default` | Namespaces the corpus. |
| `CAPTAIN_MEMO_REMEMBER_DIR` | `~/.claude/memory` | Where curated memories are written. |
| `CAPTAIN_MEMO_TRANSCRIPTS_DIR` | every account's `projects/` | Where native session transcripts are read. Unset, the worker reads `projects/` of `~/.claude` and of each `~/.claude-<name>` holding `.credentials.json` or `.claude.json` (a second login run as `CLAUDE_CONFIG_DIR=~/.claude-b claude`). Set, that one folder alone. |
| `CAPTAIN_MEMO_CLAUDE_PROJECTS_DIR` | `~/.claude/projects` | Where a cwd-bearing `remember` writes per-project memory files. Same shape as `CAPTAIN_MEMO_CONFIG_DIR`: the test suite sets it to stay out of the real corpus; production never needs it. |
| `CAPTAIN_MEMO_WATCH_MEMORY` | unset | Glob of markdown files to index as the memory channel. |
| `CAPTAIN_MEMO_WATCH_SKILLS` | `auto` | Skill globs to index. Missing auto-discovers installed AI skills; explicitly empty opts out. |

### Worker runtime

| Setting | Default | Notes |
|---|---|---|
| `CAPTAIN_MEMO_WORKER_PORT` | `39888` | HTTP API port. |
| `CAPTAIN_MEMO_GATEWAY_PORT` | worker port + 1 | Port for the remote-access gateway, which only listens once a device is paired. |
| `CAPTAIN_MEMO_WORKER_THREADED` | OFF | `1` runs the engine on a worker thread. |
| `CAPTAIN_MEMO_READER_POOL_SIZE` | `2` | Read replicas, clamped to 0-8. |
| `CAPTAIN_MEMO_READER_ACQUIRE_MS` | `REQUEST_DEADLINE_MS - 500` | Wait for a free reader. |
| `CAPTAIN_MEMO_ENGINE_REQUEST_MS` | `10000` | Per-request deadline. |
| `CAPTAIN_MEMO_ENGINE_STARTUP_MS` | `15000` | Grace period before the engine is called unhealthy. |
| `CAPTAIN_MEMO_REINDEX_MS` | `1800000` | Deadline for long write operations. |
| `CAPTAIN_MEMO_STATS_CACHE_MS` | `5000` | How long `/stats` is cached. |
| `CAPTAIN_MEMO_QUEUE_RETENTION_DAYS` | `30` | Age at which processed queue rows are swept. `0` turns the sweep off. |
| `CAPTAIN_MEMO_AUTO_UPDATE` | OFF | `1` lets the session-start hook, and in Claude Code the prompt hook once a check is due, self-update. Read by the hooks (hook). |
| `CAPTAIN_MEMO_AUTO_UPDATE_INTERVAL_MS` | `3600000` (1h) | Minimum gap between update checks. Each check adds a random wait of up to 10 minutes, and each failed check in a row doubles the gap, up to 6 hours. Read by the hooks (hook). |
| `CAPTAIN_MEMO_DISABLE_SELF_HEAL` | OFF | `1` stops the hook repairing a broken install. Read by the hooks (hook). |
| `CAPTAIN_MEMO_ENABLE_TEST_ENDPOINTS` | OFF | `1` exposes `/test/*`. Never set in production. |
| `CAPTAIN_MEMO_WORKER_AUTH` | `enforce` | Every call without the worker token is refused. `warn` (escape hatch) still answers it. See below. |
| `CAPTAIN_MEMO_REMEMBER_MS` | `60000` | Threaded worker only (`CAPTAIN_MEMO_WORKER_THREADED=1`): how long a `remember` write may take before the answer is "unconfirmed". |

**Worker API authentication.** The worker listens on 127.0.0.1 only, but any program on the machine can
reach that address. So every call except `GET /health` must carry the secret from
`~/.config/captain-memo/worker.token` in the `x-captain-memo-worker-token` header. The hooks, the MCP
server, the CLI and `captain-memo doctor` send it for you. A wrong token is always refused (401).

By default (`enforce`) a call with no token is refused (401 `worker_auth_required`); the worker logs it once an
hour per route, and `captain-memo doctor` lists the routes refused in the last 24 hours. A caller without the
token is a session or tool started before 0.52.0 (restart it), or a machine that reaches this worker through a
tunnel (a plugin-only install: copy this worker's `worker.token` to the same path there). To answer such calls
meanwhile, set `CAPTAIN_MEMO_WORKER_AUTH=warn` in worker.env and restart the worker: a call with no token is then
served and logged the same way (only when it names `localhost` or `127.0.0.1` as its Host: a web page on a
DNS-rebound name gets 403), and doctor lists those routes until none is left.

Whatever the mode, the worker refuses any request that carries an `Origin` header (403 `worker_origin_refused`:
browsers send one, so a web page cannot call it) and any POST whose `Content-Type` is not `application/json` (415
`worker_json_required`).

Prefer `captain-memo stats --json` and the MCP tools: they send the token for you. Only where no such
equivalent exists do you need to call the API yourself, and then the header is needed unless
`CAPTAIN_MEMO_WORKER_AUTH=warn` (there a call without it is still answered, and counted); a POST also needs
`Content-Type: application/json`. Send the header without putting the token on the command line, where other
users can see it:

```bash
{ printf 'x-captain-memo-worker-token: '; cat ~/.config/captain-memo/worker.token; } \
  | curl -s -H @- http://127.0.0.1:39888/stats
```

What the token does not stop: any program running as you can read the file.

### Embedder (client side)

| Setting | Default | Notes |
|---|---|---|
| `CAPTAIN_MEMO_EMBEDDER` | unset | Provider name used by `captain-memo install`. |
| `CAPTAIN_MEMO_EMBEDDER_ENDPOINT` | `http://localhost:8124/v1/embeddings` | The local Python service by default. |
| `CAPTAIN_MEMO_EMBEDDER_MODEL` | `voyageai/voyage-4-nano` | |
| `CAPTAIN_MEMO_EMBEDDER_API_KEY` | unset | Required by hosted providers. |
| `CAPTAIN_MEMO_EMBEDDER_API_FORMAT` | `openai` | Request shape. |
| `CAPTAIN_MEMO_EMBEDDER_PROVIDER` | unset | Recorded in backups so a restore knows the source. |
| `CAPTAIN_MEMO_EMBEDDER_MAX_TOKENS` | provider-dependent | Truncation ceiling per input. |
| `CAPTAIN_MEMO_EMBEDDER_TIMEOUT_MS` | `15000` | Timeout for background indexing batches (ingest and the retry queue). A search query always keeps 1500 ms. Raise it on a slow link. |
| `CAPTAIN_MEMO_EMBEDDER_WASTE_LIMIT_TOKENS` | `500000` | Tokens sent in requests that never got an answer, per hour, before embedding pauses for 30 minutes. `0` turns the pause off. The count and the pause belong to one engine: the indexer and each search reader keep their own, and `stats` adds their figures up. |
| `CAPTAIN_MEMO_EMBEDDER_INTERACTIVE_BUDGET_TOKENS` | `500000` (off for a local endpoint) | Tokens one engine may send per hour for searches, recalls and `remember` duplicate checks (answered or not) before it stops embedding them: for at least 30 minutes, and until the hour's spend is back under the limit (one burst can keep it off for up to an hour). A search then answers from keywords alone and says so in its `degradation_flags`; indexing and the retry queue are not affected. `0` turns the budget off. Unset, it is on for a hosted endpoint and off for a loopback one (`localhost`, `127.x`, `[::1]`: the sidecar, a local Ollama), which bills nothing; a number above 0 applies to any endpoint, and the metering and the `stats` figure stay on either way. Per engine like the waste limit, so the worker as a whole can send up to (1 + reader pool size) times this. `stats` and `doctor` show the hour's figure, whether a budget has tripped, or has not tripped but is over its limit (the pause ended while the hour still holds the spend: the next search is refused), or is off because the endpoint is local. |
| `CAPTAIN_MEMO_EMBED_REDACT` | OFF | `1` replaces credential-shaped values (vendor tokens, `password=…`, a URL password, a bearer or JWT, a PEM key) in the text sent to the embedder, when the endpoint is not on this machine. Only the copy that is sent changes: the stored chunk, the keyword index and local search keep the original, so a secret stays findable locally. Chunks that differ only inside a replaced value are sent as the same text and get the same vector. A loopback endpoint (the local sidecar, a local Ollama) sends nothing out and is left alone; the worker log says which at start. Costs about 80 µs a chunk. Read by the worker: `worker.env` and a restart. |
| `CAPTAIN_MEMO_EMBEDDING_DIM` | `2048` | Must match the model. Changing it needs a reindex. |
| `CAPTAIN_MEMO_SKIP_EMBED` | OFF | `1` disables embedding; search degrades to keyword only. |
| `CAPTAIN_MEMO_OPENAI_ENDPOINT` | `http://127.0.0.1:11434/v1` | Used for local model discovery. |
| `CAPTAIN_MEMO_OPENAI_API_KEY` | unset | |
| `CAPTAIN_MEMO_VOYAGE_ENDPOINT` | falls back to `EMBEDDER_ENDPOINT` | Legacy name, honoured by the claude-mem migrator. |
| `CAPTAIN_MEMO_VOYAGE_MODEL` | falls back to `EMBEDDER_MODEL` | Legacy. |
| `CAPTAIN_MEMO_VOYAGE_API_KEY` | falls back to `EMBEDDER_API_KEY` | Legacy. |
| `CAPTAIN_MEMO_VOYAGE_API_FORMAT` | falls back to `EMBEDDER_API_FORMAT` | Legacy. |
| `CAPTAIN_MEMO_VOYAGE_TIMEOUT_MS` | falls back to `EMBEDDER_TIMEOUT_MS` | Legacy. |

### Embedder (local Python service)

Read by `services/embed/`, not by the worker. Set these where the service starts.

| Setting | Default | Notes |
|---|---|---|
| `CAPTAIN_MEMO_EMBED_MODEL` | `voyageai/voyage-4-nano` | |
| `CAPTAIN_MEMO_EMBED_DIM` | `2048` | Must agree with `CAPTAIN_MEMO_EMBEDDING_DIM`. |
| `CAPTAIN_MEMO_EMBED_DEVICE` | `cpu` | `cuda` / `mps` where available. |
| `CAPTAIN_MEMO_EMBED_MAX_SEQ_LEN` | `512` | Tokens per input. |
| `CAPTAIN_MEMO_EMBED_INFERENCE_BATCH_SIZE` | `8` | |
| `CAPTAIN_MEMO_EMBED_TORCH_THREADS` | `4` | |

A service that cannot load its model stays up instead of crash-looping: `/health` reports why, embedding requests get a 503 that carries the reason, and the load is retried in the background. `captain-memo doctor` then shows `embedder model: local sidecar is running but could not load …`. The worker, not the service, retries its embedder dimension check in the background when it starts first (after 5 s, 15 s, 45 s, 2 min, then every 5 min: 12 retries, under an hour in all) instead of leaving the embedder unchecked.

### Summarizer

| Setting | Default | Notes |
|---|---|---|
| `CAPTAIN_MEMO_SUMMARIZER_PROVIDER` | `claude-oauth` | Uses your existing Claude login, no API key. `none` turns the summarizer off (the installer's `skip`): nothing is sent to a summarizer provider and session events are not kept. A `worker.env` written by an installer older than 0.65.0 with "skip" has no summarizer line, which the worker reads as `claude-oauth` whenever a Claude login is present; the next `captain-memo install` writes `none` there. To keep summarizing with your Claude login, set `claude-oauth` and run `captain-memo restart`. |
| `CAPTAIN_MEMO_SUMMARIZER_MODEL` | provider-dependent | `claude-haiku-4-5` for `claude-oauth` / `anthropic` / `openai-compatible`; the alias `haiku` for `claude-code` (the CLI resolves it to the current release); the `default` sentinel — send no model, let the account choose — for `codex` and `agy`. |
| `CAPTAIN_MEMO_SUMMARIZER_FALLBACKS` | provider-dependent | Tried in order on `model_not_found`. `claude-haiku-4-5-20251001,claude-sonnet-5` for the API providers; `default` for the three agent CLIs — the floor under any model you pin, so a retired name never leaves the summarizer with nothing to call. |
| `CAPTAIN_MEMO_SUMMARIZER_TIMEOUT_MS` | `60000` (`120000` for `codex` and `agy`) | Per-call limit for `claude-oauth`, `claude-code`, `codex` and `agy`. The `anthropic` and `openai-compatible` providers do not read it. |
| `CAPTAIN_MEMO_CLAUDE_CODE_FULL_SESSION` | unset | `claude-code` only. By default each `claude -p` call runs lean: no settings files, hooks, plugins, MCP servers, skills or tools, which is about a tenth of the input tokens. Set to `1` if your `claude` only works through its settings file (an `apiKeyHelper`, a proxy or a gateway under `env`). |

### Hooks

| Setting | Default | Notes |
|---|---|---|
| `CAPTAIN_MEMO_HOOK_TIMEOUT_MS` | `1500` | Budget for the memory envelope on each prompt (`UserPromptSubmit`), and the `SessionStart` stats timeout when `CAPTAIN_MEMO_SESSION_START_TIMEOUT_MS` is unset. It does not govern homework capture: an `idea:` / `todo:` prompt waits up to 6 s for the worker to confirm the write (less under Codex, Gemini and Kimi, whose hosts kill the hook at 5 s). `PreToolUse`, `PostToolUse` and `PreCompact` have their own settings below. |
| `CAPTAIN_MEMO_HOOK_BUDGET_TOKENS` | `4000` | Ceiling on injected context per turn. Read by the worker, so `worker.env` works for this one. |
| `CAPTAIN_MEMO_PROJECT_KEY` | unset (folder name) | Set exactly `repo` to label new session records with the git repository's name. Linked worktrees share the repository's name. Outside a repository, or in a repository at the home folder, the cwd's folder name is used. Unset or any other value uses the cwd's folder name everywhere. A session-set `CAPTAIN_MEMO_PROJECT_ID` overrides either mode. Set the key in the AI tool's environment or in `worker.env`. The process environment wins, including an empty value. A file change applies on the next hook invocation and the next MCP server start. |
| `CAPTAIN_MEMO_RECALL_SCOPE` | unset (`all`) | `project` scopes automatic per-prompt recall to the session's repository and worktrees. It works with either project key and matches observation tags from the repository, the current folder and linked worktrees, as well as observations that touched files in those roots. It omits other projects' Claude memory (`~/.claude/projects/<slug>/memory`) and repo instruction files (`AGENTS.md`, `CLAUDE.md`, …) under the roots auto-discovery checks (`~/projects`, `~/code`, `~/src`, `~/dev`, `~/repos`, `~/work`, `~/git`). Skills, capabilities, user-global memory, custom-glob files and untagged observations still come through. Explicit search (`search_all`, `/captain-memo:search`) is corpus-wide. Set this in `worker.env` and restart the worker. The envelope reports `scope=project:dropped=N`. Filtering the search's top candidates may leave few hits when most close matches belong to other projects. |
| `CAPTAIN_MEMO_GREETING` | unset | A line printed first in the Claude Code session-start banner, e.g. `Fair winds, captain.`. Unset, nothing extra is printed. One line, control characters replaced by a space, at most 80 characters. In `worker.env` it needs a worker restart. The worker hands the greeting to the hook. In the environment of the AI tool it applies from the next session and wins over the worker's. An empty value there hides the worker's greeting. The banner already shows the version on its next line. |
| `CAPTAIN_MEMO_HOOK_DEBUG` | OFF | `1` logs hook decisions to stderr. |
| `CAPTAIN_MEMO_HOOK_EVENT` | unset | Set by the dispatcher; not an operator setting. |
| `CAPTAIN_MEMO_SESSION_START_TIMEOUT_MS` | `10000` | How long session-start waits for `/stats`. Unset, it falls back to `CAPTAIN_MEMO_HOOK_TIMEOUT_MS` when that is set, else 10 s. |
| `CAPTAIN_MEMO_SESSION_START_WAIT_HEALTHY_MS` | `15000` | How long session-start waits for a starting worker. |
| `CAPTAIN_MEMO_SESSION_START_TRANSITION_WAIT_MS` | `20000` | How long session-start waits for a worker that left a transition breadcrumb (`~/.captain-memo/.worker-transition`: updating or booting) before it reports the worker as still in transition and skips self-heal. |
| `CAPTAIN_MEMO_PRE_TOOL_USE_TIMEOUT_MS` | `1500` | |
| `CAPTAIN_MEMO_POST_TOOL_USE_TIMEOUT_MS` | `1000` | |
| `CAPTAIN_MEMO_PRE_COMPACT_TIMEOUT_MS` | `5000` | Larger: compaction is the one hook worth waiting for. |

### Cross-AI capture

Each source is ON by default and auto-detects its directory. Set `_DIR` only for a non-standard
install path. These switches control the transcript/rollout compatibility readers. `captain-memo
connect` separately installs native observation hooks for supported Codex, Gemini, and Kimi releases;
the reader stays armed until each exact session proves native delivery, then skips that session to
avoid duplicate observations. No extra environment setting is required.

Captured text is redacted for credential-shaped values before it is queued, so it reaches neither the summarizer provider nor
the stored observation: a token a vendor issues (GitLab, GitHub, OpenAI, Anthropic, Slack, AWS), a bearer token or JWT,
`password=…`-style pairs, a password in a URL or on a command line, a private key block. Each becomes `[REDACTED…]`; the
words around it stay. This covers the readers below (each redacts a turn before it cuts it to length, and the capture driver
redacts once more as a net) and every observation a hook posts to the worker: Claude Code's `PostToolUse` and `PreCompact`
and the native Codex, Gemini and Kimi hooks. The prompt and tool text are redacted; file paths and ids are not. The match is
by shape, so a secret with none (a plain word used as a password) stays, and a hook cuts its text to 1 500 characters (2 000
for `PreCompact`) before it posts it, so a value that cut lands inside can leave its first characters.

| Setting | Default | Notes |
|---|---|---|
| `CAPTAIN_MEMO_CAPTURE_CODEX` | ON | |
| `CAPTAIN_MEMO_CAPTURE_CODEX_DIR` | `$CODEX_HOME/sessions` when `CODEX_HOME` is set, else `~/.codex/sessions` | Overrides the directory. A `CODEX_HOME` directory other than `~/.codex` starts capturing from the first tick (its older rollouts are skipped, like any new source); `captain-memo capture backfill` ingests them. |
| `CAPTAIN_MEMO_CAPTURE_AGY` | ON | Antigravity CLI. |
| `CAPTAIN_MEMO_CAPTURE_AGY_DIR` | `~/.gemini/antigravity-cli/conversations` | |
| `CAPTAIN_MEMO_CAPTURE_GEMINI` | ON | |
| `CAPTAIN_MEMO_CAPTURE_GEMINI_DIR` | `~/.gemini/tmp` | |
| `CAPTAIN_MEMO_CAPTURE_KIMI` | ON | |
| `CAPTAIN_MEMO_CAPTURE_KIMI_DIR` | `~/.kimi/sessions` | Kimi 1.x (`context.jsonl`). Falls back to `KIMI_SHARE_DIR`. |
| (`KIMI_CODE_HOME`) | `~/.kimi-code` | Kimi 2.x sessions are captured from `<home>/sessions/*/*/agents/main/wire.jsonl`; sub-agent transcripts are not captured yet. `CAPTAIN_MEMO_CAPTURE_KIMI_DIR` does not move this; Kimi's own `KIMI_CODE_HOME` does. Both layouts are read when both exist. |
| `CAPTAIN_MEMO_CAPTURE_OPENCODE` | ON | |
| `CAPTAIN_MEMO_CAPTURE_OPENCODE_DB` | `~/.local/share/opencode/opencode.db` | |
| `CAPTAIN_MEMO_CAPTURE_VIBE` | ON | Mistral Vibe 2.26 or newer (the session store of its Unified Harness). |
| `CAPTAIN_MEMO_CAPTURE_VIBE_DIR` | `$VIBE_HOME/logs/session` when `VIBE_HOME` is set, else `~/.vibe/logs/session` | The session root, the folder that holds `unified/`. A custom `session_logging.save_dir` in Vibe's `config.toml` is not read: point this at it. With `session_logging.enabled = false` Vibe keeps nothing to capture. A turn is captured once Vibe has finished it and the session has been idle for `CAPTAIN_MEMO_CAPTURE_QUIESCE_MS`. It holds your prompt, Vibe's answer, and the name plus the first 200 characters of the arguments of each tool call (` [error]` when it failed); tool output, reasoning, images and attached file bodies are not captured. **Not captured yet:** forks and subagents (a session whose `meta.json` has a `parent_session_id`), sessions imported from another tool's history, and the older `session_*/messages.jsonl` layout of Vibe before 2.26.0. |
| `CAPTAIN_MEMO_CAPTURE_TICK_MS` | `60000` | How often sources are polled. |
| `CAPTAIN_MEMO_CAPTURE_QUIESCE_MS` | `60000` | How long a session must be idle before it is captured. |

The Vibe reader was written against the files of Vibe 2.26.1 and 3.0.1 (store format minor 8 and 9) and the key lists of three real
stores. Not verified on a real machine: that `vibe -p` (headless) runs are stored in the same place, whether Vibe publishes after every
answer or only when a turn ends (the reader assumes the second, and holds back a turn Vibe has not finished), what a fork's `meta.json`
holds in `parent_session_id`, and that reading the store never blocks Vibe's own writes on Windows. A store newer than the tested minor is
read anyway and logged once as `[capture:vibe]` (format and minor only). When a format change breaks the files inside a session, every
tick logs `[capture:vibe] extract failed <id>` for it, and `captain-memo doctor` warns when Vibe sessions exist but none were captured.
A session whose `CURRENT` pointer file cannot be read (a torn file, or a Vibe release that changed its shape) is left out of that tick and logged once per session and error as `[capture:vibe] session <folder>: ...; skipped this tick` (the folder name and the error only, never file content).

### Observation processing

| Setting | Default | Notes |
|---|---|---|
| `CAPTAIN_MEMO_OBSERVATION_BATCH_SIZE` | `20` | Observations summarised per batch. |
| `CAPTAIN_MEMO_OBSERVATION_TICK_MS` | `5000` | Queue drain interval. |
| `CAPTAIN_MEMO_OBSERVATION_HALF_LIFE_DAYS` | `90` | Recency half-life in the legacy decay path. |
| `CAPTAIN_MEMO_REMEMBER_DEDUP_THRESHOLD` | `0.93` | **Cosine** similarity at or above which `remember` **reports** an existing memory as a near-duplicate. Reporting only — nothing is merged or rewritten on this signal; the new memory is written as asked and the match is printed. A memory is folded only when you reuse its exact slug. Calibrated on a real 812-memory corpus, where true duplicates sit at 0.93–0.96 and unrelated-but-similar material sits well below (p50 0.79, p90 0.88). |

### Search and ranking

Defaults shown are for the `v2` rank profile. `CAPTAIN_MEMO_RANK_PROFILE` selects the base set;
every value below can be overridden individually.

The keyword half only sees the words that can select anything: stopwords and one- or two-letter
tokens are dropped before the FTS5 query, and at most the 12 longest tokens go in (a constant,
`KEYWORD_MAX_TOKENS` in `meta.ts`, not a setting). The vector half is unchanged, so an all-stopword
query still answers; a bare two-letter identifier matches only through the vector half.

| Setting | Default (v2) | Notes |
|---|---|---|
| `CAPTAIN_MEMO_RANK_PROFILE` | `v2` | Named bundle of the values below. |
| `CAPTAIN_MEMO_FUSION_MODE` | profile | How vector and keyword results are combined. |
| `CAPTAIN_MEMO_RRF_K` | `60` | Reciprocal-rank-fusion constant. |
| `CAPTAIN_MEMO_PER_STRATEGY_TOP_K` | `25` | Candidates pulled per strategy before fusion. |
| `CAPTAIN_MEMO_VECTOR_WEIGHT` | `0.7` | |
| `CAPTAIN_MEMO_KEYWORD_WEIGHT` | `0.3` | |
| `CAPTAIN_MEMO_RELEVANCE_FLOOR` | profile | Minimum score to be returned at all. |
| `CAPTAIN_MEMO_TEMPORAL_INTENT` | profile | Detect "last week"-style queries. |
| `CAPTAIN_MEMO_TEMPORAL_HALF_LIFE_DAYS` | profile | |
| `CAPTAIN_MEMO_TEMPORAL_TOP_N` | profile | |
| `CAPTAIN_MEMO_TEMPORAL_FLOOR` | profile | |
| `CAPTAIN_MEMO_BRANCH_BOOST` | ON | Prefer results from the current git branch. |
| `CAPTAIN_MEMO_IDENTIFIER_BOOST` | ON | Boost exact code identifiers. |
| `CAPTAIN_MEMO_PROPER_NOUN_BOOST` | profile | |
| `CAPTAIN_MEMO_PROPER_NOUN_BOOST_WEIGHT` | profile | |
| `CAPTAIN_MEMO_RARE_TOKEN_BOOST` | ON | Only active when proper-noun boost is on. |
| `CAPTAIN_MEMO_SUPERSEDE_PENALTY` | profile | Score multiplier applied to a superseded row. |

### IVF vector index

**On by default.** Switch off with `CAPTAIN_MEMO_IVF_ENABLED=0` if you need an exhaustive scan.

Without it, every vector query compares the query against **every** stored embedding — exact, and
linear in corpus size. Measured on the author's own 143,720-vector store that is **1166 ms p50**, for one leg of
one search, before anything is ranked. With it, the corpus is grouped into clusters (one centroid
per ~300 vectors) and a query reads only the nearest few.

The trade is recall, so it is published rather than assumed. Measured on that store (477
centroids, 50 probes at a fixed stride, exhaustive scan as ground truth, k=10):

| clusters probed | p50 | recall@10 |
|---|---|---|
| all (flat scan) | 1166 ms | 1.000 |
| 4 | 15.3 ms | 0.748 |
| 8 | 27.2 ms | 0.858 |
| **16** (default) | **47.5 ms** | **0.938** |
| 32 | 95.2 ms | 0.978 |

Defaulting it on is safe because it degrades to a no-op rather than to wrong answers. Nothing
happens below `MIN_CORPUS`. Every query also probes the not-yet-assigned partition
unconditionally, so a half-built, interrupted or abandoned index never silently loses a result.
And below ~16 clusters the probe reads the whole corpus anyway, giving recall 1.0 — the
approximation only bites once a store is genuinely large, which is exactly where it pays.

The index builds in the background in bounded slices. It runs at `BUILD_MS` while there is
anything left to assign, then drops to `SWEEP_MS` once converged. Two cadences because the phases
have opposite needs: at 60 s a 143k-vector build takes **37 hours**, and a 2 s cadence left
running after convergence pins a CPU core forever — the sweep never terminates, it only stops
having new work.

| Setting | Default | Notes |
|---|---|---|
| `CAPTAIN_MEMO_IVF_ENABLED` | ON | `0` switches it off. Any other value, including a typo, leaves it on. |
| `CAPTAIN_MEMO_IVF_MIN_CORPUS` | `3000` | Below this the flat scan is used regardless — it is faster than the arithmetic to avoid it. |
| `CAPTAIN_MEMO_IVF_TARGET_PER_CLUSTER` | `300` | Vectors per cluster; cluster count is corpus size divided by this. With `REGROW_RATIO` set, lowering it can make clusters count as oversized and start splits. |
| `CAPTAIN_MEMO_IVF_PROBE_CLUSTERS` | `16` | Clusters read per query. Lower is faster and misses more — see the table; measure on your own corpus. A dense index (70% full or more) reads 24 by default, which is more recall and still costs less than 16 on a sparse index; setting this variable fixes both cases to your value. |
| `CAPTAIN_MEMO_IVF_SWEEP_BATCH` | `64` | Vectors per slice. Measured optimum: past ~64 the vec0 partition rewrite goes superlinear (256 held the writer for 8.6 s), so a bigger batch is worse on **both** throughput and latency. |
| `CAPTAIN_MEMO_IVF_BUILD_MS` | `2000` | Shortest gap between build slices. A slice slower than ~670 ms (many clusters, a busy machine) is followed by a gap of three slice-times instead, so the writer is busy at most 25% of the time: a 1.6 s slice at 931 clusters gets a 5.2 s gap. The earlier "~19% duty, 143k vectors in ~75 min" assumed a 376 ms slice and did not count the nearest-cluster ranking or the cluster rewrite. |
| `CAPTAIN_MEMO_IVF_SWEEP_MS` | `60000` | Cadence once converged, when the only remaining work is rebalancing. |
| `CAPTAIN_MEMO_IVF_MIN_LEARNING_RATE` | `0.01` | Centroid drift floor, so clusters keep adapting instead of freezing. |
| `CAPTAIN_MEMO_IVF_REGROW_RATIO` | `3` | Split any cluster holding more than this many times `TARGET_PER_CLUSTER` vectors (900 at the default); `0` never. On since 0.63.1, after a measurement on an idle box: see below. |

Once converged, the sweep keeps rebalancing: each pass it takes a batch of 64 vectors, moves the ones
whose nearest centroid is no longer the cluster they sit in, and nudges the centroids toward them. That
batch walks the whole corpus (a lap is corpus/64 passes, ~73 hours at 279k vectors) rather than
re-reading the same 64 rows, so a store whose centroids have drifted since its vectors were placed
(14% of them on a 279k-vector store) is put right, a lap at a time.

The number of clusters is chosen when the index is built. A store built at 3,300 vectors would
otherwise keep its 11 clusters at 41k, an average of 3,700 vectors each, and the dedup pass takes its
groups from cluster membership. With `CAPTAIN_MEMO_IVF_REGROW_RATIO` above 0 (3 by default), once the
index has converged the sweep splits the largest cluster holding more than that many times
`TARGET_PER_CLUSTER` vectors (900 at a ratio of 3): it
draws size/300 seeds from that cluster's own members, adds them beside it, moves its rows to the
nearest seed 64 per slice, and removes the old centre once it is empty, then takes the next one. No
row is ever sent back to the unclustered partition, so search is not slowed: on a copy of a
400,797-vector store with 232 clusters past 900, search ran at 0.5-0.64 s p50 (1.14 s max) while
splitting, against 0.5-0.9 s with no split, and a slice held the writer 67 ms p50 (458 ms max).
Splitting that whole store is about 5,300 slices, roughly three to four hours. Re-measured on an idle box (9 Dec 2026, a
copy of the same 400k-vector store): a first build from nothing took 6,265 slices (5.0 h at the worker's pace) and the
split after it 668 more (+24 min, 8%), leaving no cluster past 900 and recall unchanged (0.97); on the grown copy the
split took search from 483 ms to 154 ms p50 and was never slower than the unsplit store while it ran. So it is on by
default; set it to `0` to turn it off. A restart mid-split resumes it. A cluster made of identical vectors cannot be divided (every
seed is the same point, so one child takes nearly all of it): after one attempt that child is marked
and never split again, and seeds left empty are removed, until the index is next rebuilt.

### Tide (decay and lifecycle)

| Setting | Default | Notes |
|---|---|---|
| `CAPTAIN_MEMO_TIDE_ENABLED` | ON | `0` reverts to flat recency decay. |
| `CAPTAIN_MEMO_TIDE_TIERING` | ON | `0` keeps every row `active` forever. |
| `CAPTAIN_MEMO_TIDE_RELEVANCE_FLOOR` | `0.30` | The decay multiplier never drops below this. |
| `CAPTAIN_MEMO_TIDE_W20` | `0.15` | FSRS power-law shape constant. |
| `CAPTAIN_MEMO_TIDE_S0_OBSERVATION_DAYS` | `7` | Starting stability for observations. |
| `CAPTAIN_MEMO_TIDE_S0_MEMORY_DAYS` | `60` | Curated memory starts more durable. |
| `CAPTAIN_MEMO_TIDE_S0_SKILL_DAYS` | `180` | Skills more durable still. |
| `CAPTAIN_MEMO_TIDE_SRC_AUTO` | `0.5` | Strengthening weight for auto-injection. |
| `CAPTAIN_MEMO_TIDE_SRC_SEARCH` | `1.0` | For an explicit search hit. |
| `CAPTAIN_MEMO_TIDE_SRC_DRILL` | `1.5` | For a deliberate drill-down. |
| `CAPTAIN_MEMO_TIDE_STAB_GAIN` | `0.5` | Base gain per recall. |
| `CAPTAIN_MEMO_TIDE_STAB_CAP_DAYS` | `365` | Saturation knob, not a hard cap: `fS = cap / (cap + S)`. Hot rows plateau slowly rather than stopping. |
| `CAPTAIN_MEMO_TIDE_EBB_THRESHOLD` | `0.30` | Buoyancy below which a row may go dormant. |
| `CAPTAIN_MEMO_TIDE_SURFACE_THRESHOLD` | `0.70` | Buoyancy above which a recall re-floats a row. |
| `CAPTAIN_MEMO_TIDE_ARCHIVE_THRESHOLD` | `0.05` | Dormant → archived. |
| `CAPTAIN_MEMO_TIDE_AGE_FLOOR_DAYS` | `90` | Nothing goes dormant younger than this. |
| `CAPTAIN_MEMO_TIDE_ARCHIVE_AGE_DAYS` | `180` | Nothing is archived younger than this. |
| `CAPTAIN_MEMO_TIDE_SWEEP_BATCH` | `256` | Rows reconsidered per sweep. |
| `CAPTAIN_MEMO_TIDE_SWEEP_MS` | `60000` | Sweep interval. |

Anchored rows, and any row ever drilled into, are permanently exempt from ebbing.

### Quartermaster (dedup and supersede)

| Setting | Default | Notes |
|---|---|---|
| `CAPTAIN_MEMO_QM_ENABLED` | ON | Master switch for dedup, supersede, semantic fold and theme building; each also has its own switch. |
| `CAPTAIN_MEMO_QM_DEDUP` | ON | Folds near-duplicates into a survivor. Archives, never deletes. |
| `CAPTAIN_MEMO_QM_DEDUP_TITLE` | `0.5` | Jaccard title similarity to become a candidate. |
| `CAPTAIN_MEMO_QM_DEDUP_COSINE` | `0.95` | Embedding confirm before folding. Measured, not guessed: identical-title pairs score median 0.947, max 0.990. |
| `CAPTAIN_MEMO_QM_SUPERSEDE_WINDOW` | `5000` | Cap on the version pairs the **supersede** sweep emits per run. The scan itself is whole-corpus — every live, not-yet-superseded row, grouped by parsed version — so this bounds the work that follows, not the read. `CAPTAIN_MEMO_QM_DEDUP_WINDOW` is still honoured as an alias: it paced both passes before dedup went cluster-local. |
| `CAPTAIN_MEMO_QM_DEDUP_INTERVAL_MS` | `3600000` (1h) | Also paces the supersede sweep. |
| `CAPTAIN_MEMO_QM_SLICE_MS` | `150` | Budget for one housekeeping chunk. |
| `CAPTAIN_MEMO_QM_FORCED_TICK_MS` | `30000` | How often the passes run while `captain-memo consolidate --for` is forcing them. |
| `CAPTAIN_MEMO_QM_SEMANTIC` | ON | Idle-time semantic consolidation: cosine as the FINDER, for same-session pairs. |
| `CAPTAIN_MEMO_QM_SEMANTIC_COSINE` | `0.95` | Cosine at or above which two same-session observations are one event. |
| `CAPTAIN_MEMO_QM_SEMANTIC_MIN_IDLE_S` | `1800` (30 min) | Quiet time required before a pass may start. |
| `CAPTAIN_MEMO_QM_SEMANTIC_CHECK_MS` | `600000` (10 min) | How often idleness is *checked* (the pass itself is rare). |
| `CAPTAIN_MEMO_QM_SEMANTIC_MAX_GROUPS` | `200` | Cap on groups emitted per pass. |
| `CAPTAIN_MEMO_QM_SEMANTIC_WINDOW` | `50000` | Rows the semantic finder scans. A safety cap, not a target: the eligible population is normally far smaller, and sharing dedup's old 5,000 made this pass find **zero** — duplicates are same-session, so both halves of a pair must land in the window together. |
| `CAPTAIN_MEMO_QM_THEME` | ON | Idle-time theme building: cross-session clusters become one durable fact. Needs a summarizer. |
| `CAPTAIN_MEMO_QM_THEME_COSINE` | `0.93` | Cluster membership. Looser than the fold threshold on purpose (see below). |
| `CAPTAIN_MEMO_QM_THEME_MIN_MEMBERS` | `2` | Minimum observations for a theme (a pair). |
| `CAPTAIN_MEMO_QM_THEME_MAX_CLUSTERS` | `5` | Clusters judged per pass — each is one model call. |
| `CAPTAIN_MEMO_QM_THEME_WINDOW` | `50000` | Rows the theme clusterer scans. Also a safety cap. On the old shared 5,000 the pass could only ever re-find clusters the judge had already declined, so it reported "0 considered" forever. |
| `CAPTAIN_MEMO_QM_SUPERSEDE` | ON | Demotes an older version-fact when a newer one exists. |
| `CAPTAIN_MEMO_QM_SUPERSEDE_COSINE` | `0.93` | Lower than dedup's on purpose: supersede applies a reversible 0.5x demotion, dedup archives. |

The semantic pass is the one that runs only when the machine is idle: no ingest, no queued
observations, and nothing surfaced or written for `MIN_IDLE_S`. It is a
whole-corpus scan (~50 s measured on 124k rows) and competes for CPU, so a busy machine simply
defers it. It exists because title-gated dedup could never see a fact restated in different
words: on a live corpus, **zero** semantically-similar pairs reached the cosine confirm at any
threshold, because the title gate filtered them all first. Restricted to same-session pairs,
where 83% of high-cosine pairs live and "one event described twice" is near-definitional.

The theme pass is stage 2, and the only part of the system that **generates** text. Stage 1 folds
same-session restatements; this handles the other measured population — the same standing fact
re-learned across *different* sessions weeks apart, where folding would destroy the evidence that
it never stuck. One generated observation states the fact; the originals are archived beneath it,
listed in `theme_member_ids`, and restored by `captain-memo theme undo <id>`.

Its threshold is deliberately looser than the fold's (0.93 vs 0.95) because a theme is additive
and reversible where a fold archives a row into another row's identity, and because the model is a
second gate the fold path has no equivalent of. **Declining is the expected outcome for most
clusters** — a transport error, an unparseable reply, or an explicit refusal all write nothing and
leave the cluster untouched.

Inspect what it wrote with `captain-memo theme list` / `theme show <id>`.

Both passes yield between groups and abort mid-slice when ingest arrives, so neither starves the
worker. `captain-memo dedup --undo` and `captain-memo supersede undo` reverse their effects.

### Promotion

| Setting | Default | Notes |
|---|---|---|
| `CAPTAIN_MEMO_PROMOTE_ENABLE` | OFF | `1` (or `on`) lets a judge pass promote durable observations into curated memory. `shadow` runs the judge and records its verdicts but writes nothing to curated memory (`captain-memo promote --shadow` runs the judge over your backlog from the CLI, also without writing to curated memory). |
| `CAPTAIN_MEMO_PROMOTE_INTERVAL_MS` | `21600000` (6h) | |
| `CAPTAIN_MEMO_PROMOTE_MAX_PER_RUN` | `5` | |

### Envelope display

| Setting | Default | Notes |
|---|---|---|
| `CAPTAIN_MEMO_SHOW_SAVINGS_PERCENT` | ON | |
| `CAPTAIN_MEMO_SHOW_SAVINGS_AMOUNT` | OFF | |
| `CAPTAIN_MEMO_SHOW_WORK_TOKENS` | OFF | |
| `CAPTAIN_MEMO_SHOW_READ_TOKENS` | OFF | |

### Work notes

| Setting | Default | Notes |
|---|---|---|
| `CAPTAIN_MEMO_WORKNOTE_SEMANTIC` | ON | Semantic overlap detection between work claims. |
| `CAPTAIN_MEMO_WORKNOTE_SEMANTIC_THRESHOLD` | `0.80` | Similarity above which two claims are treated as colliding. |
| `CAPTAIN_MEMO_WORKNOTE_STALE_MS` | `600000` (floor `60000`) | Silence after which a claim reads as stale. A stale claim only warns; a live one blocks (see `CAPTAIN_MEMO_WORKBOARD_ENFORCE`). |

### Claude accounts

Read by `captain-memo accounts pick` from the environment of the shell that runs it (not from `worker.env`). See [USAGE.md](USAGE.md#several-claude-accounts) for the rule. The pick also needs each account's usage figures, which only the example status line writes: set it in every account's `settings.json` ([setup](../extras/statusline/README.md#setup)).

| Setting | Default | Notes |
|---|---|---|
| `CAPTAIN_MEMO_ACCOUNT_RESERVE_PCT` | `15` | Weekly share kept back for your own use: score = (100 − reserve − weekly used %) / hours to the weekly reset. |
| `CAPTAIN_MEMO_ACCOUNT_STALE_MARGIN_PCT` | `5` | Points added to an account's used % (5-hour and weekly) when its `rate-limits.json` is older than 30 minutes. |
| `CAPTAIN_MEMO_ACCOUNT_RESERVE_RELEASE_H` | `24` | Hours before a Claude account's weekly reset in which the reserve is free to use, since it would expire unused. `0` turns it off. |

### Diagnostics and development

| Setting | Default | Notes |
|---|---|---|
| `CAPTAIN_MEMO_RECALL_AUDIT` | ON | `0` disables the audit log that dream stats read. |
| `CAPTAIN_MEMO_RECALL_AUDIT_MAX_BYTES` | see `recall-audit.ts` | Rotation size. |
| `CAPTAIN_MEMO_EVAL_JUDGE_MODEL` | `claude-haiku-4-5-20251001` | Used by the eval harness only. |
| `CAPTAIN_MEMO_OPENCODE_LOCAL_PROVIDER` | unset | opencode integration. |
| `CAPTAIN_MEMO_OPENCODE_LOCAL_ENDPOINT` | unset | |
| `CAPTAIN_MEMO_OPENCODE_GATEWAY_ENDPOINT` | unset | |

---

## Checking what is actually in effect

`worker.env` is what you *wrote*; `/stats` is what the worker is *running*. When they disagree,
the worker is right and something did not restart.

```bash
captain-memo config          # resolved values the CLI sees
captain-memo stats --json | jq '{tide, qm, supersede}'
```

The `tide`, `qm` and `supersede` blocks each report their own enabled flag, thresholds and last
run, so you can confirm a pass is both switched on *and* actually sweeping.
