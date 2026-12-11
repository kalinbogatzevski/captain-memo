# Captain Memo (Claude Code plugin)

Captain Memo is a local memory for Claude Code and other AI coding tools. It indexes your memory files and summaries of your past sessions, and puts the relevant parts back into a new session when you ask a related question. It also gives the session MCP tools to search that memory, and a work board that shows which other sessions on the machine are editing the same files.

## This plugin needs the worker

The plugin is the Claude Code side only: hooks, MCP tools and skills. The memory itself is kept by a worker, a small service on your machine. Installed from the plugin directory, the plugin has no worker yet: every session start then says `Captain Memo — not installed`, and the MCP tools answer with the same hint.

Type `/captain-memo:setup` to install the worker. It asks which embedder and summarizer to use, clones the newest release into `~/captain-memo`, runs `bun install` and the installer, and tells you to restart Claude Code. Nothing is installed until you ask. The manual steps are in the [main README](https://github.com/kalinbogatzevski/captain-memo#install--pick-a-path).

**Prerequisites:** [Bun](https://bun.sh) 1.1.14 or newer and git, both on PATH. The plugin's hooks and MCP server run with `bun`; without it Claude Code reports the hook command as not found. Linux, macOS and Windows x64.

## What runs on your machine

- The worker: one process listening on 127.0.0.1:39888 (loopback only), run by your OS service manager: a systemd user unit (`captain-memo-worker.service`) on Linux, a LaunchAgent (`com.captainmemo.worker`) on macOS, a per-user Scheduled Task (`captain-memo-worker`) on Windows.
- Optional: a local embedder on 127.0.0.1:8124, only if you pick `local-sidecar` (Linux and Windows).

## What it stores, and where

- `~/.captain-memo`: the databases, the search index, a log of your prompts and what memory returned for them (`recall-audit.jsonl`; `CAPTAIN_MEMO_RECALL_AUDIT=0` turns it off), logs and archives.
- `~/.config/captain-memo` (`%APPDATA%\captain-memo` on Windows): `worker.env` (your settings and API keys) and `worker.token` (the secret local callers send to the worker).

## What it reads

- Your Claude Code sessions, through the plugin's hooks: your prompts, and each tool call's input and output. In tool inputs and outputs, values that look like credentials are redacted and each field is cut to 1,500 characters before it reaches the worker. Your prompts reach the worker as typed: they are the search query.
- Session files of Codex, Antigravity (`agy`), Gemini CLI, Kimi, opencode and Mistral Vibe, when those tools are installed: sessions active after Captain Memo first sees the tool. Each reader can be turned off in `worker.env` (`CAPTAIN_MEMO_CAPTURE_CODEX=0`, `_AGY`, `_GEMINI`, `_KIMI`, `_OPENCODE`, `_VIBE`).
- Memory files: Markdown only (`.md` and `.mdc`), in the locations `CAPTAIN_MEMO_WATCH_MEMORY` names. The installer's default `auto` covers the usual places of Claude Code, Codex, Gemini CLI, Cursor and opencode, plus the `AGENTS.md`/`CLAUDE.md`-style files of each repository directly under `~/projects`, `~/code`, `~/src`, `~/dev`, `~/repos`, `~/work` and `~/git`; `--watch none` turns it off.
- `SKILL.md` files and plugin manifests of those tools, on by default.

## What leaves your machine

Your data goes only to the summarizer and embedder set in `worker.env`:

- **Summarizer** (writes the session summaries): the session events go to the provider you chose: `claude-oauth` (api.anthropic.com, with your Claude login), `anthropic` (Anthropic API key), `claude-code` (the `claude` CLI), `codex` (the Codex CLI, your ChatGPT account), `agy` (the Antigravity CLI, your Google account) or `openai-compatible` (the endpoint you set, for example a local Ollama). The same provider groups your summaries by theme and names the notes you save with `remember`. With no summarizer set, the worker uses `claude-oauth` whenever a Claude Code login is present.
- **Embedder** (turns text into vectors for search): with `voyage-hosted`, the text of your memory files, skills, plugin manifests, summaries and saved notes, and your prompts and searches as queries, go to api.voyageai.com with your Voyage key, unredacted unless you set `CAPTAIN_MEMO_EMBED_REDACT=1`. With `local-sidecar` or `skip` none of your text leaves the machine. `openai-compatible` sends to the endpoint you set.
- Nothing is sent to the author: no telemetry, no analytics, and no update check unless you set `CAPTAIN_MEMO_AUTO_UPDATE=1` (it then fetches release tags from your clone's git origin).
- When a session uploads a file with `scp`, `rsync` or `ssh`, the hook first reads the server copy's md5 over your own ssh, to warn before an upload overwrites a newer copy.

The installer also connects the other AI tools it finds to the same worker and allows Captain Memo's MCP tools in `~/.claude/settings.json`; `--no-cross-ai` and `--no-grant-permissions` skip that. The full list, with every setting, is in [PRIVACY.md](https://github.com/kalinbogatzevski/captain-memo/blob/master/PRIVACY.md).

## Uninstall

Run `captain-memo uninstall`: it stops and removes the worker service and the CLI command, and keeps `~/.captain-memo` unless you add `--purge`. Your settings and API keys stay in `~/.config/captain-memo/worker.env.bak` next to `worker.token` (`%APPDATA%\captain-memo` on Windows), even with `--purge`: delete that folder and the `~/captain-memo` clone to remove everything. Then remove the plugin in Claude Code's `/plugin` menu.
