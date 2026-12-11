# Captain Memo privacy policy

Last updated: 11 December 2026. Applies to Captain Memo, the open-source software in this repository: the Claude Code plugin, the worker, the CLI and the installer.

## Summary

Captain Memo runs on your own machine and keeps your data there. The author runs no server and receives nothing from it: there is no telemetry, no analytics, no crash reporting, and no update check unless you turn auto-update on. Your data leaves your machine only to the summarizer and embedder services set in Captain Memo's configuration (`worker.env`), for the purposes described below. Read "Third parties" for the defaults that send data unless you change them.

## What Captain Memo keeps, and where

On your machine, mainly in two folders:

- `~/.captain-memo` (or `CAPTAIN_MEMO_DATA_DIR`): the memory index and search databases; session summaries ("observations"); the queue of session events waiting to be summarized; a recall log of your prompts and what memory returned for them (`recall-audit.jsonl`, on by default, size-capped; `CAPTAIN_MEMO_RECALL_AUDIT=0` turns it off); logs and archives. With the `agy` summarizer it also holds a link to your Antigravity login token (a copy on Windows). On Linux and macOS the worker restricts this folder to your user (0700).
- `~/.config/captain-memo` (`%APPDATA%\captain-memo` on Windows, or `CAPTAIN_MEMO_CONFIG_DIR`): `worker.env`, your settings and the API keys you entered, and `worker.token`, a random secret that local programs send to the worker. Both are owner-only: `worker.env` is 0600 on Linux and macOS (a file an older version left readable by others is tightened the next time the installer writes it) and locked to your user on Windows.

Notes you save with the `remember` tool (and summaries promoted to memory, if you turn promotion on) are written as Markdown files to Claude Code's memory folders: `~/.claude/projects/<project>/memory/`, or `~/.claude/memory` when there is no project.

A Linux `--system` install keeps `worker.env` in `/etc/captain-memo` and the local embedder in `/opt/captain-memo-embed` instead.

## What Captain Memo reads

- **Claude Code sessions**, through the plugin's hooks: your prompts; each tool call's name, input and output; the files read or changed; the git branch. In tool inputs and outputs, values that look like credentials (API keys, tokens, passwords) are redacted and each field is cut to 1,500 characters before the event is queued. Your prompts reach the worker as typed, because they are the search query, and are written to the local recall log above.
- **Other AI tools' session files**: Codex, Antigravity (`agy`), Gemini CLI, Kimi, opencode and Mistral Vibe, when installed. Only session files written to after Captain Memo first sees the tool are read, unless you run `captain-memo capture backfill`. From each turn Captain Memo takes your prompt, the assistant's replies and the tool calls, redacts them the same way and cuts each to 2,000 characters; these turns are session events and go to the summarizer, prompts included. Turn a reader off in `worker.env` with `CAPTAIN_MEMO_CAPTURE_CODEX=0`, `CAPTAIN_MEMO_CAPTURE_AGY=0`, `CAPTAIN_MEMO_CAPTURE_GEMINI=0`, `CAPTAIN_MEMO_CAPTURE_KIMI=0`, `CAPTAIN_MEMO_CAPTURE_OPENCODE=0` or `CAPTAIN_MEMO_CAPTURE_VIBE=0`. For Codex, Gemini CLI and Kimi the installer also adds hooks (see "Changes to other tools' settings"), which send that tool's prompts and tool calls the same way as Claude Code's and ignore these settings.
- **Memory files**: Markdown only (`.md`, `.mdc`), in the locations `CAPTAIN_MEMO_WATCH_MEMORY` names. The installer's default, `auto`, covers the memory and instruction files of Claude Code, Codex, Gemini CLI, Cursor and opencode in your home folder, plus the `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, Copilot-instructions and Cursor-rules files of each repository directly under `~/projects`, `~/code`, `~/src`, `~/dev`, `~/repos`, `~/work` and `~/git`. Install with `--watch none`, or leave `CAPTAIN_MEMO_WATCH_MEMORY=` empty, to turn this off.
- **Skills and plugin manifests** of those AI tools (`SKILL.md`, `plugin.json`, `gemini-extension.json`), on by default, so sessions can find them. Turn off with an empty `CAPTAIN_MEMO_WATCH_SKILLS=` and `CAPTAIN_MEMO_WATCH_CAPABILITIES=` in `worker.env`.
- **Usage figures** from Claude Code (every `~/.claude*/projects` folder), Codex, Gemini CLI and opencode session files: token counts, model and effort, plus each session's working directory, its title, and the short descriptions of sub-agents and workflows it started. Not the conversation itself. They stay on your machine.
- **Logins**: the `claude-oauth` summarizer uses your Claude Code login (`~/.claude/.credentials.json`, or `CLAUDE_CODE_OAUTH_TOKEN`); the `agy` summarizer uses your Antigravity login token. The installer checks whether Claude, Codex and agy are logged in, to suggest a summarizer (and, with `--yes`, to choose one). Session start, `captain-memo doctor` and `captain-memo accounts pick` read whether each Claude account folder in your home (`~/.claude*`) is logged in (whether a token is present and when it expires, never the token itself), and each account's `rate-limits.json` usage figures when the bundled status line has written one.

