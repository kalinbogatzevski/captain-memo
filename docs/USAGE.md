# captain-memo — Manual usage

The worker, the CLI and the MCP server driven by hand. Hooks, the observation pipeline and the claude-mem migration follow further down.

## Prerequisites

- Bun ≥ 1.1.14 installed.
- An embedder: hosted Voyage (the install default), the local sidecar, any OpenAI-compatible endpoint, or none (`CAPTAIN_MEMO_SKIP_EMBED=1`, keyword search only). `captain-memo install` sets one up.

The vector store is in-process via `sqlite-vec` (no separate Chroma daemon needed).

## Start the worker

```bash
bun run worker:start
```

Default port: `39888`. Override via env:

| Variable | Default | Meaning |
|---|---|---|
| `CAPTAIN_MEMO_WORKER_PORT` | `39888` | HTTP port for the long-lived worker. |
| `CAPTAIN_MEMO_PROJECT_ID` | `default` | Project namespace for the per-project vector collection. |
| `CAPTAIN_MEMO_EMBEDDER_ENDPOINT` | `http://localhost:8124/v1/embeddings` | Embeddings endpoint. |
| `CAPTAIN_MEMO_EMBEDDER_MODEL` | `voyageai/voyage-4-nano` | Model identifier sent to the endpoint. |
| `CAPTAIN_MEMO_EMBEDDER_API_KEY` | — | Optional bearer token; hosted providers need one. |
| `CAPTAIN_MEMO_WATCH_MEMORY` | — | Comma-separated globs to watch for memory files (channel = `memory`). The sentinel **`auto`** expands to every installed assistant's memory location that exists on this machine (Claude, Codex, Gemini, Cursor, Copilot, repo `AGENTS.md`). Composes: `auto,/my/notes/*.md`. |
| `CAPTAIN_MEMO_WATCH_SKILLS` | `auto` | Comma-separated globs to watch for skill files (channel = `skill`). Missing means auto-discover installed AI skills; an explicitly empty value opts out. |
| `CAPTAIN_MEMO_WATCH_CAPABILITIES` | `auto` | Known plugin/extension manifests (channel = `capability`). Missing auto-discovers installed Gemini/Agy, Claude, and Codex capabilities; explicitly empty opts out. Only sanitized descriptors are stored. |
| `CAPTAIN_MEMO_DATA_DIR` | `~/.captain-memo` | Where the meta SQLite + vector SQLite + logs live. |

The worker watches memory, skill, and capability sources together. [CONFIGURATION.md](CONFIGURATION.md) lists every setting.

## Use the CLI

```bash
captain-memo status                     # health check + total chunk count
captain-memo stats                      # corpus stats by channel
captain-memo reindex                    # cheap sha-diff reindex (re-embeds any chunk whose vector is gone)
captain-memo reindex --channel memory   # restrict to one channel
captain-memo reindex --force            # ignore sha cache, re-embed all
captain-memo skill list                 # browse synchronized virtual skills
captain-memo skill list --source codex  # filter by source AI (--json is available)
captain-memo capability list            # installed plugin/extension capabilities
captain-memo capability recommend "generate an image"
captain-memo accounts pick              # which Claude account a new session should run under (needs extras/statusline set in each account; see Several Claude accounts)
captain-memo usage tasks --split 2026-12-12T15:00   # tokens per finished task (a closed homework: claim to done; a landed commit: previous commit to this one), median and p75 list-price cost by kind x size, before vs after the split (default 7 days ago); --since 14d, --units lists each unit, --json. Read-only: transcripts of every Claude account, git, the worker's homework list
```

With the threaded worker (`CAPTAIN_MEMO_WORKER_THREADED=1`, off by default), a `reindex`, `consolidate` or `promote` call that the worker stops waiting for is reported as unconfirmed and exits 2, not as failed: the work carries on, so do not retry it; check the status the message names. `remember` prints `Memory write UNCONFIRMED` for the same reason.

### Several Claude accounts

A second Claude login run as `CLAUDE_CONFIG_DIR=~/.claude-b claude` keeps its sessions and transcripts in `~/.claude-b`. The worker reads `~/.claude` and each `~/.claude-<name>` holding `.credentials.json` or `.claude.json`, so native-session spend and live sessions include every account (`CAPTAIN_MEMO_TRANSCRIPTS_DIR`, when set, names the one transcript folder read instead).

