---
name: install
description: Use when the user types /captain-memo-setup:install, or asks to install, set up or update Captain Memo. Walks the user through the install in the project's README, asking before each step that installs software.
---

# Install Captain Memo

Captain Memo is a background worker (a local service on 127.0.0.1:39888 that holds the memory index) plus a Claude Code plugin (MCP server, hooks and skills) that talks to it. This setup plugin holds neither; this skill installs both from the project's own instructions.

## Steps

1. **Read the instructions.** Fetch https://raw.githubusercontent.com/kalinbogatzevski/captain-memo/master/README.md and read its sections "Requirements" and "Install — pick a path" (and the one for the user's OS: macOS, Windows). Follow them as written; they are the source of truth, not this skill. Also fetch https://raw.githubusercontent.com/kalinbogatzevski/captain-memo/master/PRIVACY.md.

2. **Already installed?** If the `captain-memo` command answers with a version, tell the user, offer the README's "Updating" steps instead, and stop unless they want the update.

3. **Prerequisites.** Check for the tools the README's Requirements section names. For any that is missing, link that tool's own install page and wait for the user to install it; do not install it yourself.

4. **Ask, in one message**, the choices the README's wizard section lists: which embedder (hosted, local, or none), which summarizer (or none), and whether to skip the cross-AI wiring, the file watching or the permission grant. For each choice say, from PRIVACY.md, what it sends where. Never ask the user to paste an API key into the chat: a key typed here is sent with the conversation and kept in its transcript. They add it to the worker's config file in their own editor afterwards, as the README says.

5. **Install**, after the user says yes: the README's clone-and-install steps for their OS, at the newest release tag, with the flags that match their answers. Show each command before you run it.

6. **Finish.** Tell the user to quit Claude Code completely and start it again (the full plugin loads at start), then run `/captain-memo:doctor`. This setup plugin can be removed then.

## If a step fails

Show the installer's own output; it names the unmet requirement and the fix. Do not retry with other flags without asking.
