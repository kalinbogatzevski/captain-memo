# Captain Memo setup

Captain Memo is a local-first memory layer for AI coding agents. One searchable index of your memory files, skills and past sessions lives on your machine (SQLite with full-text and vector search), and every coding tool that speaks MCP shares it: Claude Code, Codex, Gemini CLI, Cursor, opencode and others. What one tool learns, the others recall.

This plugin holds one skill and no code. Type `/captain-memo-setup:guide` and Claude explains what Captain Memo does, what it reads, keeps and sends, and which install choices you have, then gives you the install guide to run in your own terminal. The skill downloads nothing and runs nothing.

- Project and install guide: https://github.com/kalinbogatzevski/captain-memo#install--pick-a-path
- What is stored, read and sent where: https://github.com/kalinbogatzevski/captain-memo/blob/master/PRIVACY.md
- License: Apache-2.0

## Where data goes

- This plugin: sends nothing and fetches nothing; its skill answers from its own text.
- Captain Memo, once installed, runs on your machine. It reads your AI tools' memory files and session files, which can hold names, emails and anything else you typed, and keeps its index of them on your machine until you delete it. The author runs no server and receives nothing.
- Text leaves your machine only to the two services you choose during setup: the summarizer (Anthropic, OpenAI through Codex, Google through Antigravity, or a local model) and the embedder (Voyage AI, or a local model). Choosing local models or "skip" for both sends nothing. Details: https://github.com/kalinbogatzevski/captain-memo/blob/master/PRIVACY.md

Once the full plugin is installed you can remove this one; nothing depends on it.
