---
name: setup
description: Use when the user types /captain-memo:setup or Captain Memo says it is not installed. Installs the Captain Memo worker on this machine (a git clone of the newest release, bun install, the headless installer), only when the user asks for it.
---

# Captain Memo — setup (install the worker)

Without the worker, the plugin keeps no memory: the worker is a local service on 127.0.0.1:39888 that holds it. This skill installs it. Run each step only because the user asked for this setup; ask before anything that installs software. What each choice below sends where is in https://github.com/kalinbogatzevski/captain-memo/blob/master/PRIVACY.md; link it when you ask.

## Steps

1. **Already installed?** Run `captain-memo --version` (also try `~/.local/bin/captain-memo --version`). If either prints a version, find the newest release (step 4). If the installed version is older, offer to update it; only after the user says yes, in the clone (`~/captain-memo`, checked as in step 5) run `git fetch --tags`, `git checkout <tag>` and `bun install`, then `./bin/captain-memo install --yes --user` (it reuses `worker.env` and restarts the worker), and go to step 6. Otherwise say Captain Memo is already installed, suggest `/captain-memo:doctor`, and stop.

   Also look for `~/.config/captain-memo/worker.env` or `worker.env.bak` (`%APPDATA%\captain-memo\` on Windows). If either exists, tell the user the installer will restore and reuse it (its summarizer, watch setting, API keys and hand-added settings); only the flags passed below override it. For a clean install they move that file away first.

2. **Prerequisites.** Run `git --version` and `bun --version`.
   - No git: ask the user to install git from their OS's package manager and stop.
   - No bun: show the official installer and run it ONLY after the user says yes:
     - Linux / macOS: `curl -fsSL https://bun.sh/install | bash`
     - Windows (PowerShell): `powershell -c "irm bun.sh/install.ps1 | iex"`

     Then use the full path it prints (`~/.bun/bin/bun`, `%USERPROFILE%\.bun\bin\bun.exe`) for the rest of this setup, since this shell's PATH is not refreshed.

3. **Ask, in ONE message:**
   - Embedder (turns text into vectors for search):
     - `voyage-hosted`: sends the text of memory files, skills, plugin manifests, session summaries and saved notes, and the user's prompts and searches as queries, to Voyage AI (api.voyageai.com), unredacted unless `CAPTAIN_MEMO_EMBED_REDACT=1` is set in `worker.env`. Needs a Voyage API key.
     - `local-sidecar`: embeds on this machine, so the embedder sends no text anywhere. Installing it downloads Python packages (PyPI) and the model (Hugging Face); the sidecar may check Hugging Face for a newer model when it starts. Linux and Windows only, needs Python 3.11+, about 6 GB of disk, and an AVX2 CPU for usable speed.
     - `skip`: no semantic search for now; keyword search still works.
   - Summarizer (writes the session observations): the session events of Claude Code and of the other AI tools Captain Memo reads go to that provider, and so do the summaries (grouped by theme in the background) and notes saved with `remember` (to name them). Options: `claude-oauth` (the user's Claude login), `codex` (ChatGPT via Codex CLI), `agy` (Google account via Antigravity CLI), `claude-code`, `anthropic` (needs an Anthropic API key), or `openai-compatible` with `--openai-endpoint <url>` (for example a local Ollama at `http://localhost:11434/v1/chat/completions`, where nothing leaves the machine). With no preference and no earlier `worker.env`, leave it out: the installer picks the first of Claude, Codex and agy that is logged in on this machine (Claude if none is). `skip` turns the summarizer off: nothing is sent to any provider, session events stay queued on this machine and no observations are made.
   - Whether to skip any of the installer's defaults:
     - watching Markdown memory and instruction files: those of every AI tool it finds, plus the `AGENTS.md`/`CLAUDE.md`-style files of each repository directly under `~/projects`, `~/code`, `~/src`, `~/dev`, `~/repos`, `~/work` and `~/git` (`--watch none` to skip);
     - connecting the other AI tools on this machine to the worker (`--no-cross-ai` to skip): it adds Captain Memo's MCP server and a skill or rule file to each, adds hooks to Codex, Gemini CLI and Kimi, pre-approves Captain Memo's tools in Codex, Gemini CLI, Kimi and Mistral Vibe, and in opencode adds OpenRouter and local-model providers and a `captain-auto` agent that edits, runs shell commands and fetches the web without asking;
     - allowing Captain Memo's MCP tools in `~/.claude/settings.json` (`--no-grant-permissions` to skip).

     Say that no flag turns off two more reads; the user can do it afterwards in `worker.env`: the session files of Codex, agy, Gemini CLI, Kimi, opencode and Mistral Vibe (`CAPTAIN_MEMO_CAPTURE_CODEX=0`, `_AGY`, `_GEMINI`, `_KIMI`, `_OPENCODE`, `_VIBE`), and indexing of `SKILL.md` files and plugin manifests (empty `CAPTAIN_MEMO_WATCH_SKILLS=` and `CAPTAIN_MEMO_WATCH_CAPABILITIES=`).

   **API keys.** A key typed into this chat becomes part of the conversation: it is sent to Anthropic with it, kept in the session transcript, and visible in the process list while the installer runs. Offer this first: install without `--voyage-key` / `--anthropic-key`, then the user adds `CAPTAIN_MEMO_EMBEDDER_API_KEY=<key>` (or `ANTHROPIC_API_KEY=<key>`) to `worker.env` in their own editor and runs `captain-memo restart`. If they paste a key anyway, put it only on the install command line, never echo it back, never write it anywhere else.

4. **Newest release.** Run `git ls-remote --tags --refs https://github.com/kalinbogatzevski/captain-memo 'v*'` and take the highest `vX.Y.Z` (numeric compare; skip any tag with a suffix such as `-rc1`).

5. **Clone and install.** The folder is `~/captain-memo` (`%USERPROFILE%\captain-memo` on Windows). If it exists and is not a clone of github.com/kalinbogatzevski/captain-memo (`git -C ~/captain-memo remote get-url origin`), stop and tell the user; never delete or overwrite it. If it is that clone, `git -C ~/captain-memo fetch --tags` and `git -C ~/captain-memo checkout <tag>` instead of cloning.

   ```bash
   git clone --branch <tag> https://github.com/kalinbogatzevski/captain-memo ~/captain-memo
   cd ~/captain-memo && bun install
   ./bin/captain-memo install --yes --user --embedder <embedder> [--summarizer <summarizer>] [--openai-endpoint <url>] [--voyage-key <key>] [--anthropic-key <key>] [--watch none] [--no-cross-ai] [--no-grant-permissions]
   ```

   Windows (PowerShell): the same clone into `$env:USERPROFILE\captain-memo`, then `bun install` and `bun .\bin\captain-memo install --yes ...` with the same flags.

6. **Finish.** Tell the user to quit Claude Code completely and start it again (the plugin's MCP server and hooks load at start), then run `/captain-memo:doctor`.

## If a step fails

Show the installer's own output; it names the unmet requirement and the fix. Do not retry with different flags without asking. The full manual path is in the README: https://github.com/kalinbogatzevski/captain-memo#install--pick-a-path
