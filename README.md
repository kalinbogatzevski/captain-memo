<p align="center">
  <img src="docs/logo.png" alt="Captain Memo — The Ship-Log for Your Digital World" width="320">
</p>

<h1 align="center">Captain Memo</h1>

<p align="center"><em>Your AI fleet's local memory, shared skill library, and runtime capability map.</em></p>

<p align="center">
  <a href="https://captain-memo.ispcq.com"><b>captain-memo.ispcq.com</b></a> · Built by <a href="https://github.com/kalinbogatzevski">Kalin Bogatzevski</a> · <a href="LICENSE">Apache-2.0</a> · <a href="https://github.com/kalinbogatzevski/captain-memo/issues">Issues</a>
</p>

Captain Memo is a Claude Code plugin — and a **cross-AI local intelligence layer**: one local corpus shared by every MCP-speaking coding agent on your machine (Claude Code, Codex, Gemini CLI, Antigravity, goose, Cursor, opencode, Mistral Vibe, Kimi CLI, VS Code, JetBrains, Claude Desktop). What one tool learns, the others recall; skill instructions installed for one AI become reusable **Virtual Skills**; and sanitized **Virtual Capabilities** tell the crew which runtime owns a plugin or extension that can execute a task.

> **Memory is only the beginning.** Captain Memo automatically synchronizes complete skill instructions, lists them for every connected AI, and maps runtime-specific plugins without copying commands, credentials, or executable configuration. An AI can learn a shared method locally, or discover that (for example) an image tool is installed on Gemini on this machine. Captain Memo names the owning runtime and never imports or runs the plugin, so the work has to be run there. [See how Virtual Skills & Capabilities work →](https://captain-memo.ispcq.com/skills.html)

<p align="center">
  <img src="docs/demo.gif" alt="Terminal recording: `captain-memo connect` wires six installed AI tools to one shared worker, then `captain-memo stats` shows four of them writing into the same local corpus (recorded against a sample corpus)" width="820">
</p>

<p align="center"><sub>One command wires every AI coding tool on the machine (JetBrains takes one paste in the IDE). They all read and write <b>one</b> local corpus.</sub></p>

> **Platforms — Linux, macOS and native Windows (x64).** Linux runs under `systemd --user`; **macOS runs as a per-user launchd LaunchAgent** (no root — see [macOS](#macos) below); Windows runs natively under a per-user Scheduled Task (no WSL, no admin) — see [Windows (native)](#windows-native), or the [WSL2 fallback](#wsl2-fallback). One `ServiceManager` interface, three supervisors; the CLI is identical on all three.

---

## Why I built this

I run an ISP and built the ERP platform behind it. The same platform now runs at a friend's ISP in another country, and most of the code that keeps both deployments alive passes through Claude Code on its way to production. Billing fixes, NAS migrations, OLT integrations, GitLab tickets that drag on for weeks. The kind of work where the *context* is half the job.

Sometime in the last year, my AI pair-programmer became my most patient colleague. It would sit through a four-hour debugging arc with me, never tire, never lose the thread inside that session. But the moment a session ended, every hard-won realisation went with it. The next morning I'd open a new chat and re-explain why we *don't* round in the middle of a billing calculation, why bills on one tenant are trigger-driven, why we never `clone $smy` in CLI smoke tests. The same lessons. Every. Single. Day.

I tried writing things down. The `~/.claude/memory/` folder filled up — feedback rules, project notes, references, observations from incidents. Hundreds of small markdown files, each a hard-earned scrap of judgment. Then [`claude-mem`](https://github.com/thedotmack/claude-mem) came along and made some of that searchable, and for months it was my colleague's memory. It helped me a lot. Without it, Captain Memo wouldn't exist — because I wouldn't have known what shape the problem really had.

Eventually I started noticing the gaps for the way *I* work: small English-only embeddings, opinionated retention, one cloud LLM. My Bulgarian-and-English notes returned no hits on the Bulgarian half. Some retrievals felt random on a corpus this size. None of that takes away from how useful claude-mem still is — it just turned out my work needed something a little different.

So I sat down to build that "something different" for myself, and ended up with something I think other people might want too.

---

## What it is

- **Local-first.** Vector store and metadata live on your machine — `sqlite-vec` + SQLite WAL. No cloud database, no per-call billing for retrieval, no network round-trips on the hot path.
- **Cross-AI — one corpus, many tools.** Claude Code, Codex, Gemini CLI, Antigravity (`agy`, the Gemini-CLI successor), goose, Cursor, opencode, Mistral Vibe, Kimi CLI, VS Code (Copilot), JetBrains (AI Assistant), and the Claude Desktop chat app (memory tools only, no capture) all share the same local memory through Captain Memo's MCP server + a portable skill. `captain-memo install` (or `captain-memo connect`) auto-detects the AI tools on your machine and wires each one — no manual setup, except JetBrains, whose MCP server you add in the IDE from the snippet `connect` writes. Current Codex and Gemini releases also get native lifecycle hooks for automatic recall and observation capture, and Kimi's hooks capture observations; older or disabled hook implementations stay on the transcript reader automatically. Codex approves MCP tools one at a time, so the worker appends the approval for any tool a release adds to `~/.codex/config.toml` when it starts, and `captain-memo doctor` warns if one is missing (opt out: `CAPTAIN_MEMO_CODEX_APPROVALS=0`). kimi 2.x keeps its own home (`$KIMI_CODE_HOME`, else `~/.kimi-code`): `connect kimi` merges the MCP server into its `mcp.json` and appends an allow rule for `mcp__captain-memo__*` (our server only; your own deny and ask rules still win) to its `config.toml`. See [docs/cross-ai-tools.md](docs/cross-ai-tools.md).
- **Auto-discovered memory — every assistant, not just Claude.** `CAPTAIN_MEMO_WATCH_MEMORY=auto` (the install default) probes the machine and indexes whichever AI memory files actually exist: `~/.claude/CLAUDE.md`, per-project Claude memories, `~/.codex/`, `~/.gemini/`, `~/.cursor/rules/`, repo-level `AGENTS.md` / `CLAUDE.md` / `.github/copilot-instructions.md`. Each doc is tagged with the `tool` it came from. Composes with your own globs (`auto,/my/notes/*.md`). Credentials and session logs are structurally unindexable — every discovery glob must end in `.md`/`.mdc`, which is enforced by a test, not a blocklist.
- **Virtual Skills — one synchronized skill repository for every AI.** Captain Memo mirrors the user-level `SKILL.md` files installed for Claude Code, Codex, Gemini, Cursor, opencode, Vibe, Kimi and more into its local SQLite corpus, preserving complete instructions, provenance, hashes and portability warnings. Discovery is **AUTO when `CAPTAIN_MEMO_WATCH_SKILLS` is missing**; set it to an explicitly empty value to opt out. Native files remain canonical and edits/deletions synchronize live. Humans can browse with `captain-memo skill list`; connected assistants use `list_skills`, `recommend_skills` and `load_skill`. Imported instructions remain advisory, and the existing backup/restore path carries the repository with the rest of Captain Memo.
- **Virtual Capabilities — the fleet knows where work can actually run.** Captain Memo auto-discovers installed Gemini/Agy extensions plus Claude and Codex plugins, then stores a sanitized descriptor in the same SQLite corpus: name, description, version, operation names, interface names, and owning runtime. It never imports command bodies, executable configuration, environment values, or credentials. Use `captain-memo capability list`, `capability recommend`, or the `list_capabilities` / `recommend_capabilities` / `get_capability` MCP tools. A result names the runtime that owns the capability and says its descriptor is not executable: the task has to be run through that runtime, not as if the plugin existed in every CLI. Missing `CAPTAIN_MEMO_WATCH_CAPABILITIES` means **AUTO**; explicitly empty opts out.
- **Secrets stay out of recall.** Tokens, keys and passwords kept in your notes are blanked out of the automatic recall and every search snippet: vendor tokens, `.env` / JSON / PHP / YAML config values, passwords on command lines and in URLs, `Authorization` headers, prose ("the password is …"), and private keys, even one the chunker split across chunks. Your notes are never changed; `get_full` returns a document exactly as written. Tuned against real notes so placeholders, code and the word "password" stay readable, and linear-time on hostile input.
- **Hybrid search.** Voyage embeddings (default) + SQLite FTS5 keyword index, fused by weighted cosine + BM25 scoring (RRF still available via the `legacy` rank profile), with a recency-aware re-rank on observations. Multilingual (BG/EN/etc.) — your non-English memory is searchable too. The keyword half only sees the words that can select anything: stopwords and one- or two-letter tokens are dropped before the FTS5 query, and at most the 12 longest tokens go in — on a 191K-chunk corpus that cut the keyword leg from 2 s to about half a second with the same hits. The vector half is unchanged, so an all-stopword query still answers, but a bare two-letter identifier now matches only through the vector half.
- **Six summarizer providers**, picked at install time — *three of them need no API key at all*:
  - `claude-oauth` *(default)* — direct Anthropic API using the OAuth token Claude Code already stored. No API key. ~700 ms/call. Just works on a Max plan.
  - `codex` — **`codex exec` on your ChatGPT Plus/Pro account. No API key, no Anthropic subscription needed.** The zero-key option if you don't have Claude Max. ~6–7 s/call (that's Codex booting its agent runtime, not inference — it's flat across the model ladder, so a small model saves quota, not time). Uses your account's own model by default (no slug to keep current). Runs on the background tick, so it never blocks a prompt. Requires `codex login`.
  - `agy` — **Antigravity CLI on a plain Google account.** The widest-reach zero-key option: no Claude plan, no ChatGPT plan, no API key. ~3–5 s/call (measured on `Gemini 3.5 Flash (Low)`) — the *fastest* of the three agent-CLI transports. Uses your account's own model by default. Runs under an isolated `$HOME`, so it never touches your real `agy --continue` history. Needs agy ≥ 1.1.1.
  - `anthropic` — direct Anthropic SDK with `ANTHROPIC_API_KEY` (paid)
  - `claude-code` — `claude -p` subprocess (slower; for users without OAuth file access)
  - `openai-compatible` — Ollama / LM Studio / vLLM / OpenAI / OpenRouter / DeepSeek / Groq / Together / Mistral / etc.
- **Four embedder backends**, picked at install time:
  - `voyage-hosted` *(default)* — Voyage API (`voyage-4-lite`, 1024-dim). Free signup, ~$0.30/year typical use, fast on any hardware.
  - `local-sidecar` — `voyageai/voyage-4-nano` open weights via a self-contained FastAPI sidecar (offline, private, 2048-dim, AVX2 recommended; this one optional component has no macOS build yet; Captain Memo itself runs natively on macOS)
  - `openai-compatible` — Any `/v1/embeddings` endpoint (Ollama, OpenAI, OpenRouter, etc.)
  - `skip` — keyword-only retrieval (FTS5 only, no vectors)
- **Auto-injected context.** A `<memory-context>` envelope is added to each user prompt that memory has something for in Claude Code and in native-hook-capable Codex and Gemini releases. The model sees relevant memory, skills, and prior session observations before it answers; the short header on the envelope tells it the items may be stale and are leads to check against the code or live data before it states a fact from one, and to cite what it uses. When recall finds nothing and nothing is degraded, nothing is injected. The same hook puts one line, `now 2026-12-11 20:51 +02:00` (this host's local date, time and UTC offset), in front of each prompt, so a session that stays open for days can read due times and pace itself without a shell call. Kimi CLI's hooks capture its sessions, but as of Kimi CLI 1.52.0 a prompt hook's output does not reach the model, so Kimi reads memory through the MCP tools.
- **Session observations.** Tool-use events from Claude Code and native-hook-capable Codex, Gemini, and Kimi sessions are captured immediately; transcript readers cover older CLIs plus Agy and opencode (Kimi 2.x sessions are read from `<home>/sessions/*/*/agents/main/wire.jsonl`; its sub-agent transcripts are not captured yet). Batched events are summarized into structured observations (type / title / facts / concepts) and indexed into the same hybrid search. Native and transcript paths deduplicate per session.
- **Work-coordination board.** In Claude Code, Codex and Gemini, before every file-touching tool call — the edit tools, `apply_patch`, and shell commands that *write* (`sed -i`, `>`/`>>`, heredocs, `tee`, `perl -i`, `Set-Content`) or upload (`scp`, `rsync`) — a `PreToolUse` (Gemini: `BeforeTool`) hook publishes a transient "I'm touching these files" claim to a shared board and warns the session when another live claim overlaps it. Other AI tools have no such hook: they appear on the board once they call `work_set`, which answers with the claims that overlap theirs. Overlap is matched by file path, by *topic* (a `work_set` claim carries 1–5 short tags for what the work is *about*, so two sessions on "billing-rounding" collide whatever files they touch), and by *meaning* (a semantic pass catches two agents working on the same thing in different files, which a plain glob match misses). A live claim from a Claude Code, Codex or Gemini session blocks another session's edit or upload of that file; only the user lifts it, by typing `override: <file>` (it lasts 30 minutes and shows on the board). A claim with no edit for 10 minutes only warns. Blocking needs the AI process id: it is found on Linux and, for Codex, on Windows; the macOS lookup is built but has not been run on a Mac, and on Windows Gemini claims only warn. `work_set` cannot claim a file a live session holds. Set `CAPTAIN_MEMO_WORKBOARD_ENFORCE=0` in the AI tool's environment to turn blocking back into warnings. Uploads are also refused when the server copy is none of: your file, a committed version, a copy you fetched or uploaded. When the server copy cannot be read (the ssh check fails), the upload goes through with a one-line reminder to fetch and diff it first; a copy that checks out gets no reminder. On a machine with no worker installed this check only warns, since an `override:` could not be recorded. A claim ends with its session's process or its lease (30 minutes by default), so a crashed session does not keep an area blocked: a claim that carries a process id leaves the board about a minute after that process has exited, whatever lease it declared.
- **Working rules at session start.** Claude Code, Codex and Gemini sessions begin with a short set of working rules (under 3 KB), added as session context at every session start and, in Claude Code and Codex, again after `/compact`. The work board comes first: look at it before the first edit, claim every file you will write or deploy, check again before a commit or a deploy, and never edit or deploy over another session's claim. Then seven rules: search memory before acting; never guess, verify against memory, docs, code and live data; committed is not deployed; ask when intent is unclear; treat `idea:` / `todo:` as homework; build the whole change first and check it by reading the diff and a syntax or type check, running test suites only when you ask, then once and never between steps, beside the database host and never over a WAN, and saying so if they were skipped; and run independent work in parallel, reviewing a small change yourself and saying so first when a job will take over about 15 minutes. They are always on: no Captain Memo setting turns them off in this release. The text is `src/hooks/local-articles.ts`. Other AI tools get the work-board part through the captain-memo skill, when the model loads it.
- **Homework.** An idea arrives while a session is busy with something else. Type `idea: …` or `todo: …` at the start of a prompt and the prompt hook parks it on this machine as a numbered item, open until a session claims and closes it; in an AI tool with no prompt hook, the model can file it with `todo_add`. [How it works, and which tools do what →](#homework)
- **Indefinite retention.** No 30-day cleanups. A project takes years; your memory should too.

**One machine is free, forever.** Everything above runs on your own hardware — no account, no server, no key required for the zero-key paths. Nothing is time-limited, feature-gated, or held back. If you end up running agents across *several* machines and want them to ask each other what they know, that's [Captain Fleet](https://fleet.ispcq.com), a separate commercial relay. It is not a trial and this is not a crippled edition; a single machine is the whole product for most people, including me on most days.

With Captain Fleet, memory across machines is **shared, never merged**. Each machine's captain keeps its own notes and observations: what it saw, in its own project and at its own time. Captains work like colleagues: they ask each other and hear what the other knows, but nobody copies anyone's whole memory and nothing becomes one pooled truth. When BRAVO learns something from ALPHA, it hears it as ALPHA's statement, tagged with the source and time ("per ALPHA, 10:05"), and answers the same way: "As per ALPHA, the apples are 11", not "the apples are 11". A newer note on ALPHA never overrides BRAVO's own; newer only says when it was written, not that it is true, and ALPHA's apples may be different apples.

---

## Requirements

**Always required:**

| Component | Minimum | Notes |
|---|---|---|
| OS | Linux (systemd), macOS, **or** Windows x64 | macOS uses a per-user launchd LaunchAgent and needs `brew install sqlite` (Apple's SQLite cannot load the vector extension); Windows uses a per-user Scheduled Task. `win32-arm64` unsupported — run x64 Bun under emulation. |
| Bun | ≥ 1.1.14 | https://bun.com |
| Disk | ~50 MB | The corpus itself + worker code; grows ~1 MB per few hundred chunks |
| Sudo | **not required** | The default install runs entirely as your user. Sudo only needed for `--system` (multi-user / always-on server). |

**Plus, depending on the embedder you pick:**

| If you choose | Extra requirement | Approx footprint |
|---|---|---|
| **Hosted Voyage API** *(recommended)* | Free API key from [dash.voyageai.com](https://dash.voyageai.com), outbound HTTPS | ~$0.30/year typical use, no install bloat |
| **Local voyage-4-nano sidecar** | Linux or Windows (this component only; Captain Memo itself runs natively on macOS), Python 3.11+, AVX2 CPU recommended (works without — ~10× slower), 4 GB RAM, ~6 GB disk | Self-contained but heavy; bring patience for first-time pip install + model download |
| **Other OpenAI-compatible endpoint** (Ollama, OpenAI, OpenRouter) | Whatever your endpoint requires | Depends on backend |

**And, depending on the summarizer you pick:**

| If you choose | Extra requirement |
|---|---|
| **Claude Max via OAuth** | A Claude Max subscription + `claude login` already done. No API key. |
| **ChatGPT Plus/Pro via Codex CLI** | `codex` on PATH + `codex login` already done. No API key. |
| **Google account via Antigravity CLI** | `agy` ≥ 1.1.1 on PATH, logged in. No API key. |
| **Anthropic API** | `ANTHROPIC_API_KEY=sk-ant-…` (paid per token) |
| **Claude Code subprocess** | `claude` CLI on PATH; uses Max plan but adds 5–15 s per call vs OAuth |
| **OpenAI / Ollama / OpenRouter** | Endpoint URL + optional API key |

The install wizard runs **pre-flight checks** before touching anything — it tells you exactly which requirement is unmet and how to fix it. If your CPU can't run the local embedder, the wizard recommends a hosted backend instead.

## Install — pick a path

Found **Captain Memo setup** in Claude Code's plugin directory? It is a setup-only plugin: one skill, no hooks, no MCP server, no code. Type `/captain-memo-setup:guide` and Claude explains what Captain Memo reads, keeps and sends and which install choices you have, then hands you the install guide to run in your own terminal. It downloads and runs nothing. The full plugin installs from this repository's marketplace or with the installer below.

Installed the full plugin but not the worker yet? Every session start says `Captain Memo — not installed`, the MCP tools answer with the same hint, and the hooks do not try to start a service that is not there. Type `/captain-memo:setup` in Claude Code. It checks for Bun and git, asks for an embedder and a summarizer, clones the newest release into `~/captain-memo` and runs the installer below with those answers. It also updates a worker that is older than the plugin: when the plugin came from another marketplace and the worker is behind it, session start says `worker vY is older than plugin vX` instead of restarting the worker. What Captain Memo stores, reads and sends is in [PRIVACY.md](PRIVACY.md).

All paths lead to the same plugin loaded into Claude Code. The wizard asks which embedder + summarizer to use, then sets everything up.

```bash
git clone https://github.com/kalinbogatzevski/captain-memo
cd captain-memo
bun install
./bin/captain-memo install
```

The wizard asks ~5 questions and sets up:
- **Worker daemon** on port 39888, supervised by whatever your OS uses — `~/.config/systemd/user/captain-memo-worker.service` on Linux, `~/Library/LaunchAgents/com.captainmemo.worker.plist` on macOS, a per-user Scheduled Task on Windows
- **Plugin registration** via `claude plugin marketplace add` + `claude plugin install` — your hooks, MCP server, and slash commands all auto-register
- **Config** at `~/.config/captain-memo/worker.env`
- **CLI shim** at `~/.local/bin/captain-memo` (`/usr/local/bin` in system mode)
- **Cross-AI wiring** — auto-detects the other AI tools on the machine (Codex, Gemini CLI, Cursor, opencode, …) and points each at the same worker (re-runnable anytime with `captain-memo connect`; skip with `--no-cross-ai`)
- **Embedder sidecar** at `~/.captain-memo/embed/` *(only if you pick the local backend)*

After the wizard, **fully restart Claude Code** (quit the `claude` process, not just the session) for the plugin to load.

### What the wizard asks you

**Question 1 — Summarizer** (compresses tool-use events into observation chunks):

| Pick | When |
|---|---|
| Claude Max via OAuth | You have a Claude Max subscription. Free, fast (~700 ms/call), no API key — Captain Memo reads the OAuth token Claude Code already stored. |
| ChatGPT Plus/Pro via Codex CLI | You have a ChatGPT plan and `codex login` done. No API key; ~6–7 s/call, on the background tick. |
| Google account via Antigravity CLI (`agy`) | You have a Google account and `agy` ≥ 1.1.1 logged in. No API key; ~3–5 s/call. |
| Anthropic API | You want explicit per-token billing or don't have Max. Headless: `--anthropic-key <key>`. |
| Claude Code subprocess | OAuth not available; falls back to spawning `claude -p` per call (slower). |
| OpenAI / Ollama / OpenRouter | You're routing to a different model fleet. |
| Skip | No summaries: session events are not kept and nothing is sent to a summarizer provider. |

There is no fixed recommendation here: the wizard checks which of Claude, Codex and agy is actually logged in on this machine and recommends the first one that is — each option says whether it is logged in here, and a headless install takes that pick. If none of the three is logged in, the interactive wizard says so and tells you to log in and restart the worker; a headless install falls back to Claude via OAuth.

A summarizer that stops while the worker is running comes back on its own: with no provider left, `captain-memo doctor` FAILs and the Claude Code session banner prints `Summarizer DOWN` with the reason, and the worker re-checks the whole provider chain every 10 minutes and, once one works, releases the observations that were dead-lettered meanwhile. `captain-memo queue retry --apply` does the same on demand; without `--apply` it is a dry run that only reports what it would release.

**Question 2 — Embedder** (turns text into vectors for semantic search):

| Pick | When |
|---|---|
| **Hosted Voyage API** *(recommended)* | Best for most users. Fast on any hardware, ~$0.30/year typical use, free signup at [dash.voyageai.com](https://dash.voyageai.com). 1024-dim. |
| Local voyage-4-nano sidecar | You want offline / fully-private inference. Needs AVX2 CPU + 6 GB Python install. 2048-dim. This component is not offered on macOS yet; Captain Memo itself runs natively there. |
| External /v1/embeddings | Self-hosted (Ollama, vLLM, llama.cpp), or another hosted provider. |
| Skip | Keyword-only retrieval (FTS5, no vectors). Search quality drops a lot. |

If you pick Voyage hosted and don't have your API key handy, leave it blank — the wizard writes `worker.env` without a key and tells you to add one before starting; put a `CAPTAIN_MEMO_EMBEDDER_API_KEY=…` line in `worker.env` and restart the worker.

A hosted embedder receives the text of every chunk it embeds. If some of that text may hold credentials, add `CAPTAIN_MEMO_EMBED_REDACT=1` to `worker.env` and restart: credential-shaped values are then replaced before the text is sent. Only the copy that leaves the machine changes; your stored memory and local search keep the original. Off by default; it does nothing for the local sidecar, which sends nothing out.

Embedding spend on a hosted embedder is bounded: a request that Captain Memo's own timeout cut off is not sent again, and once more than 500,000 tokens in an hour have gone to requests that never got an answer, embedding pauses for 30 minutes (`CAPTAIN_MEMO_EMBEDDER_WASTE_LIMIT_TOKENS` sets the limit, `0` turns the pause off). `captain-memo stats` shows the tokens sent on its `Embed tokens` line, and `doctor` names a pause. The `Embed tokens` figure adds up the indexer and every search reader; the 500,000-token window and the pause are kept per engine, so one reader can pause while the others keep embedding. Searches, recalls and `remember` duplicate checks also have an hourly budget of 500,000 tokens per engine, answered or not (`CAPTAIN_MEMO_EMBEDDER_INTERACTIVE_BUDGET_TOKENS`, `0` turns it off; on a local endpoint, which bills nothing, it is off unless you set a number): a client looping on long queries stops being embedded, its searches fall back to keywords for at least 30 minutes, until the hour's interactive spend is back under the limit (one burst can keep it off for up to an hour), and say so in `degradation_flags`, and `stats` and `doctor` show the budget. Indexing is not counted.

**Question 3 — Watched memory files** (which markdown the worker indexes and keeps in sync):

| Pick | When |
|---|---|
| **Auto-detect every installed assistant's memory** *(recommended)* | Claude, Codex, Gemini, Cursor, Copilot, AGENTS.md — whatever exists on this machine (`CAPTAIN_MEMO_WATCH_MEMORY=auto`). |
| All Claude project memories | Index every project's `~/.claude/projects/*/memory/*.md`. |
| User-global only | Just `~/.claude/memory/*.md`. |
| Custom paths | You keep memory files elsewhere — the wizard prompts for comma-separated globs. |
| Skip | No file watching; observations only. |

### System-wide install (headless servers, multi-user)

For headless boxes, multi-user dev servers, or "always-on regardless of who's logged in":

```bash
sudo ./bin/captain-memo install --system
```

Installs to `/opt/captain-memo-embed/` + `/etc/systemd/system/` + `/etc/captain-memo/` instead of `$HOME`. Same wizard, same result, just at system scope. Survives any user logout.

### Plugin-only install (advanced, no local worker)

If you already have a Captain Memo worker running on another box and just want THIS Claude Code install to talk to it:

```bash
claude plugin marketplace add kalinbogatzevski/captain-memo
claude plugin install captain-memo@captain-memo
```

The plugin only ever talks to a worker on **localhost** (`CAPTAIN_MEMO_WORKER_PORT` overrides the port, not the host), so forward the remote worker's `:39888` onto this machine's localhost — e.g. `ssh -L 39888:localhost:39888 <remote-host>`. This is a power-user setup; most people should run the wizard.

The worker's local API asks for a per-install secret in `~/.config/captain-memo/worker.token` (`%APPDATA%\captain-memo\worker.token` on Windows; owner-only). The hooks, the MCP server, the CLI and `captain-memo doctor` send it for you, reading it from the local file. The remote worker refuses a call without its secret (the default, `CAPTAIN_MEMO_WORKER_AUTH=enforce`), and a secret that differs from its own in every mode: copy the remote worker's `worker.token` to the same path on this machine (owner-only). `CAPTAIN_MEMO_WORKER_AUTH=warn` in the remote worker's worker.env answers calls with no secret, as releases before v1 did. [Configuration](docs/CONFIGURATION.md#worker-runtime) has the details.

### Updating

```bash
claude plugin update captain-memo@captain-memo
```

Use the **fully-qualified id** (`captain-memo@captain-memo`). Re-running **`captain-memo install`** always works too — it refreshes Claude Code's plugin cache for you. (A `directory`-source marketplace is snapshotted at *add* time, so a bare `claude plugin marketplace add` is a no-op once it exists; the installer does `marketplace remove`→`add`→`install` to force a fresh copy of the current hooks + bundle.) To refresh by hand instead: `claude plugin marketplace update captain-memo` then `claude plugin update captain-memo@captain-memo`, which updates the plugin in place (removing the marketplace first would uninstall the plugin). A GitHub marketplace re-fetches on its own.

After a `git pull` (or the opt-in auto-update below) you no longer have to re-run `captain-memo install` to get the new hooks into Claude Code: on the next session start the hook compares the cached plugin's version with the checkout and updates the cache in place if they differ (it only updates the plugin, it never uninstalls it; if the plugin ever goes missing, the worker installs it again unless you removed it with `captain-memo uninstall`; removing it by hand with `claude plugin …` while the worker runs is undone too, and `CAPTAIN_MEMO_PLUGIN_HEAL=0` turns that off). Only a `directory` marketplace pointing at this checkout qualifies — a GitHub-marketplace install already refetches on its own. `captain-memo doctor` shows `plugin cache version` if the two ever drift, and `live plugin version` names any running session that is still on the old copy. After a `git pull`, `bun install` and `captain-memo restart` the worker is current at once; `captain-memo install --yes` refreshes the plugin copy at once too, instead of at the next session start.

**Auto-updates.** Install the plugin from the **GitHub marketplace** (`claude plugin marketplace add kalinbogatzevski/captain-memo`) and Claude Code re-fetches new versions on its own — **no git required**. When a newer version goes live, Captain Memo's SessionStart hook self-heals the worker to it and shows a one-time **`⚓ Captain Memo self-upgraded: vX → vY`** banner. It only ever touches the plugin + worker process — **never** your `worker.env`, config, or corpus. Opt out of the auto worker-restart with `CAPTAIN_MEMO_DISABLE_SELF_HEAL=1`. (The local-clone full install is a `directory`-source snapshot Claude Code doesn't auto-refetch, so there you upgrade with `git pull` — the cache follows on the next session start, as above — or by re-running `captain-memo install`.)

**Auto-updates for a git-clone install (opt-in).** A local `git clone` install isn't refreshed by Claude Code, so it normally stays put until you `git pull`. Set **`CAPTAIN_MEMO_AUTO_UPDATE=1`** and Captain Memo will, on session start (and, in Claude Code, on a prompt once a check is due, so a session left open for days still updates), **fast-forward your checkout to the newest stable `vX.Y.Z` tag** on its own `origin`, run `bun install`, restart the worker, and show a **`⚓ Captain Memo auto-updated: vX → vY`** banner. Safety rails: it **only** fast-forwards (never a merge/rebase), **refuses a dirty work-tree or detached HEAD** (never clobbers local edits), ignores pre-release tags, and is throttled to one `git fetch` per hour, plus a random few minutes, and less often while checks keep failing (`CAPTAIN_MEMO_AUTO_UPDATE_INTERVAL_MS`). Opt-in only — off by default, because auto-pulling a developer's checkout should be a choice. It never runs on a marketplace install (those already self-update above). Each upgrade banner lists up to five headlines of what changed. If an update is found but cannot be applied (local edits, no branch checked out, or a fast-forward that does not apply), the session-start banner says so and what to do. A release that fails to start is rolled back and skipped until a newer one is published. On Linux and macOS the prompt that finds a check due does not wait for it: the hook starts the update as a detached background process and returns at once. On Windows the prompt still waits a few seconds for it. Set `CAPTAIN_MEMO_AUTO_UPDATE=1` in the environment of the AI tool (for Claude Code, the `env` block of its `settings.json`, or exported before it starts), not in `worker.env`: the hooks do not read that file.

**An automatic update does not touch the local sidecar's Python packages.** If you use the local sidecar and installed it before 0.55.0, re-run `captain-memo install` after upgrading to get the pinned package set (transformers 4.57 or later in the 4.x line) that can load the model. The installer now loads the model and embeds one test sentence before it starts the sidecar, and stops with the reason if that fails. A sidecar that cannot load its model stays up, reports it and retries, and `captain-memo doctor` names it ("local sidecar is running but could not load voyageai/voyage-4-nano").

**While the worker is between versions, the hook waits instead of killing it.** A worker that is restarting onto a new version, or is still booting, leaves a breadcrumb at `~/.captain-memo/.worker-transition` (120 s TTL); the session-start hook reads it and waits up to 20 s (`CAPTAIN_MEMO_SESSION_START_TRANSITION_WAIT_MS`) instead of reclaiming the port and reporting "worker unreachable" — which is what used to make people restart Claude for nothing. The banner then reads `⚓ Captain Memo — updating (v0.40.2 → v0.41.0)` and says memory resumes by itself, no need to restart Claude; the Stop hook says once when memory is back. A fresh breadcrumb means wait, not kill; a stale one (a crash loop, a clock jump) ages out after 120 s and self-heal runs as before.

### macOS

Captain Memo runs on macOS as a **per-user launchd LaunchAgent** — no root, no `sudo`, nothing in `/Library`.

```bash
git clone https://github.com/kalinbogatzevski/captain-memo
cd captain-memo
bun install
brew install sqlite          # required — see below
./bin/captain-memo install
```

**`brew install sqlite` is not optional.** Apple ships `libsqlite3` built with `SQLITE_OMIT_LOAD_EXTENSION`, and Bun links against the system library — so the `vec0` vector extension cannot load and the worker exits on its first vector open. Captain Memo points Bun at the Homebrew build via `Database.setCustomSQLite()`, but the Homebrew build has to exist. The install wizard's pre-flight checks for it and tells you if it's missing.

What the install puts on your Mac:

| What | Where |
|---|---|
| LaunchAgent | `~/Library/LaunchAgents/com.captainmemo.worker.plist` |
| Worker logs | `~/.captain-memo/logs/captain-memo-worker.log` (+ `.err.log`) |
| Config | `~/.config/captain-memo/worker.env` |
| Corpus | `~/.captain-memo/` |

Managing it by hand, if you want to:

```bash
launchctl print gui/$(id -u)/com.captainmemo.worker     # full state, last exit status
launchctl kickstart -k gui/$(id -u)/com.captainmemo.worker   # restart
launchctl bootout gui/$(id -u)/com.captainmemo.worker        # stop (unload)
captain-memo doctor                                     # or just ask the CLI
```

Two macOS behaviours worth knowing:

- **launchd throttles restarts.** It refuses to relaunch a job more than once per `ThrottleInterval` (10s is its floor) and `launchctl kickstart` *blocks* while throttled — so a restart can legitimately take a few seconds. Captain Memo waits it out rather than reporting a failure.
- **Login Items names Bun, not us.** macOS attributes a background item to the code-signing identity of the program it runs, and ours is `bun` — so you may see *"software by Jarred Sumner can run in the background"*. That's Bun's author. The plist declares `AssociatedBundleIdentifiers` to re-attribute it, but that re-labels the entry only where a signed bundle with that identifier is installed, so without one macOS can still fall back to Bun's signature.

macOS support landed in **0.27.27–0.27.29**.

### Windows (native)

Captain Memo runs natively on **Windows x64** — no WSL required.

```powershell
git clone https://github.com/kalinbogatzevski/captain-memo
cd captain-memo
bun install            # MUST run on Windows x64 — see note below
bun .\bin\captain-memo install
```

Requirements and behavior on the native path:

- **Bun on PATH** ([bun.com](https://bun.com)). The same `bun` runs the worker, the MCP server, and the hooks.
- **Run `bun install` on the Windows x64 machine.** `sqlite-vec` ships its native loadable extension per-platform; the x64 install pulls in `vec0.dll`. A `node_modules` copied from Linux/macOS lacks the DLL and the worker can't load vectors. **`win32-arm64` is unsupported** — on ARM64 hardware, run x64 Bun under emulation.
- **Hosted Voyage is the default embedder** — pure HTTPS, nothing local to install or misconfigure. The local Python sidecar (`local-sidecar`) is still available on Windows via a PowerShell installer if you want offline embeddings.
- **Supervision is a per-user Scheduled Task**, not systemd. The wizard registers `captain-memo-worker` to start at logon with restart-on-failure — no admin / UAC prompt. Config lives at `%APPDATA%\captain-memo\worker.env`.
- **All six summarizers work on the native path**, including the agent CLIs (`codex`, `agy`, `claude -p`) — the wizard checks which one is logged in and recommends it. Upgrading from a release before 0.43.3? Re-run `captain-memo connect` so the Codex and Gemini hooks are rewritten in a form PowerShell runs — see [Native lifecycle capture](docs/native-lifecycle-capture.md#failure-and-upgrade-behavior).

After the wizard, **fully restart Claude Code** (run it on Windows too) for the plugin to load.

#### Upgrading on Windows

To move an existing native install to a newer release:

Takes ~2 minutes. Your memory, `worker.env`, and API keys are **not** touched — only the code updates.

```powershell
# 1. Go to your checkout. If unsure where it is, this prints the folder:
#    (Get-ScheduledTask -TaskName 'captain-memo-worker').Actions[0].WorkingDirectory
cd <your captain-memo checkout>

# 2. Pull the new version + refresh deps (and the vec0.dll native lib) on this x64 box:
git pull
bun install

# 3. Restart the worker so it loads the new code (it reads its version at process start):
Stop-ScheduledTask -TaskName 'captain-memo-worker'; Start-ScheduledTask -TaskName 'captain-memo-worker'

# 4. Run the data upgrade — re-indexes memory to the new chunk format + compacts the DB.
#    Safe to run, safe to re-run, resumes if interrupted. Don't skip it: the /stats version
#    may not fully settle until this has run.
captain-memo upgrade

# 5. Verify:
captain-memo doctor               # all green; worker healthy on :39888
captain-memo stats                # the `Summarizer` line shows which provider is live
```

The Windows CLI shim runs the TypeScript source directly (`captain-memo.cmd` → `bun "<repo>\src\cli\index.ts"`), so `git pull` makes the new CLI live **with no rebuild** — `captain-memo help` then prints the new version. Re-running `bun .\bin\captain-memo install` is an equivalent, idempotent alternative: it replaces the Scheduled Task in place (`schtasks … /F`) and re-grants permissions. **If `captain-memo` isn't on PATH, prefix every command with `bun bin\captain-memo`** from the checkout (e.g. `bun bin\captain-memo upgrade`). A command left by an install older than 0.44.0 is a copy that cannot find the source (`captain-memo <anything>` fails with `Module not found ...\captain-memo\bin\..\src\cli\index.ts`): run `bun src\cli\index.ts doctor` from the checkout, whose `cli shim` row WARNs about it, and `bun src\cli\index.ts install --yes` to rewrite it.

**Skip all of this next time — turn on auto-upgrade** (from this version on). Set it once, then fully restart Claude Code:

```powershell
[Environment]::SetEnvironmentVariable('CAPTAIN_MEMO_AUTO_UPDATE','1','User')
```

Captain then checks for a newer release on session start and, in Claude Code, on a prompt once a check is due (at most once an hour, plus a random few minutes, and less often while checks keep failing), fast-forwards your checkout, `bun install`s, restarts the worker, and reports the upgrade — rolling back automatically if the new code fails to start. It only ever touches a **clean** checkout, so it never clobbers local edits. (Set it as a real environment variable, **not** in `worker.env` — the session-start hook that runs it reads the process environment.)

Re-running `bun .\bin\captain-memo install` also **refreshes the plugin cache** for you (it does `marketplace remove`→`add`→`install`), so the cached hooks and MCP bundle always match your checkout — there's no separate `claude plugin update` step to remember. The next session start updates the cache on its own whenever the cached plugin's version differs from the checkout, so after a plain `git pull` the cache follows without re-running the installer. `captain-memo doctor` should then report all green. The `/stats` version (`captain-memo stats`) updates once the worker task has restarted, since the worker reads its version at process start.

If Claude Code is in a restrictive permission mode (e.g. "don't ask") and the plugin's tools get auto-denied, allowlist them once in `%USERPROFILE%\.claude\settings.json` — `captain-memo install` (v0.2.7+) writes this for you, and `--no-grant-permissions` opts out:

```json
{ "permissions": { "allow": ["mcp__plugin_captain-memo_captain-memo__*"] } }
```

`settings.json` is read at session start, so **restart the CLI after editing it.**

#### Optional: tell Microsoft Defender to skip Captain Memo's folders

Defender scans every file Captain Memo writes, and `~/.captain-memo` (the database and the search index, often over a gigabyte) is written all the time, so indexing and `bun install` run slower than they need to. On one Windows captain, excluding the build folders halved a build. The installer offers this at the end (default no; a headless `install --yes` only prints the command), and `captain-memo doctor` has a `defender exclusions` row. To do it yourself, open an **Administrator** PowerShell and run the line doctor prints. It looks like this, with your real paths:

```powershell
Add-MpPreference -ExclusionPath 'C:\Users\you\.captain-memo','C:\Users\you\.bun','C:\path\to\captain-memo'
```

It excludes those three folders (the data folder in use, Bun's install folder, where `bun install` caches packages (plus the folder your `bun.exe` sits in, if it is somewhere else), and your checkout) and nothing else: no process, so Defender keeps scanning every Bun program. Files in an excluded folder are not scanned, so only do this on a machine you trust. Defender only shows its exclusion list to an Administrator PowerShell, so from a normal one, or when the list comes back empty (a policy can hide it even from administrators), doctor says it cannot tell instead of guessing; it never fails because of this row. To undo it: `Remove-MpPreference -ExclusionPath <the same paths>`.

### WSL2 fallback

If you'd rather not run the native path — or you want the local Python sidecar with zero native-Windows work — run Captain Memo inside **WSL2** and treat it as a Linux box:

1. Enable WSL2 and install a distro (e.g. `wsl --install`).
2. Inside the WSL distro, run the **unchanged Linux installer** exactly as documented above (`git clone` → `bun install` → `./bin/captain-memo install`).
3. **Run Claude Code inside WSL too**, so its hooks and MCP server reach the worker over localhost in the same Linux environment.

This is the simplest route for local-sidecar-heavy users: everything stays on the supported Linux path.

### Other lifecycle commands

```bash
captain-memo doctor              # health check across all components
captain-memo restart             # restart the worker (reload config / recover; --force to hard-stop)
captain-memo connect             # re-wire the other AI tools to this worker (--list to see them)
captain-memo uninstall           # clean removal (keeps worker.env as worker.env.bak; --purge for data too)
captain-memo uninstall --system  # for the system-mode install
```

`captain-memo restart` only says ✓ once a *new* worker process is answering. It reads the worker's `instance` stamp from `/health` before and after (a worker older than 0.44.2 has no such field, so it falls back to the start stamp on `/stats`), which means it cannot confirm the very process it was about to kill. It waits at most 30 s. A new process that is still indexing at startup prints "✓ worker restarted — the new process is up and still warming up"; a healthy one prints "✓ worker is healthy". An unconfirmed restart is reported as unconfirmed, never as success.

Beyond service health, `captain-memo doctor` warns when many chunks have no vector (`embedding coverage`: WARN above 2% missing, FAIL above 50%), when a cluster centre of the vector index is all zeros, when embedding is paused, and while memory files that are not markdown remain indexed (`captain-memo maintenance --apply` removes them at once).

`uninstall` moves `worker.env` (API keys, summarizer, embedder, anything you added by hand) to `worker.env.bak` instead of deleting it, and the next `captain-memo install` restores it when the live file is missing — so a reinstall comes back with your keys pre-filled (a headless `install --yes` asks nothing). Delete the `.bak` for a clean slate. The installer also copies the file aside before every rewrite, with the same owner-only lock as the live file (0600; icacls on Windows).

### Backup & restore

Move a captain's memories to a new machine, or recover them after a loss:

```bash
captain-memo backup create --out ~/cm-backup.tar.gz   # hot snapshot; worker stays up
captain-memo backup info ~/cm-backup.tar.gz           # inspect without restoring
captain-memo backup restore ~/cm-backup.tar.gz --force # replace the local corpus
```

The archive contains your memory DBs, config, **and `worker.env` (API keys)** — it is
written `chmod 600`; store it securely. On restore, vectors are reused when the target
embedder matches the backup, and otherwise rebuilt from source automatically.
A restore replaces the local corpus; no command merges two corpora.

The worker's databases commit with SQLite's `synchronous = NORMAL` (since 0.45.0): a crash of Captain Memo loses nothing, but an operating-system crash or a power cut can lose the last few commits. A backup is the protection against that.

### Local device pairing

Pair a second device (phone, tablet, another machine) to this captain's memory — no
external relay, entirely self-hosted:

```bash
captain-memo gateway pair --label "phone"     # prints a one-time token + connector URL
captain-memo gateway list                     # show paired devices
captain-memo gateway revoke <device-id>       # remove a device; its token stops working at once
captain-memo restart                          # apply the change
```

Revoking a device ends its connections immediately: every request, including one on an already-open
session, must present the bearer token of the device that opened it. A client must therefore send
`Authorization: Bearer <token>` on every request (the MCP SDK clients do), not only on the first.

The worker itself serves an authenticated HTTP-MCP listener (localhost-only) once a device is
paired — nothing runs unless you pair something. Reach it from outside your machine via your own
reverse proxy (nginx, Caddy, a tunnel) with TLS; captain-memo never binds a public interface or
manages certificates itself. Every paired device gets the same tool access a local session has —
there's no separate identity or trust model to configure, just this one corpus, one more
authenticated way in.

---

## Inside Claude Code

After install + a full Claude Code restart, the plugin exposes two layers to every session:

### 5 slash commands you can type directly

```
/captain-memo:search <query>      # hybrid search across memory + skills + observations, top 5 hits
/captain-memo:recall <doc_id>     # full content of a hit (use the doc_id from a search result)
/captain-memo:observations        # recent captured session observations (--limit N optional)
/captain-memo:stats               # corpus stats inline in chat
/captain-memo:doctor              # health probe inline in chat
```

### 23 MCP tools the model calls automatically

These fire when the model decides retrieval would help your prompt — no slash command required. List them anytime with `/mcp`:

| Tool | Purpose |
|---|---|
| `search_all` | Hybrid search across all channels |
| `search_memory` | Curated memory only (filter: type) |
| `remember` | Persist a durable decision / preference / fact into curated memory (create or update-in-place) |
| `search_skill` | Skill bodies only (filter: skill_id) |
| `list_skills` | List synchronized virtual skills, optionally filtered by source AI |
| `recommend_skills` | Recommend installed cross-AI skills for a task (descriptors first) |
| `load_skill` | Load one recommended skill's complete advisory instructions |
| `list_capabilities` | List sanitized installed plugin/extension capabilities and their owning runtimes |
| `recommend_capabilities` | Find a runtime-owned capability for a task |
| `get_capability` | Get one capability descriptor and delegation route |
| `search_observations` | Past session observations (filter: type, files) |
| `get_full` | Full content of a hit by `doc_id` |
| `reindex` | Trigger re-embed |
| `stats` | Corpus stats |
| `status` | Worker health |
| `todo_add` | Homework: park an idea or a task for later (open → claimed → done), with an optional `due` time that makes it a reminder; `idea: …` / `todo: …` at the start of a prompt does the same through the hook |
| `todo_list` | Homework: what is open (default), done (kept a week), or all |
| `todo_claim` | Homework: mark an item taken; every session on this machine sees who has it (advisory: claiming again just changes the holder) |
| `todo_unclaim` | Homework: hand back your own claim without closing the item (refused for another session's claim) |
| `todo_done` | Homework: close an item with a one-line note |
| `work_set` | Coordination board: publish/refresh "I'm working on X — topics, files"; returns overlapping claims by topic, files or meaning |
| `work_active` | Coordination board: list live claims with their topics, which topics two sessions hold, and which claims overlap yours |
| `work_clear` | Coordination board: drop your claim early (task done) |

> **Project milestone:** the synchronized skill repository is Captain Memo's first feature built
> with Codex rather than Claude, using Captain Memo's own shared memory throughout. The prior
> architecture, decisions, conventions, and release rules were recalled from the corpus instead of
> being re-explained by the maintainer.

## Homework

An idea arrives mid-task, and acting on it now would derail the task. Homework parks it: one numbered list of ideas and todos per captain (the worker on this machine), shared by every AI session here, each item open until a session claims it and closes it. The full guide is at [captain-memo.ispcq.com/homework.html](https://captain-memo.ispcq.com/homework.html).

**Filing.** Start a prompt with `idea`, `todo`, `homework` or `later` (also `идея` and `за после`), then `:`, `-` or `—`, then the text. The prompt hook files it on this machine and puts one line in front of the model:

```
📝 Filed as homework #14 on this captain (not for now): retry the embed call once on a 429 — todo_list() shows the list; the user may just want a short "noted". (3 open)
```

The prompt still reaches the model, so it can answer "noted"; memory recall is skipped for that prompt. Only the start of the prompt counts, and any prompt that starts that way is filed, even "later - can you check X". A session files one directly with `todo_add(text, topics, project, due)`; only `todo_add` sets topics and a due time.

**The next Claude Code session** shows the open items in its start banner, at most three, then `… N more`:

```
  Homework   3 open — todo_list() for all, todo_claim(id) before starting one
             #12 look at the flaky backup test on macOS
             #13 shorten the install wizard's summarizer question
             #14 retry the embed call once on a 429
```

**Codex and Gemini** get the list too, as context for the model rather than a banner: when `connect` wired their `SessionStart` hook, a new, resumed or cleared session is given up to six open items, due ones first, with their topics, beside the working rules. It is one read of the worker bounded at 1.5 s, so a worker that is down or slow adds nothing. Codex runs the hook only after you approve it once in `/hooks`; open a new session after updating to see the list. An item filed with the topic `problem` is marked there as a problem report for the owner, not work to claim. Every other tool calls `todo_list()`.

**Due times.** `todo_add` takes an optional `due`, which turns the item into a reminder: an ISO 8601 date (`2026-10-01`, this host's midnight) or date-time (`2026-10-01T09:30`, this host's local time unless it carries a zone such as `Z` or `+02:00`). Once it is due, the item leads the start list ahead of the others (Claude Code's banner, and the context Codex and Gemini start with), the one due longest ago first, marked `⏰` with the time it fell due; before then it keeps its place and shows `(due …)`:

```
  Homework   2 open — todo_list() for all, todo_claim(id) before starting one
             ⏰ #15 renew the staging certificate (DUE since 2026-10-01 09:30)
             #12 look at the flaky backup test on macOS
```

A date that does not exist (`2026-02-30`) or a phrase such as `tomorrow` is refused with an error that says why; a date already past is accepted and shows as overdue at once. A done item is never marked. It is a reminder only: nothing starts by itself. `todo_list` returns the time in UTC, and `top` does not show it. An `idea:` prompt cannot set one.

**Which AI tools do what.**

| AI tool | `idea:` capture | Start-of-session list | `todo_*` tools |
|---|---|---|---|
| Claude Code | Yes, the prompt hook | Yes, the banner (up to 3 items) | Yes |
| Codex, Gemini CLI | Yes, when `connect` wired their native hooks¹ | Yes, as context for the model (up to 6 items, due ones first), when `connect` wired their `SessionStart` hook¹ | Yes |
| Kimi CLI | The hook files the item, when `connect` wired its native hooks¹, but as of Kimi CLI 1.52.0 the reply does not reach the model, so the model is not told it was filed | No: the model has to call `todo_list()` | Yes |
| Antigravity (`agy`), opencode, Cursor, Mistral Vibe, VS Code | No: the skill `connect` copies in asks the model to file it with `todo_add`, where the tool reads that skill (best-effort; not verified for every tool) | No | Yes |
| JetBrains | No | No | Only once you add the MCP server in the IDE (Settings, Tools, AI Assistant, MCP): `connect` cannot register it, it writes a paste-ready snippet to `~/.config/JetBrains/captain-memo-mcp.json` |
| goose, Claude Desktop | No, and no skill is installed: the `todo_add` tool description is the only guidance | No | Yes |

¹ `connect` wires native hooks only where the CLI supports them (Codex with hooks enabled, Gemini with hook support, Kimi 1.28+); otherwise that CLI behaves like the next row. Codex runs them only after you approve them once in `/hooks`. No `SessionStart` hook is wired for Kimi, and a `connect` from before 0.50.0 did not install it for Codex and Gemini: run `captain-memo connect` again. `connect` registers the prompt hook with a 5 s timeout, so under Codex, Gemini and Kimi the hook waits for the worker only as long as that budget allows (up to 6 s in Claude Code). If the worker is slower, the model is told that filing was not confirmed and to check `todo_list()` before filing again.

**Lifecycle.** Open, then claimed, then done. A claim marks the item taken: the start list shows `(claimed by …)` and `todo_list` returns who holds it. It is advisory, not a lock: claiming again just changes who holds it, `todo_unclaim` hands your own claim back without closing the item (it refuses a claim another session holds), and `todo_done` needs no claim first. Done items stay listable with `todo_list({status: 'done'})` for 7 days, then drop out the next time the list is read. There is no reopen, edit or delete. Text is capped at 2,000 characters, the done note at 500, topics at 5 lowercase-kebab tags of 40 characters. Numbers count up per captain and are never reused.

**Homework, memory or a work claim?**

| | What it holds | Lasts until |
|---|---|---|
| Homework (`todo_add`) | Something to do later | Done, then 7 days |
| Memory (`remember`) | A fact to recall | Kept indefinitely (`forget` removes it) |
| Work claim (`work_set`) | What a session is doing now | Its lease ends (30 min by default) |

**Seeing the list yourself.** Press `h` in `captain-memo top`: the open items, then the ones closed this week, with `c` to claim and `d` to close. Or ask a session to call `todo_list()`. There is no `captain-memo` subcommand that prints the list as plain text.

**Storage.** The list lives in the worker's `meta.sqlite3`, so `captain-memo backup` carries it. The list itself is not indexed, so `search_all` does not return homework items (though the observation of a session's `todo_add` call can mention the text); `todo_list` is how you read it.

## CLI commands (any terminal)

```bash
captain-memo status              # is the worker reachable?
captain-memo stats               # corpus stats by channel + indexing progress
captain-memo top                 # interactive live stats (htop-style); press ? for help
captain-memo dedup               # fold near-duplicate observations (dry-run by default)
captain-memo supersede           # inspect open supersede links (list) or reverse one (undo <id>)
captain-memo consolidate         # run a consolidation pass now, skipping the idle wait (--for 30m, --backlog)
captain-memo theme               # list themes written by consolidation (theme undo <id> to reverse)
captain-memo reindex             # cheap sha-diff reindex, re-embedding any chunk whose vector is gone (or --force to redo all)
captain-memo remember            # persist a curated memory entry (--type, --name, --slug; body via --body/--file/stdin)
captain-memo forget              # delete a memory and de-index it (<doc_id|path>, --dry-run, --yes; confirms by default)
captain-memo forget --last 2h    # delete what was recorded in the last 30m / 2h, or --today; or one observation: forget observation:<doc_id>
captain-memo observation list    # recent captured observations
captain-memo observation flush   # force-drain the queue
captain-memo config show         # effective config (secrets masked)
captain-memo doctor              # component health probe
captain-memo accounts pick       # which Claude account a new session should run under (exit 3 = none has room; needs extras/statusline set in each account)
captain-memo usage tasks         # tokens and list-price cost per finished task (closed homework, landed commit), kind x size, before vs after --split (--since 14d, --units, --json)
captain-memo vacuum              # compact the vector index and reclaim disk after deletions or a reindex (needs the worker stopped; --force stops and restarts it)
captain-memo maintenance         # reclaim what nothing needs: spent queue rows, orphaned vectors, zero vectors to re-embed, memory documents that are not markdown, superseded plugin-cache trees (dry-run; --apply)
captain-memo queue retry         # release observations dead-lettered while no summarizer worked, back to pending (dry-run; --apply, --limit N)
captain-memo install             # interactive install wizard
captain-memo connect             # wire other AI tools (Codex, Gemini, Cursor, opencode…) to this worker (--list)
captain-memo skill list          # list virtual skills (--source AGENT, --limit N, --json)
captain-memo capability list     # list installed plugin/extension capabilities (capability recommend "<task>" ranks them)
captain-memo uninstall           # clean removal
captain-memo inspect-claude-mem        # read-only row counts of ~/.claude-mem/
captain-memo migrate-from-claude-mem   # one-time migration (--dry-run for preview)
```

`status` and `stats` accept `--json` for machine-readable output — handy for statuslines, dashboards, monitoring probes. `captain-memo watch` is a deprecated alias for `top`. `captain-memo help` lists the main commands, including some not shown here. If `captain-memo remember` prints `Memory write UNCONFIRMED`, the write most likely landed: do not retry, wait a few seconds and search for it. `reindex`, `consolidate` and `promote` can likewise report a call as unconfirmed (exit 2) when the threaded worker (`CAPTAIN_MEMO_WORKER_THREADED=1`, off by default) stops waiting while the work carries on: do not retry, check the status the message names.

**Several Claude accounts on one machine.** A second Claude login run as `CLAUDE_CONFIG_DIR=~/.claude-b claude` keeps its sessions and transcripts in its own folder. Captain Memo reads `~/.claude` and every `~/.claude-<name>` that holds `.credentials.json` or `.claude.json` (a folder with only a `settings.json` is not counted), so native-session spend, live sessions, team leads, and the sessions that `doctor`'s `live plugin version` check names cover every account. `captain-memo accounts pick` says which logged-in account a new session should run under: the one with the most weekly room left per hour until its weekly reset, 15% kept back for you. Score = (100 − 15 − weekly used %) / hours to the weekly reset (at least 1 h); in the last 24 hours before the weekly reset the 15% is free to use, because what is left of it expires then (the score drops the 15 and the reason says `reserve released`; `CAPTAIN_MEMO_ACCOUNT_RESERVE_RELEASE_H` sets the hours, `0` turns it off); an account whose 5-hour window is above 90% is skipped; figures older than 30 minutes count as 5 points more used; an account with no figures never beats one with room; a tie goes to your own account (`CLAUDE_CONFIG_DIR` when it names `~/.claude` or a `~/.claude-<name>` folder, else `~/.claude`). It prints the account folder on stdout and one reason per account on stderr, and exits 3 when no account has room (or none is logged in): start nothing then. Start the session as `CLAUDE_CONFIG_DIR=<that folder> claude`, except for `~/.claude`: leave the variable unset for that one. It needs no worker. **It needs one setup step per account:** the figures come from `rate-limits.json` in each account folder, and only the example status line in [extras/statusline](extras/statusline/README.md#setup) writes it, so set that script (needs `bash` and `jq`) as the `statusLine` in `~/.claude/settings.json` *and* in `~/.claude-b/settings.json`. Without it every account is unknown and the pick is your own account, provided it is logged in; `accounts pick` then prints a hint with the exact steps, and `captain-memo doctor` warns on its `claude account usage` row. When more than one account is logged in, Claude Code, Codex and Gemini sessions are told at start to run it before starting another Claude session (not on Windows).

### Interactive `top` (v0.1.16)

`captain-memo top` is an htop-style live view of how memory is being used. A
compact dashboard (corpus + recall + a "last surfaced" pulse) opens onto a
navigable table you can reshape in place:

- `s` / `r` / `n` — Surfaced / Recalled / Recent views
- `a` — the **AI-sources** chart: observations per originating tool (claude-code / codex / agy / gemini / …)
- `h` — the **Homework** panel: every item your sessions parked for later (open, then done this week), the selected one in full; `c` claims it, `d` closes it with an optional note. The dashboard lists the first few open ones.
- `↑↓` / `j` `k`, `PgUp` / `PgDn`, `g` / `G` — move + page the selection
- `o` sort · `t` type filter · `/` find-by-title · `c` collapse near-duplicates
- `Tab` cycle views (in the table) · `+` / `-` refresh rate (on the dashboard)
- `⏎` open the full observation (counts as a drill) · `Esc` back · `?` help · `q` quit

Press `?` for the in-app help — including a **glossary** of every stat term
(Compression, Surfaced/Recalled, Drill-in rate, Tide, Strengthened, Dream, …).
The full, detailed version lives at
[captain-memo.ispcq.com/glossary.html](https://captain-memo.ispcq.com/glossary.html)
(and [docs/GLOSSARY.md](docs/GLOSSARY.md)).

A live date/time clock sits top-right and advances on every refresh, so you can
see the data updating. Piped (non-TTY) stdout falls back to a single static
`stats` render.

## Recipes

- **[Statusline integration](docs/statusline-integration.md)** — surface worker health, observation count, disk usage, and indexing progress in your Claude Code status bar. Cached for sub-millisecond reads; uses the `--json` output from `stats` / `status`. For a whole status line that also feeds `captain-memo accounts pick`, see [extras/statusline](extras/statusline/README.md).

### Token-savings badges

Each captured observation records how many tokens the summarizer spent producing it (`work_tokens = input + output`). When the `<memory-context>` envelope is built, a per-hit savings badge shows how much was compressed compared to injecting the raw session events. By default only the percentage is shown; the absolute amounts are opt-in so the envelope stays concise.

| Env var | Default | Shows |
|---|---|---|
| `CAPTAIN_MEMO_SHOW_SAVINGS_PERCENT` | `1` (on) | `saved X%` |
| `CAPTAIN_MEMO_SHOW_SAVINGS_AMOUNT` | `0` (off) | `N tokens saved` |
| `CAPTAIN_MEMO_SHOW_WORK_TOKENS` | `0` (off) | `work N` |
| `CAPTAIN_MEMO_SHOW_READ_TOKENS` | `0` (off) | `recall N` |

Set any flag to `0` to hide it, or `1` to show it. When all four are `0` no badge line is emitted. Observations captured before v0.1.6, and those migrated from claude-mem without a `discovery_tokens` record, silently skip the badge (`work_tokens = NULL`). Migrated observations that _do_ have a `discovery_tokens` value inherit it as `work_tokens` so the badge renders for historical data too.

### Recall audit log

**On by default** — Dreaming reads it, so leaving it off shipped a dead feature. Set `CAPTAIN_MEMO_RECALL_AUDIT=0` in your `worker.env` to disable. It records retrieved hits and boost provenance to `${CAPTAIN_MEMO_DATA_DIR:-~/.captain-memo}/recall-audit.jsonl` (one JSON line per auto-injection — the `UserPromptSubmit` hook's `/inject/context` call; explicit MCP searches are not audited). Each line records the timestamp, session and project IDs, the query, and for every returned hit: the chunk ID, channel, score, a 200-character snippet, and which of the identifier-match, rare-token, or same-branch boosts fired and with what multiplier. The active rank profile is recorded on each line too. Useful for tuning the search boosts against real prompts. The file is append-only and **bounded**: past 32 MB (`CAPTAIN_MEMO_RECALL_AUDIT_MAX_BYTES`) it is rotated to `recall-audit.jsonl.1` and a fresh file started — one generation is kept. It never leaves the machine: nothing indexes it into the searchable corpus and nothing sends it off the machine.

### Retrieval tracking with provenance (v0.1.12+)

Always on, zero config. Every observation chunk surfaced by the worker is counted, broken down by which path surfaced it. Three counters on each `observations` row track the breakdown, plus a single `last_surfaced_at` timestamp:

| Column | Bumped by | Semantic meaning |
|---|---|---|
| `from_auto`   | `/inject/context` (the `UserPromptSubmit` hook) | Memory thematically matched what you were typing — *passive surfacing* |
| `from_search` | `/search/all` · `/search/memory` · `/search/skill` · `/search/observations` | You or Claude explicitly searched — *active surfacing* |
| `from_drill`  | `/get_full` | The full content was actually fetched — *drilled in* (strongest signal of usefulness) |

The bump is fire-and-forget and exception-safe — a write failure cannot fail the originating search/inject request.

Pre-v5 schemas used a single `retrieval_count` column that only covered `/search/*` and `/get_full`. The migration to v5 backfills historical bumps into `from_search` (the dominant pre-v5 path) so no signal is lost; the legacy columns remain on the row but are no longer written.

#### Why provenance matters

Without a per-path breakdown, "this observation was retrieved 142 times" is ambiguous. Two failure modes hide in that single number:

1. **Popular by accident.** A row keeps tripping over auto-injection because its embedding lexically resembles many prompts. High `from_auto`, low `from_search`, zero `from_drill` = candidate for downranking or Dreaming compaction.
2. **Popular by intent.** You actively search for and drill into the row. Low `from_auto`, high `from_search`, non-zero `from_drill` = exactly what memory exists for.

`captain-memo stats` surfaces this directly:

```
Recall ──────────────────────────── how memory actually gets used
Last surfaced  4s ago · [discovery] update-status skill… · auto
Surfaced      9 876 / 18 470   (53.5% of corpus)
Recalled         42 / 18 470   (0.23% of corpus)
Drill-in rate  0.43%   (42/9876 recalled out of surfaced)

Top surfaced
  142×  [feature] Add retrieval tracking fields…
        auto: 138   search: 3   drill: 1
   17×  [discovery] update-status skill command… (+3 similar)
        auto: 17    search: 0   drill: 0
```

The "last surfaced" pulse and the `(+N similar)` near-duplicate collapse are new
in v0.1.16; `captain-memo top` makes the same data interactive.

You can also query directly:

```bash
sqlite3 ~/.captain-memo/observations.db \
  "SELECT id, type, title,
          from_auto, from_search, from_drill,
          datetime(last_surfaced_at, 'unixepoch') AS last_surfaced
   FROM observations
   WHERE (from_auto + from_search + from_drill) > 0
   ORDER BY from_drill DESC, (from_auto + from_search) DESC
   LIMIT 20;"
```

The signal feeds importance / decay scoring and "Dreaming" clustering — clusters of observations you actually keep drilling into, not just clusters that happen to share vocabulary.

### Local Dreaming

The offline pass that keeps the corpus from growing forever. It groups observations by what you actually recall **together** — not just by what shares vocabulary — and folds each cluster into one higher-level theme, archiving the originals rather than deleting them. It runs on your machine, on your schedule, against your local corpus, with the model login you already have.

Co-retrieval is the point. Clustering purely on embedding similarity produces "groups that share words", which is the failure mode the design set out to avoid; two observations you keep pulling up in the same breath are much stronger evidence that they are one topic. That signal comes from the recall audit log above, which is on by default — if you set `CAPTAIN_MEMO_RECALL_AUDIT=0`, Dreaming has nothing to see for that window.

**Why "dreaming".** The name is Anthropic's. [Dreams](https://platform.claude.com/docs/en/managed-agents/dreams) shipped in Claude Managed Agents in May 2026: a pass that reads an agent's memory store alongside its past session transcripts and produces a new, reorganized store — duplicates merged, stale or contradicted entries replaced with the latest value, new insights surfaced — leaving the input store untouched. Their split is the useful one: memory captures what an agent learns *as it works*, dreaming refines that memory *between sessions*. Captain Memo runs the same idea locally against your own SQLite files, and derives the grouping from co-retrieval rather than from re-reading transcripts with a model.

```bash
captain-memo dream --dry-run              # preview the clusters, writes nothing
captain-memo dream --dry-run --since 30d  # widen the look-back (default 14d)
captain-memo dream --dry-run --json       # machine-readable report
```

**`dream` is a preview.** `--dry-run` is required: the command shows the clusters a pass would form. It never contacts the worker, never writes to the DB, and never calls the summarizer, so it is safe to run at any time. Themes are written by the background consolidation passes below (`consolidate` runs them now); `theme` lists and reverses what they wrote, and `dream` writes nothing. The `Dream` section in `stats` / `top` shows the inputs it would read: the audit log's size and entry count, and how many co-retrieval pairs have accumulated.

### Consolidation: what actually runs

Four passes keep the corpus from growing forever. All are reversible, none delete — folding and
theming **archive** the originals, and supersede applies a demotion you can undo.

| Pass | What it does | Scope |
|---|---|---|
| **Dedup** | Folds near-duplicates into the highest-recall survivor. Title similarity **and** an embedding confirm — both must hold. | Walks the clusters the vector index assigned at insert, so its cost tracks the corpus rather than a tuning knob. |
| **Supersede** | Demotes an older version-fact when a newer one exists. Reversible 0.5x, not an archive. | Whole corpus, hourly. |
| **Semantic fold** | Collapses same-session restatements — one event the summarizer described twice. | Same-session only: a shared session id is the one signal that says "same moment, same work" without inference. |
| **Themes** | Turns a cross-session cluster into one durable fact, with the originals archived beneath it. | Needs a summarizer; the model is asked to name the theme and declines most of what it sees. |

A theme needs **both** vector similarity and co-retrieval evidence — two observations you keep
pulling up in the same breath. Since every possible cluster edge is therefore already a
co-retrieval pair, the clusterer walks that evidence directly instead of comparing every pair in
scope: on a 135k-observation corpus that is 44,100 pairs rather than 1.46 billion.

Semantic folding and themes are the idle-time passes: they start only when nothing is being summarized, nothing is queued and nothing has been surfaced or written for 30 minutes (`CAPTAIN_MEMO_QM_SEMANTIC_MIN_IDLE_S`), and they yield the moment ingest arrives. Dedup and supersede run hourly. All four are on by default. To watch a pass happen rather than wait for the idle window:

```bash
captain-memo consolidate --for 30m     # skip the idle gate for the next 30 minutes
captain-memo consolidate --semantic --backlog --for 30m   # one-off: include never-recalled rows
captain-memo theme list                # read what was written
captain-memo dedup --undo              # reverse every fold
captain-memo theme undo <id>           # reverse a theme
```

**Undoing part of a fold.** `dedup --undo` on its own reverses every fold, `dedup` and `semantic` alike. When a sweep got a few wrong, name them instead of undoing the lot:

```bash
captain-memo dedup --runs                          # recent runs that folded something, with ids
captain-memo dedup --undo --member 1204 981 77     # just these observations (the ids the fold archived)
captain-memo dedup --undo --run 41                 # everything one run folded
captain-memo dedup --undo --since 2026-10-14T09:30:00Z [--job semantic]   # everything folded after a moment
```

A selector prints what it will undo (a count, then the first ten ids and titles) and then does it — there is no prompt, same as plain `--undo`. An id or run that matches nothing exits 1 and changes nothing; running the same undo twice is a no-op. Selectors combine (all must match). A run is matched to its merges by when it ran and its job, so a fold from a worker that stopped before recording its run belongs to no run — reach it with `--member` or `--since`. A survivor's last-surfaced time goes back to its pre-fold value only when one command undoes every open fold into it; a partial undo leaves it as it is, and the value restored is the original one even when the survivor's earliest folds were undone first. `--runs` also lists a run that errored after folding some of its groups (its count comes from the fold ledger).

**An undone fold stays undone.** `--undo` (plain or with a selector) marks every (survivor, member) pair it reverses, and neither `dedup --apply` nor the background dedup and semantic sweeps (including `consolidate --semantic --backlog`) will fold that pair again — whichever of the two rows would lead the group. Folds you undid on an earlier release are marked when the database upgrades. A different pair is unaffected, so if the same member is a near-duplicate of a third row, that fold can still happen. `captain-memo dedup --refold-blocks` lists the marks (read-only, newest first: the pair, when it was marked and both titles; the first ten are shown, `--member 1204` narrows it to the markers involving that id and `--json` prints them all). To let an undone fold happen again, remove its mark: `captain-memo dedup --allow-refold --member 1204` (the markers involving those ids), or `captain-memo dedup --allow-refold` for all of them.

**`--backlog` is a one-off.** Folding normally targets what actually reaches you, so an observation
that has never been recalled is skipped — on a mature corpus that is most of the collection. The
sweep drops that gate for a single run; afterwards, new duplicates only accrue as fast as new
observations do.

The merge guard refuses a fold when exactly one title states a failure or an absence, when both name dotted versions and not the same ones (`v1.30` and `v1.32`), when each title states a number the other lacks, or when both carry identifiers (paths, record codes) and share none. It reads titles only, so it is a heuristic: codes that differ in digits alone (`p95`, `p99`) still fold when the titles share another identifier, and the `dedup` dry run matches on titles alone, without the embedding check the background sweep adds. The worker applies a changed guard at its next restart.

`consolidate` overrides **scheduling only**. Protected rows stay untouchable, project and branch
scope is still enforced, the cosine confirm and merge guard still run, and a pass already in flight
is never doubled.

### Knowledge clustering (v0.30.0+)

Above 3,000 vectors the corpus is partitioned into clusters by mini-batch k-means — roughly one
centroid per 300 vectors at the time the index is built — and a search reads only the nearest few
instead of scanning everything. On by default; `CAPTAIN_MEMO_IVF_ENABLED=0` switches it off.

The cluster count is set when the index is first built. As the store grows, a cluster that ends up
with more than `CAPTAIN_MEMO_IVF_REGROW_RATIO` times its 300-vector target can be split in place into
clusters of its own members; its rows never leave the index. It is off by default: a large store
spends hours splitting with search at 0.5-1.1 s against the 1.5 s hook timeout, so set it (3 was
measured) after measuring on an idle box. Vectors with no direction (all zeros) are kept in a cluster no query probes, and
`doctor` warns when a cluster centre is all zeros; the worker repairs such an index itself, after an
update and a restart.

The trade is recall, so it is measured rather than asserted. On the author's own live 143,720-vector store, with an
exhaustive scan as ground truth and 50 probe vectors drawn at a fixed stride:

| clusters probed | p50 | recall@10 |
|---|---|---|
| all (exhaustive) | 1166 ms | 1.000 |
| 8 | 27.2 ms | 0.858 |
| **16** (default) | **47.5 ms** | **0.938** |
| 32 | 95.2 ms | 0.978 |

Safe to default on because it degrades to a no-op rather than to wrong answers: nothing happens
below the corpus threshold, every query **also probes the not-yet-assigned partition
unconditionally** — so a half-built or abandoned index never silently loses a result — and below
~16 clusters the probe reads the whole corpus anyway. The index builds in the background in
bounded slices, fast while there is work to assign and slow once converged.

The partition is also interesting in its own right. Measured on the same store at 144,159 vectors (a
different August 2026 snapshot from the latency figures above): 412 clusters, **87% of
them spanning more than one repository**, 72% mixing curated notes with captured observations, and
three distinct kinds of grouping that nothing in the method distinguishes — topical, methodological
(memories united by *how* something was learned rather than what it was about), and episodic (one
task's arc including its dead ends).

[The full analysis, with method and limits →](https://captain-memo.ispcq.com/clusters.html)

### Vendor provenance (v0.16.0+)

Every captured observation is tagged with which AI tool wrote it — `claude-code`, `codex`, `cursor`, `gemini`, `agy`, `opencode`, `kimi`, `vibe`, `vscode`, `jetbrains`, or `unknown` for older/unattributed rows — surfaced in `metadata.origin_agent` on every search and `get_full` hit. Claude Code, supported Codex/Gemini/Kimi native hooks, and the cross-AI transcript readers all stamp this provenance. It never blocks capture: an unrecognized or missing signal degrades to `unknown`, never an error.

## Migrating from claude-mem

If you've been using [`claude-mem`](https://github.com/thedotmack/claude-mem) and want to bring your existing observations and session summaries into Captain Memo, the migration is one command. Your claude-mem install stays intact — Captain Memo only **reads** from `~/.claude-mem/claude-mem.db`, never modifies it.

```bash
# Preview what would migrate (no writes)
captain-memo migrate-from-claude-mem --dry-run

# Run the actual migration
captain-memo migrate-from-claude-mem

# Flags:
#   --dry-run             preview only, no writes
#   --limit N             cap at N source rows (useful for testing)
#   --from-id <obs_id>    resume from a specific observation
#   --project <id>        target project id (default: $CAPTAIN_MEMO_PROJECT_ID or "default")
#   --db <path>           source DB (default: ~/.claude-mem/claude-mem.db)
```

While running, you'll see a live progress bar (`⠋ obs ████████░░░░░░░░ 5,234/13,440 (39%)  10.2/s  ETA 13m 22s`) and, on completion, a side-by-side comparison of the source claude-mem DB vs your new Captain Memo data dir — disk size, row counts, channel breakdown, observed date range.

The migration is **idempotent** (re-runs skip already-migrated rows via a progress table) and **resumable** (interrupt + resume via `--from-id`). Both claude-mem and Captain Memo can coexist running side-by-side after migration.

---

## Schema upgrades

Each SQLite database owned by the worker (`observations.db`, `queue.db`, etc.) maintains its own `schema_versions` table. Stores declare their changes as an ordered migration list; on every worker startup the runner applies any that are not yet recorded.

You never need to run manual `ALTER TABLE` commands. For installs that already have columns from an earlier release (before v0.1.7), the runner recognises the "duplicate column" error as idempotent recovery and marks the migration applied without re-running.

### Upgrading an old corpus

v0.1.8 changed the observation chunker from one narrative chunk plus one chunk per fact to **one bundled chunk per observation** (title, narrative and facts together, with a `[type]` structural prefix). A corpus from before v0.1.8 keeps its old chunk shape until you run one command:

```bash
captain-memo upgrade
```

It starts the worker if needed, runs the batched reindex (resumable across crashes), stops the worker for VACUUM, reclaims freed pages from `meta.sqlite3` + `vector-db/embeddings.db`, and restarts the worker. Pass `--dry-run` first to see what it would do without touching anything. The whole upgrade is idempotent, so it is safe to re-run.

A fresh claude-mem import lands in the current shape (the migration delegates to the same chunker). It does **not** shrink a corpus you already imported: the migration skips rows recorded in `migration_progress`, and `reindex` covers Captain Memo's own observations, not migrated claude-mem documents.

Run `captain-memo doctor` to see which migrations have been applied per database:

```
Schema migrations:
  observations.db:      25/25 applied
    [1] add_branch      (2026-05-11T...)
    [2] add_work_tokens (2026-05-11T...)
    ...
  queue.db:             1/1 applied
    [1] add_last_error  (2026-05-11T...)
```

---

## What's inside

| Component | What it does |
|---|---|
| **Worker** (`:39888`) | Long-lived HTTP daemon. Owns the SQLite + sqlite-vec stores, file watcher, observation queue, summarizer + embedder wiring. |
| **Embedder** | Pluggable: hosted Voyage API (default), local voyage-4-nano sidecar (`:8124`), or any OpenAI-compatible `/v1/embeddings` endpoint. |
| **Summarizer** | Pluggable: Claude Max via OAuth (default, no API key), Codex CLI (ChatGPT plan), Antigravity CLI `agy` (Google account), Anthropic API, `claude -p` subprocess, or any OpenAI-compatible `/v1/chat/completions`. |
| **MCP server** (stdio) | Exposes 23 tools, including virtual skills plus `list_capabilities` / `recommend_capabilities` / `get_capability` for runtime-aware plugin routing. |
| **Six hooks** (Claude Code) | `SessionStart` (corpus banner and the working rules), `UserPromptSubmit` (inject memory envelope, ≤1.5 s budget; an `idea:` / `todo:` prompt is filed as homework instead, waiting up to 6 s), `PreToolUse` (work-board claim, overlap/git warning, and the edit and deploy guards), `PostToolUse` (queue tool-use events), `Stop` (drain → summarize → index), `PreCompact` (capture before context compaction). |
| **CLI** | The commands above. |

Channels indexed: `memory` (curated user memory files), `skill` (cross-AI Agent Skills, section-level plus a first-class lossless registry), `capability` (sanitized plugin and extension descriptors: searchable, never injected into the prompt envelope), `observation` (summarized session events). Observations age at search time: Tide (on by default) demotes stale hits with a bounded multiplier that never falls below a 0.30 relevance floor, so newer truth ranks above stale truth without losing history. (`CAPTAIN_MEMO_TIDE_ENABLED=0` falls back to the older flat exponential decay, 90-day half-life.)

Detailed docs: [Usage](docs/USAGE.md), [every setting](docs/CONFIGURATION.md), [other AI tools](docs/cross-ai-tools.md), [native lifecycle capture](docs/native-lifecycle-capture.md), [stats glossary](docs/GLOSSARY.md).

---

## Status

| Plan | Scope | State |
|---|---|---|
| 1 | Worker, MCP server, CLI, hybrid search, file watcher, ingest pipeline | Shipped |
| 2 | Hooks + observation pipeline + 4-provider summarizer + 4-provider embedder | Shipped |
| 3 — Layer A | claude-mem migration (`inspect-claude-mem`, `migrate-from-claude-mem`) | Shipped |
| 3 — Layer B | OAuth-direct summarizer (no API key needed) · recency decay · install wizard fast-path defaults | Shipped |
| 3 — Layers C-G | observation dedup + supersede (`dedup`, `supersede`) · retrieval-quality eval (`eval seed` / `eval run`) · `forget` · doctor staleness checks (`plugin cache version`, `live plugin version`) | Shipped |
| — | Cross-AI memory: other AI tools share the same corpus through the MCP server and portable skill (0.5.0), wired by `captain-memo connect` (0.5.1) | Shipped |
| — | Work-coordination board: `work_set` / `work_active` / `work_clear`, Claude Code auto-claims on edit (0.15.0; topics in 0.44.0) | Shipped |
| — | Virtual Skills (0.37.0) · Virtual Capabilities (0.38.0) | Shipped |
| — | Homework: `todo_*` tools, `idea:` / `todo:` capture (0.44.0), optional due times (0.56.0), the open list at the start of Codex and Gemini sessions (0.57.11) | Shipped |
| - | A live work claim blocks another session's edit or upload of the file; Codex and Gemini claims block on Linux (0.51.0, 0.51.1) | Shipped |
| - | Worker local API secret, `CAPTAIN_MEMO_WORKER_AUTH` (0.52.0) | Shipped |
| - | Credentials redacted from recall and search snippets (0.44.11 to 0.44.14) | Shipped |

Typecheck clean. Bun ≥ 1.1.14, TypeScript strict.

---

## Why "Captain Memo"

The captain keeps the ship's log. Every voyage gets entered. When the ship sails again, the captain remembers what happened on the last one — the storms, the trade winds, the islands that turned out to have fresh water. That's what this plugin does for your AI coding sessions.

The metaphor extends throughout the codebase: memory files = logbook entries, observations = voyage logs, the file watcher = lookout in the crow's nest, claude-mem migration = transferring the old ship's log.

(There's a tiny in-joke in the name too. *cap**TAI**n* — the AI was always there, hiding in plain sight.)

---

## Open source, because

The people most likely to benefit are people working the way I work — alone or in small teams, on real systems, in languages other than English, with budgets that don't include a per-call billing line. The same shape of problem keeps showing up: *my AI forgets between sessions and I'm tired of re-saying the same things*. If you've felt that, this is the tool I wish I'd had a year earlier.

Apache 2.0-licensed. Run it locally, point it at any LLM you have, and tell it nothing it doesn't need to know. Captain Memo logs the voyage; you stay the captain.

> By day I work on the commercial side — [**ISPCQ**](https://ispcq.com), the multi-tenant ERP platform Captain Memo's engineering DNA came from. Different product, same approach to careful, locally-sovereign software. If you run an ISP and want a turnkey ERP with the same care put into it, that's where to look.

## Contributing

Issues + PRs welcome.

## Thanks

To [Daniel Strezov](https://github.com/danstrezov) and [ilko samodivkin](https://github.com/samkilbosa), for the ideas, bug reports, testing and fixes that make Captain Memo better.

Captain Memo is named after a real captain: [Stefan Varadinov](https://github.com/srvsrv), who also tests it, fixes its bugs and builds new features for it.

## License

Apache License 2.0 — see [LICENSE](LICENSE) and [NOTICE](NOTICE).