`captain-memo accounts pick` prints the logged-in account folder a new session should run under, one reason per account on stderr. Score = (100 − reserve − weekly used %) / hours to the weekly reset (at least 1 h), reserve 15 by default, and 0 in the last 24 hours before the weekly reset (what is left of it expires then; the reason says `reserve released`); a 5-hour window above 90% is skipped; figures older than 30 minutes count as 5 points more used; an account with no figures never beats one with room; a tie goes to your own account (`CLAUDE_CONFIG_DIR` when it names `~/.claude` or a `~/.claude-<name>` folder, else `~/.claude`). Exit 0 = a folder is printed; exit 3 = no account has room, or none is logged in: start nothing; exit 2 = bad arguments. Start the session as `CLAUDE_CONFIG_DIR=<that folder> claude`, leaving the variable unset for `~/.claude`. No worker is needed. Set `CAPTAIN_MEMO_ACCOUNT_RESERVE_PCT`, `CAPTAIN_MEMO_ACCOUNT_STALE_MARGIN_PCT` and `CAPTAIN_MEMO_ACCOUNT_RESERVE_RELEASE_H` in the shell that runs it ([CONFIGURATION.md](CONFIGURATION.md#claude-accounts)).

**Setup: the usage figures.** The pick reads `rate-limits.json` in each account folder, and only the example status line in [extras/statusline](../extras/statusline/README.md) writes it: at most once a minute, while a session of that account is rendering it. Without the file an account reads as unknown, and with no account known to have room the pick is your own account if it is logged in and has no figures either. To set it up:

1. Have `bash` and `jq`, and copy the script (from your checkout; a plugin install has no `extras/`, so download it from the GitHub [extras/statusline](https://github.com/kalinbogatzevski/captain-memo/tree/master/extras/statusline) folder): `cp extras/statusline/statusline-command.sh ~/.claude/statusline-command.sh`.
2. Put the same `statusLine` in `~/.claude/settings.json` and in `~/.claude-b/settings.json` (a session started as `CLAUDE_CONFIG_DIR=~/.claude-b claude` reads only the second): `"statusLine": { "type": "command", "command": "bash ~/.claude/statusline-command.sh", "padding": 0 }`. Already have a status line of your own? Add the script's writer block to it instead ([how](../extras/statusline/README.md#your-own-status-line-instead)).
3. Check: open a session of that account, send one prompt, then `cat ~/.claude-b/rate-limits.json`. With more than one account logged in, `captain-memo doctor` shows a `claude account usage` row.

Until then `accounts pick` gives the reason `.claude-b: unknown: no file at ~/.claude-b/rate-limits.json` and prints a `hint: no usage figures for .claude-b. …` block with the script's path, the `statusLine` line and the check; `doctor` warns on `claude account usage` and the session-start note names the account. The full texts: [extras/statusline](../extras/statusline/README.md#what-you-see-until-then).

## Forget — delete a memory, a stretch of time, or one observation

```bash
captain-memo forget memory:reference_foo     # one memory file: de-indexed, then the file deleted
captain-memo forget --last 30m               # everything this machine recorded in the last 30 minutes (also 2h, 24h; 7 days at most)
captain-memo forget --today                  # everything recorded since local midnight
captain-memo forget observation:<doc_id>     # one observation: the doc_id a search hit shows
captain-memo forget --last 2h --dry-run      # print the counts only; nothing is removed
```

It always looks first and prints what it would remove: the observations, the themes built from them, and the queued turns
that still hold their raw text. It then asks `[y/N]`; `--yes` skips the question. Deleting is permanent: there is no trash.

- **What goes.** The observations recorded in the window (by when the turn happened, not when it was summarized), every theme
  built from one of them (its other members become searchable again), and their entries in the search index. Search stops
  showing them at once; the index entries are cleared in the background, a little at a time, and a restart picks that up again.
- **What stays.** The AI tools' own session transcript files (Claude Code, Codex, Gemini and the rest) are not touched: they are
  not Captain Memo's to delete. Captain Memo remembers which turns it already read, so it does not record the forgotten ones again.
- **Limits.** A window must end now (or earlier), cannot start in the future and reaches back 7 days at most.

## Upkeep — disk and staleness

```bash
captain-memo maintenance                    # what could be reclaimed (changes nothing)
captain-memo maintenance --apply            # reclaim it
captain-memo maintenance --retention-days 7 # spent queue rows older than N days (default 30)
captain-memo maintenance --grace-days 14    # plugin-cache trees orphaned longer than N days (default 7)
```

Three sweeps: finished queue rows past the retention window, embeddings whose chunk is gone, and
superseded plugin-cache trees. It also finds embeddings stored as all zeros (an old embed-failure
fallback) and, with `--apply`, queues their chunks for re-embedding. It lists indexed memory documents that are not
markdown (leftovers of an earlier over-wide file watcher) and, with `--apply`, removes them with their
vectors; the worker removes them hourly on its own and `captain-memo doctor` warns while any remain.
Dry-run by default — it deletes, so it
shows its work first. Safe to run with the worker up; queue.db is only shrunk when the worker is stopped.

```bash
captain-memo vacuum           # compact the vector index and hand back freed disk (the worker must be stopped)
captain-memo vacuum --force   # stop the worker, vacuum, start it again
```

`vacuum` compacts the sparse chunks of the vector index slice by slice, switches the vector file to incremental
auto-vacuum so the worker can hand freed pages back to the disk itself, trims finished queue rows to their dedupe key
(session and prompt number, not the tool input and output), and runs SQLite's VACUUM on `meta.sqlite3`,
`vector-db/embeddings.db` and `queue.db`. When the disk does not have 2.2 times the vector file's live size free, it
keeps the compaction and skips that file's VACUUM, and says so. Each file's line shows its time. `captain-memo upgrade`
runs the same step. While it runs it holds `.vacuum.lock` in the data dir: the worker waits instead of starting, and the
session hooks, the watchdog and the auto-update pass skip their restarts and say `memory paused: maintenance (vacuum)
running`. A killed vacuum stops blocking at once. Between vacuums the worker compacts the vector index in the
background on its own and caps each vector-database WAL at 64 MiB.

**About the plugin cache.** Upgrading re-points Claude Code at a new version directory under
`~/.claude/plugins/cache/` and marks the old one `.orphaned_at`. Claude Code documents a 7-day grace
period after which it collects the old tree; in practice trees survive well past it. This prunes only
what carries that marker, only past the grace window, and never the active tree, a tree a running
process is loaded from, or another plugin's. Reported sizes are hardlink-aware — version directories
share most of their files, so `du` and a naive byte-sum both overstate what a delete would free.

**Two staleness checks in `captain-memo doctor`:**

| check | means |
|---|---|
| `plugin cache version` | the cache copy is older than this checkout — the cache did not follow the last update. The next session start refreshes it (a directory marketplace on this checkout); `captain-memo install --yes` does it at once. |
| `live plugin version` | a running session is on an older plugin than this checkout, and names which. |

A session's plugin root is fixed in its **process argv at spawn** (`--plugin-dir <path>`), not read
from the cache when used — so an upgrade can never reach an already-running session, and restarting it
is the only remedy. The check names the sessions by entrypoint because it matters which daemon owns
them: on a machine you connect to remotely there are typically two, and they do not overlap.

| entrypoint | hosted by | how to clear it |
|---|---|---|
| `claude-desktop` | the Claude Desktop SSH helper (`claude-ssh`, `~/.claude/remote/srv/<hash>/server`) | reopen from the Desktop app, or restart that helper |
| `sdk-cli` | the `claude rc` daemon | restart it |

Restarting `claude rc` therefore leaves every Desktop session running its old copy — the trap this
check exists to name.

**Data checks in `captain-memo doctor`:** `embedding coverage` (WARN above 2% of chunks without a vector,
FAIL above 50%; a plain `captain-memo reindex` re-embeds them), `vector index` (a cluster centre that is
all zeros; the worker repairs it after an update and a restart), `embedder spend` (embedding is paused
after a run of requests that got no answer) and `indexed non-markdown files` (`captain-memo maintenance
--apply` removes them).

## Use the MCP server (manual)

The stdio MCP server connects to the worker over HTTP and exposes Captain Memo's recall, skill-broker, and coordination tools.

```bash
bun run mcp:start
```

Expose to Claude Code via `.mcp.json`:

```json
{
  "mcpServers": {
    "captain-memo": {
      "type": "stdio",
      "command": "bun",
      "args": ["/absolute/path/to/captain-memo/src/mcp-server.ts"]
    }
  }
}
```

Skill-broker tools: `list_skills` browses the synchronized catalog, `recommend_skills` returns task-relevant descriptors, and `load_skill` retrieves the selected skill's complete advisory instructions. Capability tools (`list_capabilities`, `recommend_capabilities`, `get_capability`) advertise which runtime owns an installed plugin/extension so another AI can route work there. The remaining tools cover memory search, persistence, observations, reindexing, health, work coordination and homework.

Work coordination is `work_set` / `work_active` / `work_clear`. Always pass `topics` to `work_set`: 1–5 short kebab tags for what the work is *about* (`billing-rounding`, `installer-windows`) — two sessions on one topic are flagged whatever files they touch. Each row in `overlaps[]` says its `kind` (`topics` | `files` | `semantic` | `repo`) and what is shared; `work_active` adds `topic_contention` (every topic two or more sessions hold, and who), and both report `semantic` — whether the meaning-match pass is working right now, and since when / why it is degraded.

A live claim blocks. Another Claude Code, Codex or Gemini session's edit or upload of a file you hold is refused until the user types `override: <file>`; the override lasts 30 minutes and shows on `work_active`. A claim with no edit for 10 minutes (`CAPTAIN_MEMO_WORKNOTE_STALE_MS`) only warns, and `work_set` cannot claim a file a live session holds. `work_set` and `work_clear` act only on your own session: another session's id is refused with `not_your_session` (Claude Code, and Codex and Gemini where their process id is found). Blocking needs the AI process id of both sessions. It is found on Linux and, for Codex, on Windows (one process snapshot through kernel32, about 30 ms); the macOS lookup is built but has not been run on a Mac, and on Windows Gemini claims only warn, because a snapshot has no command lines to tell its `node` apart. A claim that carries a process id leaves the board about a minute after that process has exited (`EXITED_GRACE_MS`), so a finished `codex exec` run releases its files instead of holding them for the rest of its lease. `CAPTAIN_MEMO_WORKBOARD_ENFORCE=0`, set in the AI tool's environment, turns blocking back into warnings.

### Session-start working rules

Claude Code, Codex and Gemini sessions are sent a fixed set of working rules (under 3 KB) at session start, and again after `/compact` in Claude Code and Codex. The work-board steps come first, then seven rules: search memory before acting, never guess, committed is not deployed, ask when intent is unclear, `idea:` / `todo:` is homework, build the whole change first and run test suites only when the user asks (then once, never between steps, beside the database host and never over a WAN), and run independent work in parallel. They are always on in this release. When more than one Claude account is logged in on the machine (not on Windows), a short note follows: run `captain-memo accounts pick` before starting another Claude session there. It adds a line naming any account without usage figures, which only the example status line writes ([setup](../extras/statusline/README.md#setup)). Other AI tools get the work-board part through the captain-memo skill, when the model loads it.

### Homework

Ideas and todos parked for later, per captain — every AI session on this machine sees the same list. Not a memory (a memory is a fact) and not a work claim (a claim is now): an item has a lifecycle, open → claimed → done.

- Type `idea: …`, `todo: …`, `homework: …` or `later: …` (`идея:` / `за после:`) at the start of a prompt (then `:`, `-` or `—`) and the prompt hook files it on this machine before the model acts on it. The prompt still reaches the model, with memory recall skipped; the model sees `📝 Filed as homework #N on this captain (not for now): …` and can just answer "noted" (not under Kimi CLI, whose prompt-hook output does not reach the model as of 1.52.0). The hook runs in Claude Code, and in Codex, Gemini and Kimi where `connect` wired their native hooks (Codex runs them only after you approve them once in `/hooks`). Elsewhere nothing files it automatically: the `todo_add` tool description, and the skill `connect` copies in where the tool reads it, ask the model to file it with `todo_add`. JetBrains gets the `todo_*` tools only once you add the MCP server in the IDE from the snippet `connect` writes.
- `todo_add(text, topics, project, due)` files one from a session; `due` is optional: an ISO 8601 date (`2026-10-01`, this host's midnight) or date-time (`2026-10-01T09:30`, this host's local time unless it carries a zone), refused if it is not one or the date does not exist; `todo_list(status)` shows what is `open` (default), `done` (kept a week) or `all`; `todo_claim(id)` takes one, so every other session on this machine sees it as taken (advisory: claiming again just changes the holder); `todo_unclaim(id)` hands your own claim back without closing it (another session's claim is refused); `todo_done(id, note)` closes it.
- Claude Code sessions list up to three open items in the session-start banner; an item whose due time has come leads it, marked `⏰ … (DUE since 2026-10-01 09:30)`, the one due longest ago first, and a due item still ahead shows `(due …)` in its place. A reminder only: nothing starts by itself. Codex and Gemini sessions are given the open homework at start, as context for the model rather than a banner: up to six items with their topics, due ones first (an item with the topic `problem` is marked as a problem report for the owner, not work to claim), from one worker read bounded at 1.5 s (a worker that is down or slow adds nothing). It needs the `SessionStart` hook that `connect` installs, and Codex runs it only after you approve it once in `/hooks`; a `connect` from before 0.50.0 did not install it, so run `captain-memo connect` again, and open a new session after updating. For Kimi CLI, Antigravity, opencode, Cursor, Vibe, VS Code, JetBrains, goose and Claude Desktop no session-start hook is wired; their model calls `todo_list()`, which returns `due` in UTC.
- Worker routes: `POST /homework/add`, `GET /homework/list`, `POST /homework/claim`, `POST /homework/unclaim`, `POST /homework/done`. Like every worker route except `GET /health`, they need the worker secret, which the hooks, the MCP server and the CLI send for you (see [CONFIGURATION.md](CONFIGURATION.md#worker-runtime)).
- Full guide: [captain-memo.ispcq.com/homework.html](https://captain-memo.ispcq.com/homework.html).

## Watch paths

Set `CAPTAIN_MEMO_WATCH_MEMORY`, `CAPTAIN_MEMO_WATCH_SKILLS`, or `CAPTAIN_MEMO_WATCH_CAPABILITIES` to comma-separated globs. Skill and capability discovery are `auto` when missing; set either to an explicitly empty value to opt out. Changes and deletions synchronize while the worker runs. Explicit environment globs should use absolute paths because `~` is not expanded there.

Example:

```bash
CAPTAIN_MEMO_WATCH_MEMORY="/home/me/.claude/memory/*.md" bun run worker:start
```

---

# Hooks + observation pipeline

Auto-injection hooks, the observation queue, and a configurable summarizer
on top of the foundation above.

## Summarizer — pick a provider

> **One runs at a time, but you can name a fallback order.** `CAPTAIN_MEMO_SUMMARIZER_PROVIDER`
> takes a comma-separated **ordered preference**, e.g. `claude-oauth,codex,agy` — "prefer my Claude
> login, else Codex, else Antigravity". A single value keeps its old meaning exactly.
> - **At boot** the worker walks the list and commits to the first provider that can actually start.
>   The probes are structural (token present and unexpired, binary on PATH, endpoint set), so a
>   healthy first entry costs one cheap check. Entries after the winner are never probed.
> - **At runtime** a provider that dies is retired and the next one takes over — an OAuth token that
>   expires at hour 30 no longer means observations are dead-lettered. Auth-shaped failures (401/403,
>   missing token, missing binary) demote immediately; a plain bad request does not, so one
>   malformed batch cannot retire a working provider. While another provider is serving, a demoted one
>   is not retried, deliberately: no cooldown, no flapping between two half-broken providers.
> - **When the chain runs out**, the summarizer stops, `doctor` FAILs loudly saying so and the Claude
>   Code session banner prints `Summarizer DOWN` with the reason. The worker then re-walks the whole
>   list every 10 minutes and, once a provider works, restores the summarizer and releases the
>   observations that were dead-lettered meanwhile (up to 500 per recovery, and again at every boot).
>   A login that is still bad costs one failed request per cycle. A restart re-walks the list at once,
>   and `captain-memo queue retry [--apply] [--limit N]` releases dead-lettered rows on demand.
> - **`captain-memo install --summarizer <x>` REPLACES the previous choice** (it doesn't add). The
>   wizard prints `summarizer changed: codex → agy (replaces it)` so you can see the swap.
> - **To see what is actually running:** `captain-memo stats` shows the live provider;
>   `captain-memo doctor` names any provider that was skipped at boot or demoted at runtime, with
>   the reason and the time, and WARNs rather than showing a green line when you are on a fallback.
>
> An unrecognised entry is dropped with a warning rather than failing the whole list — one typo in a
> three-provider chain costs that entry, not your summarizer. If nothing survives, the worker says so
> loudly and falls back to the default.

The summarizer compresses raw tool-use events into structured observations. Pick how it gets a model via `CAPTAIN_MEMO_SUMMARIZER_PROVIDER`:

| Provider | How it works | When to use |
|---|---|---|
| `claude-oauth` (default) | Direct Anthropic API with Claude Code's stored OAuth token | Fastest (~700 ms). Needs a Claude Max/Pro plan + `claude login` |
| `codex` | Shells out to `codex exec`, uses your **ChatGPT Plus/Pro account** | **No Claude subscription and no API key.** ~6–7 s/call (agent boot, not inference). Needs `codex login` |
| `agy` | Shells out to `agy -p`, uses a plain **Google account** (Antigravity CLI) | **No Claude AND no ChatGPT subscription needed.** ~3–5 s/call — fastest agent CLI. Needs agy ≥ 1.1.1, logged in |
| `claude-code` | Shells out to `claude -p`, uses your **Claude Code Max/Pro plan** | Zero setup, no API key |
| `openai-compatible` | POSTs to any `/v1/chat/completions` endpoint you point it at | Local LLMs (Ollama, LM Studio, vLLM, llama.cpp), OpenAI, OpenRouter, Together, Groq, DeepSeek, Mistral, etc. |
| `anthropic` | Direct Anthropic SDK + `ANTHROPIC_API_KEY` | You already have Anthropic API billing |

### Quick start — a plain Google account (no Claude, no ChatGPT, no API key)

```bash
agy                                        # once, to log in (Antigravity CLI, >= 1.1.1)
export CAPTAIN_MEMO_SUMMARIZER_PROVIDER=agy
# Model defaults to `default` — your account's own model, so there is no name to keep
# current. Pin one (e.g. 'Gemini 3.5 Flash (Low)', the Flash tier, cheapest AND fastest)
# if you want a specific tier.
```

Model names here are the **display names** `agy models` prints (`Gemini 3.5 Flash (Low)`), not
slugs. A typo exits 1 and lists the valid ones, so it fails loudly rather than silently.

Captain Memo runs agy with `AGY_CLI_DISABLE_AUTO_UPDATE=1` (also for the installer's agy check): agy replaces its own binary in the background, so a run could change under its caller.

`agy` has no `--ephemeral` flag and no home override — every run persists a conversation
(~364 KB). So captain-memo runs it under a private `$HOME` (`<DATA_DIR>/agy-home`) with your
OAuth token symlinked in, and prunes its conversations after each call. Your real
`agy --continue` history is never touched and never grows.

### Quick start — ChatGPT Plus/Pro (no API key, no Claude subscription)

```bash
npm i -g @openai/codex && codex login    # once
export CAPTAIN_MEMO_SUMMARIZER_PROVIDER=codex
# CAPTAIN_MEMO_SUMMARIZER_MODEL defaults to `default` — whatever model your ChatGPT
# plan gives you. Pin a slug only if you know your plan allows it.
```

A ChatGPT account gates the model list server-side and PER PLAN, and the slugs turn
over every few months — nothing offline can enumerate them (there is no `codex models`,
and `-m` documents no values). So the default, and the floor under any slug you pin, is
the sentinel `default` — meaning "send no model at all" — which the account always
accepts. You never have to know which slugs your plan allows, and captain-memo never
ships you one that has since been retired.

Summarization runs on the worker's 5 s background tick and collapses a whole
prompt window into ONE call, so the ~6–7 s never lands on your keystrokes.

### Quick start — Max/Pro plan (no API key, no install)

```bash
export CAPTAIN_MEMO_SUMMARIZER_PROVIDER=claude-code
bun run worker:start
```

Auth comes from your existing Claude Code login. Trade-off: ~1-2 s subprocess overhead per batch (vs ~200-400 ms direct API), and calls count against your Max session rate limits.

The model defaults to the alias `haiku`, which the CLI resolves to the current Haiku release —
so there is no model name to keep current here. (`claude-oauth` and `anthropic` talk to
api.anthropic.com, which resolves FULL ids only and 404s every alias, so those keep a full model
id.) The chain floors at the sentinel `default`, meaning "pass no `--model` at all".

### Quick start — local LLM via Ollama

```bash
# Run any model via Ollama (e.g. llama3.3-70b, qwen2.5-coder, mistral-nemo)
ollama pull qwen2.5:14b-instruct
export CAPTAIN_MEMO_SUMMARIZER_PROVIDER=openai-compatible
export CAPTAIN_MEMO_OPENAI_ENDPOINT=http://localhost:11434/v1/chat/completions
export CAPTAIN_MEMO_SUMMARIZER_MODEL=qwen2.5:14b-instruct   # whatever your endpoint serves
bun run worker:start
```

No API key needed for local servers. The same pattern works for **LM Studio** (port 1234), **vLLM** (port 8000), **llama.cpp's `--server`** mode, and any other tool that exposes the OpenAI Chat Completions shape.

### Quick start — OpenAI / OpenRouter / Together / Groq / DeepSeek / etc.

```bash
export CAPTAIN_MEMO_SUMMARIZER_PROVIDER=openai-compatible
export CAPTAIN_MEMO_OPENAI_ENDPOINT=https://api.openai.com/v1/chat/completions
export CAPTAIN_MEMO_OPENAI_API_KEY=sk-...
export CAPTAIN_MEMO_SUMMARIZER_MODEL=gpt-4o-mini
bun run worker:start
```

(Replace endpoint + model with whatever provider you use.)

### Quick start — direct Anthropic API

```bash
export ANTHROPIC_API_KEY=sk-ant-...
export CAPTAIN_MEMO_SUMMARIZER_PROVIDER=anthropic
bun run worker:start
```

(The default provider is `claude-oauth`; `anthropic` has to be named. No other config needed. `captain-memo install --anthropic-key <key>` writes the key for you.)

## New prerequisites

| Variable | Default | Required for |
|---|---|---|
| `CAPTAIN_MEMO_SUMMARIZER_PROVIDER` | `claude-oauth` | One of `claude-oauth` / `codex` / `agy` / `anthropic` / `claude-code` / `openai-compatible`, or `none` (summarizer off: nothing is sent to a provider and session events are not kept), **or a comma-separated ordered chain** like `claude-oauth,codex,agy` (first that can run wins; failover retires a dead one at runtime). |
| `ANTHROPIC_API_KEY` | — | Required when `provider=anthropic`. Ignored under other providers. |
| `CAPTAIN_MEMO_OPENAI_ENDPOINT` | — | Required when `provider=openai-compatible`. Full URL to `/v1/chat/completions`. |
| `CAPTAIN_MEMO_OPENAI_API_KEY` | — | Optional bearer token for `provider=openai-compatible`. Local servers (Ollama, LM Studio) typically don't need it. |
| `CAPTAIN_MEMO_SUMMARIZER_MODEL` | **provider-dependent** | Primary summarizer model. Defaults: `claude-haiku-4-5` for the API providers (`claude-oauth`, `anthropic`), the alias `haiku` for `claude-code`, and the `default` sentinel — "send no model flag, let the account choose" — for `codex` and `agy`. Set it to whatever model your endpoint serves (e.g. `gpt-4o-mini`, `qwen2.5:14b`) to pin one yourself. |
| `CAPTAIN_MEMO_SUMMARIZER_FALLBACKS` | **provider-dependent** | Comma-separated fallback chain, tried in order on `model_not_found`; the first that responds is cached for the worker's lifetime. Defaults: `claude-haiku-4-5-20251001,claude-sonnet-5` for the API providers, and the `default` sentinel for the three agent CLIs — which is the floor under any model you pin, so a retired name can never leave the summarizer with nothing to call. |
| `CAPTAIN_MEMO_HOOK_BUDGET_TOKENS` | `4000` | Hard cap on `<memory-context>` token budget. |
| `CAPTAIN_MEMO_HOOK_TIMEOUT_MS` | `1500` | UserPromptSubmit hard timeout. |
| `CAPTAIN_MEMO_AUTO_UPDATE` | `0` | `1` opts a **git-clone** install into autonomous self-update: on session start (and, in Claude Code, on a prompt once a check is due, so a long-lived session still updates), fast-forward the checkout to the newest stable `vX.Y.Z` tag on `origin`, `bun install`, restart the worker. Fast-forward only; refuses a dirty tree / detached HEAD; ignores pre-release tags. No-op on a marketplace install. |
| `CAPTAIN_MEMO_AUTO_UPDATE_INTERVAL_MS` | `3600000` (1h) | Minimum gap between auto-update checks (each does a `git fetch`), so it doesn't hit the network every session. Up to 10 minutes of random extra wait per check; failed checks in a row double the gap, up to 6 hours. |
| `CAPTAIN_MEMO_OBSERVATION_BATCH_SIZE` | `20` | Rows pulled per processor tick. |
| `CAPTAIN_MEMO_OBSERVATION_TICK_MS` | `5000` | Interval for the auto-tick processor. |

> If no summarizer can run (the configured provider is not logged in / has no key), the queue accepts events but `flush` returns 503 (observations stay queued; nothing is dropped). `captain-memo stats` shows which provider is live.

## Install hooks

```bash
# User-scope (default) — registers in ~/.claude/settings.json
captain-memo install-hooks

# Project-scope — registers in <cwd>/.claude/settings.json
captain-memo install-hooks --project
```

The command is idempotent — running it twice doesn't duplicate entries.
Foreign hook entries (from other tools) are preserved.

## CLI extensions (hooks + observations)

```bash
captain-memo config show              # Effective config + masked secrets
captain-memo observation list         # Recent observations
captain-memo observation list --limit 50
captain-memo observation flush        # Drain the whole queue
captain-memo observation flush --session ses_xyz
captain-memo install-hooks            # Register hooks in settings.json
captain-memo install-hooks --project
```

## Hook contracts at a glance

| Hook | Latency budget | Behavior on worker down |
|---|---|---|
| `UserPromptSubmit` | 1500 ms (`CAPTAIN_MEMO_HOOK_TIMEOUT_MS`); an `idea:` / `todo:` prompt waits up to 6 s for the homework write instead, whatever that setting says (less under Codex, Gemini and Kimi, whose hosts kill the hook at 5 s); with `CAPTAIN_MEMO_AUTO_UPDATE=1` in Claude Code, a prompt that finds an update check due starts it as a detached background process and does not wait for it on Linux and macOS (on Windows it still waits a few seconds) | No envelope; original prompt still passes through. A homework prompt tells the model it may not have been filed: check `todo_list()`, else `todo_add` it |
| `SessionStart` | registered with a 60 s timeout; waits ≤15 s for a starting worker, ≤20 s for one that is updating or booting; with `CAPTAIN_MEMO_AUTO_UPDATE=1`, a due update check starts as a detached background process on Linux and macOS and the hook does not wait for it (on Windows it runs in the hook), and an update it applies is announced by the next session start | Prints a banner: the degraded one, or — when the worker left a transition breadcrumb — "updating (vX → vY)" with a note that memory resumes by itself, no restart needed. With the worker up but no usable summarizer, the Claude Code banner says `Summarizer DOWN` with the reason, and its queue line reads `stalled — summarizer down`. The working rules are sent either way |
| `PreToolUse` | 1500 ms per worker call (`CAPTAIN_MEMO_PRE_TOOL_USE_TIMEOUT_MS`); Claude Code, Codex and Gemini (Gemini calls it `BeforeTool`) | Fails open: with no answer from the worker the tool call proceeds. With the worker up it refuses an edit or upload over another session's live claim, and an upload whose server copy is not yours, until the user types `override: <file>` (`CAPTAIN_MEMO_WORKBOARD_ENFORCE=0` makes both advisory). Where no worker answers and none is installed, an upload check only warns, since an override could not be recorded. When the server copy cannot be read, the upload goes through with a reminder to fetch and diff it first |
| `PostToolUse` | 1000 ms to enqueue (`CAPTAIN_MEMO_POST_TOOL_USE_TIMEOUT_MS`) | Event dropped |
| `Stop` | 5 s drain | Queue persists for next session |
| `PreCompact` | 5 s to enqueue (`CAPTAIN_MEMO_PRE_COMPACT_TIMEOUT_MS`), registered with a 10 s timeout | Pre-compaction event dropped; compaction proceeds |

A worker whose writer thread is momentarily stalled answers `/health` with 503 and its process identity; the hooks and the watchdog count that as alive unless the engine has reported itself stuck for two minutes, and a session start against it says "active (stats snapshot slow to load)". Only a hook that is strictly newer than the running worker replaces it.

The hooks read their settings (`CAPTAIN_MEMO_HOOK_TIMEOUT_MS`, the `*_TIMEOUT_MS` ones above, `CAPTAIN_MEMO_AUTO_UPDATE`, `CAPTAIN_MEMO_DISABLE_SELF_HEAL`, `CAPTAIN_MEMO_HOOK_DEBUG`, `CAPTAIN_MEMO_WORKBOARD_ENFORCE`) from the environment of the AI tool, not from `worker.env`. For Claude Code, put them in the `env` block of its `settings.json` or export them before it starts. They apply from the next session.

## Migrating from claude-mem

A one-time, **read-only** migration command imports your
existing `~/.claude-mem/claude-mem.db` into the Captain Memo corpus. The
source database is opened with `readonly: true` and is never modified or
deleted — claude-mem keeps running side-by-side for as long as you want it to.

```bash
# 1. Inspect first (zero-risk — prints row counts only):
captain-memo inspect-claude-mem

# 2. Preview what would migrate (no writes):
captain-memo migrate-from-claude-mem --dry-run

# 3. Real migration (writes to ~/.captain-memo/, never to ~/.claude-mem/):
captain-memo migrate-from-claude-mem --project my-project

# Resumable / partial:
captain-memo migrate-from-claude-mem --limit 1000        # process first 1000 rows then stop
captain-memo migrate-from-claude-mem --from-id 12000     # resume from observation/summary id
captain-memo migrate-from-claude-mem --db /custom/path/claude-mem.db
```

### Flags

| Flag | Default | Meaning |
|---|---|---|
| `--dry-run` | off | Walk the source DB, transform every row, but never write to the meta DB or vector store. Reports the same counts a real run would. |
| `--limit N` | unlimited | Cap the number of new rows processed this run. Already-migrated rows still count as `skipped`, not `migrated`. |
| `--from-id N` | `0` | Only consider source rows with `id >= N`. Useful for sharding very large migrations. |
| `--project ID` | `$CAPTAIN_MEMO_PROJECT_ID` or `default` | Project namespace for the migrated corpus. |
| `--db PATH` | `~/.claude-mem/claude-mem.db` | Override the source database path. |
| `--keep-original` | always on | Documented for clarity — Captain Memo never deletes the source DB. |

### Safety contract

- `~/.claude-mem/claude-mem.db` is opened with `readonly: true` and never
  written to or deleted.
- Migration is **idempotent**: a `migration_progress` table inside
  `~/.captain-memo/meta.sqlite3` tracks every `(source_kind, source_id)` pair
  processed. Re-running the command picks up only new rows; previously
  migrated rows show up as `skipped`.
- Re-running with `--dry-run` always reports the count of rows that *would*
  be migrated — it does not write progress, so it remains a true preview.
- claude-mem continues running side by side for the dual-running phase
  You can keep both installed indefinitely.

### Rollback

```bash
# Drop the captain-memo data directory (vector + meta DB + queues):
rm -rf ~/.captain-memo

# Reinstall:
captain-memo install
```

claude-mem keeps working independently — its database, vector store, and
hooks are completely untouched by Captain Memo.

### What gets migrated

| Source table | Destination | Notes |
|---|---|---|
| `observations` | One `Document` per row, channel `observation` | One bundled chunk per row (title, narrative and facts together). Empty rows are marked done and skipped. |
| `session_summaries` | One `Document` per row, channel `observation` | One chunk per summary, with the non-empty fields among `request`, `investigated`, `learned`, `completed`, `next_steps`, `notes` under headers. |
| `sdk_sessions` / `user_prompts` / `pending_messages` | not migrated | Session/prompt logs are session-bound and not useful as cross-session memory. |

Each migrated chunk carries `metadata.migrated_from = "claude-mem"` plus the
original `observation_id` / `summary_id` for traceability.

