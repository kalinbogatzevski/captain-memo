---
name: setup
description: Use when the user types /captain-memo:setup or Captain Memo says it is not installed. Installs the Captain Memo worker on this machine (a git clone of the newest release, bun install, the headless installer), only when the user asks for it.
---

# Captain Memo — setup (install the worker)

The plugin alone (hooks, MCP tools, skills) does nothing without the worker: a local service on 127.0.0.1:39888 that keeps the memory. This skill installs it. Run each step only because the user asked for this setup; ask before anything that installs software.

## Steps

1. **Already installed?** Run `captain-memo --version` (also try `~/.local/bin/captain-memo --version`). If either prints a version, say Captain Memo is already installed, suggest `/captain-memo:doctor`, and stop.

2. **Prerequisites.** Run `git --version` and `bun --version`.
   - No git: ask the user to install git from their OS's package manager and stop.
   - No bun: show the official installer and run it ONLY after the user says yes:
     - Linux / macOS: `curl -fsSL https://bun.sh/install | bash`
     - Windows (PowerShell): `powershell -c "irm bun.sh/install.ps1 | iex"`

     Then use the full path it prints (`~/.bun/bin/bun`, `%USERPROFILE%\.bun\bin\bun.exe`) for the rest of this setup, since this shell's PATH is not refreshed.

3. **Ask, in ONE message:**
   - Embedder (turns text into vectors for search):
     - `voyage-hosted`: Voyage AI's API (api.voyageai.com). Needs a Voyage API key.
     - `local-sidecar`: runs on this machine, nothing leaves it. Linux and Windows only, needs Python 3.11+ and about 6 GB of disk.
     - `skip`: no semantic search for now; keyword search still works.
   - Summarizer (writes the session observations): `claude-oauth` (your Claude login), `codex` (ChatGPT via Codex CLI), `agy` (Google account via Antigravity CLI), `claude-code`, `anthropic` (needs an Anthropic API key), or `skip`. With no preference, leave it out: the installer picks the first of Claude, Codex and agy that is logged in on this machine.

4. **Newest release.** Run `git ls-remote --tags --refs https://github.com/kalinbogatzevski/captain-memo 'v*'` and take the highest `vX.Y.Z` (numeric compare; skip any tag with a suffix such as `-rc1`).

5. **Clone and install.** The folder is `~/captain-memo` (`%USERPROFILE%\captain-memo` on Windows). If it exists and is not a clone of github.com/kalinbogatzevski/captain-memo (`git -C ~/captain-memo remote get-url origin`), stop and tell the user; never delete or overwrite it. If it is that clone, `git -C ~/captain-memo fetch --tags` and `git -C ~/captain-memo checkout <tag>` instead of cloning.

   ```bash
   git clone --branch <tag> https://github.com/kalinbogatzevski/captain-memo ~/captain-memo
   cd ~/captain-memo && bun install
   ./bin/captain-memo install --yes --embedder <embedder> [--summarizer <summarizer>] [--voyage-key <key>] [--anthropic-key <key>]
   ```

   Windows (PowerShell): the same clone into `$env:USERPROFILE\captain-memo`, then `bun install` and `bun .\bin\captain-memo install --yes ...` with the same flags.

   A key goes on that one command line only: never echo it back, never write it anywhere else. The installer stores it in `worker.env` (owner-only).

6. **Finish.** Tell the user to quit Claude Code completely and start it again (the plugin's MCP server and hooks load at start), then run `/captain-memo:doctor`.

## If a step fails

Show the installer's own output; it names the unmet requirement and the fix. Do not retry with different flags without asking. The full manual path is in the README: https://github.com/kalinbogatzevski/captain-memo#install--pick-a-path
