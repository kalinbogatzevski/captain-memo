# Captain Memo setup

Captain Memo is a local-first memory layer for AI coding agents. One searchable index of your memory files, skills and past sessions lives on your machine (SQLite with full-text and vector search), and every coding tool that speaks MCP shares it: Claude Code, Codex, Gemini CLI, Cursor, opencode and others. What one tool learns, the others recall.

This plugin holds one skill and no code. Type `/captain-memo-setup:install` and Claude walks you through the install described in the project's README: it checks what your machine has, asks which embedder and summarizer to use, and installs the Captain Memo worker and its full Claude Code plugin from the project's GitHub releases. Each step that installs software waits for your yes.

- Project and install guide: https://github.com/kalinbogatzevski/captain-memo#install--pick-a-path
- What is stored, read and sent where: https://github.com/kalinbogatzevski/captain-memo/blob/master/PRIVACY.md
- License: Apache-2.0

## Where data goes

- This plugin: the install skill fetches the project's README and privacy policy from GitHub (github.com, raw.githubusercontent.com) and, once you say yes, the newest release. It sends no data of yours anywhere.
- Captain Memo, once installed, runs on your machine. It reads your AI tools' memory files and session files, which can hold names, emails and anything else you typed, and keeps its index of them on your machine until you delete it. The author runs no server and receives nothing.
- Text leaves your machine only to the two services you choose during setup: the summarizer (Anthropic, OpenAI through Codex, Google through Antigravity, or a local model) and the embedder (Voyage AI, or a local model). Choosing local models or "skip" for both sends nothing. Details: https://github.com/kalinbogatzevski/captain-memo/blob/master/PRIVACY.md

Once the full plugin is installed you can remove this one; nothing depends on it.
