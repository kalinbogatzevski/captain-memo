---
name: guide
description: Use when the user types /captain-memo-setup:guide, or asks what Captain Memo is, what it would do with their data, or how to install it. Explains Captain Memo and its install choices from this file alone, and points the user to the project's install guide, which they run themselves.
---

# Captain Memo: what it is and how to install it

Answer from this file only. Do not fetch web pages, download anything or run commands for this skill: the user installs Captain Memo themselves from the project's install guide.

## What it is

Captain Memo is a local memory layer for AI coding tools. A background worker on the user's machine (a local service on 127.0.0.1:39888) keeps one searchable index (SQLite with full-text and vector search) of their memory files, skills and past sessions. Claude Code, Codex, Gemini CLI, Cursor, opencode and other MCP-capable tools share it, so what one tool learns, the others recall. A Claude Code plugin (an MCP server, hooks and skills) connects Claude Code to the worker; the installer registers it.

## What it reads, keeps and sends

- Reads: the AI tools' memory and instruction files (Markdown only), and their session files, which can hold names, emails and anything the user typed.
- Keeps: its index and session summaries on the user's machine, until the user deletes them. The author runs no server and receives nothing; there is no telemetry.
- Sends text only to the two services chosen during install:
  - the embedder, which turns text into vectors for search: Voyage AI (hosted, needs a key), a local model on the machine, or none (keyword search only);
  - the summarizer, which writes the session summaries: the user's Claude login (Anthropic), Codex (OpenAI), Antigravity (Google), an Anthropic API key, any OpenAI-compatible endpoint such as a local Ollama, or none.
  Local models or "none" for both: nothing leaves the machine.

The full privacy policy: https://github.com/kalinbogatzevski/captain-memo/blob/master/PRIVACY.md

## How to install

Give the user the install guide, https://github.com/kalinbogatzevski/captain-memo#install--pick-a-path, and say:

1. It needs git and Bun, and runs on Linux, macOS and Windows.
2. They run the guide's steps in their own terminal; the installer asks which embedder and summarizer to use (above), then sets up the worker and the Claude Code plugin.
3. They never paste an API key into this chat: a key typed here is sent with the conversation and kept in its transcript. The installer asks for it in their terminal.
4. Afterwards they quit Claude Code completely, start it again and run `/captain-memo:doctor`. This setup plugin can be removed then.

Help them choose between the options above if they ask; the guide's own text is the source of truth for the steps.