The worker listens on 127.0.0.1 only (port 39888 by default) and is not reachable from other machines. The optional device pairing (`captain-memo gateway pair`) also listens on 127.0.0.1 and leaves any exposure to your own reverse proxy.

## Third parties

Captain Memo sends your data to a third party only through the summarizer and the embedder set in `worker.env`:

| Setting | What is sent | Where |
|---|---|---|
| Summarizer `claude-oauth` | Session events, to be summarized: Claude Code tool calls (redacted as above); for other AI tools' sessions, also your prompts and the assistant's replies (redacted) | Anthropic (api.anthropic.com), under your Claude login |
| Summarizer `anthropic` | The same | Anthropic API, with your API key |
| Summarizer `claude-code` | The same, through the `claude` CLI | Anthropic, through Claude Code |
| Summarizer `codex` | The same, through the `codex` CLI | OpenAI, under your ChatGPT account |
| Summarizer `agy` | The same, through the `agy` CLI | Google, under your Google account |
| Summarizer `openai-compatible` | The same | The endpoint you set (for example a local Ollama, OpenAI or OpenRouter) |
| Embedder `voyage-hosted` | The text of indexed memory files, skills, plugin manifests, summaries, notes you save with `remember` and work-board descriptions; your prompts and searches as queries | Voyage AI (api.voyageai.com), with your Voyage key |
| Embedder `openai-compatible` | The same | The endpoint you set |

The summarizer is also used for background passes over your summaries (grouping them by theme, on by default, `CAPTAIN_MEMO_QM_THEME=0` turns it off; promotion of summaries to memory files, off by default) and to name and describe each note you save with the `remember` tool (its text, credentials redacted). When a save updates an existing note, the old and the new text go to it unredacted to be merged. Text sent to a hosted embedder is not redacted unless you set `CAPTAIN_MEMO_EMBED_REDACT=1`. Each provider handles what it receives under its own terms and privacy policy.

Three defaults send data unless you change them:

- With no summarizer set in `worker.env`, the worker uses `claude-oauth` whenever a Claude Code login is present. The installer's summarizer choice "skip" writes `CAPTAIN_MEMO_SUMMARIZER_PROVIDER=none`, which turns the summarizer off: session events are not kept (not even queued on this machine), and nothing (events, summaries or `remember` notes) is sent to any summarizer provider.
- A headless install (`--yes`) with no `--embedder` picks `voyage-hosted`.
- A headless install with no `--summarizer` picks the first of `claude-oauth`, `codex` and `agy` that is logged in on this machine (`claude-oauth` if none is), so session events can go to OpenAI or Google rather than Anthropic. A reinstall reuses the earlier `worker.env` (restored from `worker.env.bak` after an uninstall) unless flags override it.

Memory that Captain Memo recalls is added to your prompts in Claude Code (and in Codex, Gemini CLI and Kimi when connected). That memory can include memory files, saved notes and summaries of other AI tools' sessions, and it reaches that tool's own provider together with your prompt.

With embedder `local-sidecar` or `skip`, none of your text is sent for embedding. The local sidecar downloads its model from Hugging Face once and may check there for a newer revision each time it starts.

## Other network use

None of these carries your memory or session data:

- Installing: `git` and `bun install` download Captain Memo and its packages (GitHub, the npm registry). The `local-sidecar` embedder downloads Python packages (PyPI) and its model (Hugging Face).
- `/captain-memo:setup`, only when you run it: looks up the newest release on GitHub, clones it, and, only if you agree, runs Bun's installer from bun.sh.
- Auto-update, only if you set `CAPTAIN_MEMO_AUTO_UPDATE=1`: checks your clone's own git origin for release tags at most about once an hour; when there is a newer one, fast-forwards to it and runs `bun install` (npm registry).
- Upload check: when a session uploads a file with `scp`, `rsync` or `ssh`, the plugin's hook first connects to that same server with your own ssh and reads the server copy's md5 (only the file paths are sent). If that copy is not your file, a committed version, or a copy the session fetched or uploaded, the upload is blocked until you type `override: <target>` (`CAPTAIN_MEMO_WORKBOARD_ENFORCE=0` makes it a warning). This check runs even before the worker is installed; without a worker the override cannot be recorded, so there only `CAPTAIN_MEMO_WORKBOARD_ENFORCE=0` lets such an upload through.

## Changes to other tools' settings

The installer:

- adds Captain Memo's MCP tools to the allowed list in `~/.claude/settings.json` (skip with `--no-grant-permissions`);
- connects the other AI tools it finds to the same worker (skip with `--no-cross-ai`): it adds Captain Memo's MCP server to each, copies a Captain Memo skill or rule file into it, installs session hooks in Codex, Gemini CLI and Kimi, and pre-approves Captain Memo's tools in Codex, Gemini CLI (`--trust`), Kimi and Mistral Vibe. In opencode it also adds OpenRouter and local-model providers and a `captain-auto` agent that runs without asking for approval.

While the worker runs, it puts the Claude Code plugin back if the plugin disappears without `captain-memo uninstall` (`CAPTAIN_MEMO_PLUGIN_HEAL=0` turns this off). Each time the worker starts, it adds approvals for any new Captain Memo tools to Codex's `config.toml` if Captain Memo is registered there (`CAPTAIN_MEMO_CODEX_APPROVALS=0` turns this off). Each Claude Code session start re-copies Captain Memo's skill into the other AI tools that already have it.

## Keeping and deleting your data

Your data stays until you delete it. `captain-memo uninstall` removes the worker service, the CLI command and the `captain-memo@captain-memo` plugin, and keeps `~/.captain-memo`, so a reinstall picks up where you left off. `captain-memo uninstall --purge` also deletes `~/.captain-memo` (on Linux and macOS always that folder, even when `CAPTAIN_MEMO_DATA_DIR` points elsewhere). Uninstall moves `worker.env` to `worker.env.bak` (a `--system` install's `/etc/captain-memo` is deleted instead) and never deletes `~/.config/captain-memo`: delete that folder, which holds your API keys in `worker.env.bak`, the `~/captain-memo` clone, and the notes Captain Memo wrote under `~/.claude/projects/*/memory/` and `~/.claude/memory` to remove everything. Uninstall does not undo the changes to other tools' settings above, including the allow entry in `~/.claude/settings.json`. A plugin installed from Claude Code's plugin directory is removed in Claude Code's `/plugin` menu.

## Contact

Questions and reports: https://github.com/kalinbogatzevski/captain-memo/issues

Changes to this policy are made in this file; its git history shows every change.
