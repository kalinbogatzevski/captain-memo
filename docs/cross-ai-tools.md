# Captain Memo across AI tools (Codex, Cursor, Gemini CLI, Antigravity, goose, opencode, Mistral Vibe, Kimi CLI, VS Code, JetBrains, Claude Desktop, …)

Captain Memo's worker is an **agent-agnostic local HTTP service**, and it ships an **MCP server**. So
*any* MCP-speaking AI coding tool can share the **same local memory corpus** — the same one Claude Code
populates. Point several tools at one worker and context one tool learned becomes available to the others.

## Which surface gives you what

Captain Memo's reach depends on the surface you work in, because passive capture and
auto-injection need a hook or an on-disk transcript — neither of which a GUI chat app has.

| Surface | Read/write | Observe | Auto-inject | Setup |
|---|---|---|---|---|
| **Claude Code** — CLI, IDE extension | Yes | Yes | Yes | install the plugin |
| **Claude Code** — desktop-app Code tab | Yes | Unverified¹ | Unverified¹ | install the plugin |
| **Codex CLI** | Yes | Yes — native hooks when enabled, rollout fallback otherwise | Yes — native hooks | `captain-memo connect codex` |
| **Gemini CLI** | Yes | Yes — native hooks when supported, transcript fallback otherwise | Yes — native hooks | `captain-memo connect gemini` |
| **Kimi CLI** | Yes | Yes — native hooks on 1.28+, transcript fallback otherwise | No — as of Kimi CLI 1.52.0 a prompt hook's output does not reach the model | `captain-memo connect kimi` |
| **Antigravity (`agy`)** | Yes | Yes — transcript capture | No | `captain-memo connect agy` |
| **opencode** | Yes | Yes — transcript capture | No | `captain-memo connect opencode` |
| **goose** | Yes | No | No | `captain-memo connect goose` (tools only; no skill is installed) |
| **Cursor** | Yes | No | No | `captain-memo connect cursor` |
| **Mistral Vibe** | Yes | No | No | `captain-memo connect vibe` |
| **VS Code** (Copilot agent mode) | Yes | No | No | `captain-memo connect vscode` |
| **JetBrains** (AI Assistant) | Yes, once you add the server in the IDE | No | No | `captain-memo connect jetbrains` writes a snippet to paste |
| **Claude Desktop chat app** | Yes | No | No | `captain-memo connect claude-desktop` |

¹ *Unverified.* Observe/auto-inject need the worker to read the Code tab's on-disk transcripts, and
nothing here confirms that they land in `~/.claude/projects` (`CAPTAIN_MEMO_TRANSCRIPTS_DIR`) like the
CLI's do: the desktop app may keep them under its own data directory, which the worker does not read.
Treat the Code tab's observe/auto-inject as unverified — the CLI and IDE-extension rows are unaffected.

**Work in Claude Code (CLI/IDE extension) and you get everything; the chat app gives you tools only.**

**The work board.** Claude Code, Codex and Gemini claim the files they edit for you, and a live claim blocks another such session's edit or upload of that file (for Codex and Gemini the blocking works on Linux; see the [README](../README.md)). Every other tool reaches the board only by calling `work_set`, and is never blocked.

One command covers a whole tool family, not one surface: `~/.codex/config.toml` is shared by
the Codex CLI, the VS Code extension and the Codex desktop app, and all three write their
transcripts to the same `~/.codex/sessions/`, so `connect codex` wires and observes all of them.
Native-hook auto-injection is guaranteed only where the Codex host executes `~/.codex/hooks.json`;
the shared rollout reader still observes the other surfaces.

Codex keeps all of that in `$CODEX_HOME` when the variable is set and in `~/.codex` otherwise; every `~/.codex` path
on this page means that directory. `connect codex` and `captain-memo doctor` follow it from your shell: the MCP registration,
the tool approvals, `hooks.json` and the skill all go where Codex reads them. A `CODEX_HOME` that points at a directory that does not exist
makes `connect codex` report failed and write nothing, because Codex itself refuses to start with it (it does not create the
directory for you); create the directory or fix the variable, then run it again. The worker's start-up refresh of the
approvals follows it only if the worker's own environment has it, so put `CODEX_HOME` in `worker.env` as well (`doctor` warns
when your shell and `worker.env` name different folders). Not yet following `CODEX_HOME`: the
transcript reader (`sessions/`), the skill and memory indexing, and the post-update refresh of the installed skill copies.

It's two pieces per tool:

1. **Register the MCP server** → the tool gets memory recall, `list_skills` / `recommend_skills` / `load_skill`,
   `list_capabilities` / `recommend_capabilities` / `get_capability`,
   the work-coordination tools `work_set`/`work_active`/`work_clear`, and the homework tools
   `todo_add`/`todo_list`/`todo_claim`/`todo_unclaim`/`todo_done`. The MCP server is a
   thin stdio bridge that talks to your running worker on `http://localhost:39888`, so every tool reuses
   the **same worker and corpus** — nothing is duplicated.
2. **Install the skill** (`skills/captain-memo/SKILL.md`) into the tool's skills/rules directory → it
   tells the model *when* to recall and when to ask Captain Memo for a specialized skill.

Captain Memo imports each discovered `SKILL.md` losslessly into a first-class SQLite registry while
also indexing searchable chunks. The row keeps its CLI provenance, content hash, and portability
warnings. Because it lives in `meta.sqlite3`, ordinary backup/restore includes it automatically.

Humans can browse the same repository with `captain-memo skill list` (or add `--source codex` and
`--json`). Connected AIs call `list_skills` for the local catalog, then `load_skill` with a returned
`doc_id`; `recommend_skills` is the task-ranked route when browsing everything would be wasteful.

This is also a project milestone: it is the first Captain Memo feature built with Codex rather than
Claude, with Captain Memo's shared memory supplying the accumulated architecture, decisions,
conventions, and release process instead of requiring the maintainer to explain them again.

Plugin wrappers remain runtime-specific. Captain Memo publishes only a secret-free capability card
(descriptions, operation/interface names, and runtime ownership), never executable plugin content or
environment values. That lets Codex discover that Nano Banana can generate an image on Gemini, for
example, and see which runtime owns it instead of claiming the extension was imported into Codex. The
descriptor is not executable: the task has to be run through that runtime.

The MCP tools provide recall, persistence, skill/capability discovery, and coordination. Capture is
automatic: Captain Memo installs useful native lifecycle hooks for Codex, Gemini CLI, and Kimi when
the installed CLI advertises support, while keeping the existing transcript/rollout source armed as
a compatibility fallback. A session is considered native only after its PostToolUse event reaches
the worker, so an untrusted, disabled, or broken hook cannot silently turn fallback capture off.

### Native hook compatibility

| Runtime | Native contract used | Captain Memo behavior |
|---|---|---|
| Codex CLI | Stable `hooks` feature; `UserPromptSubmit`, `PostToolUse`, `Stop`, plus `SessionStart` (working rules and the open homework) and `PreToolUse` (work-board guard) | Probes `codex features list`; installs only when the effective value is `true`. Older or explicitly disabled installs keep rollout capture. Review the managed hooks once in `/hooks`. |
| Gemini CLI | Experimental hooks; `BeforeAgent`, `AfterTool`, `AfterAgent`, plus `SessionStart` (working rules and the open homework) and `BeforeTool` (work-board guard) | Probes `gemini hooks --help`, then reads `gemini --version` to pick the switch: `tools.enableHooks` and `hooksConfig.enabled` always, `hooks.enabled` only on 0.24-0.25 (the releases that need it; 0.26+ reject it with "Expected array" on every start). Re-running connect removes a `hooks.enabled` an older connect wrote. Preserves foreign hook groups. Older releases keep transcript capture. |
| Kimi CLI | Beta hooks introduced in 1.28.0; `UserPromptSubmit`, `PostToolUse`, `Stop` | Version-gated because Kimi exposes no feature-list command. Older releases keep transcript capture. |
| Antigravity (`agy`) | Hooks exist in 1.1.11, but documented `PostToolUse` omits tool input and result | Keeps its persisted conversation capture; installing a lossy native hook would produce worse observations. |
| Ollama | Model server/API with tool calling, not an agent lifecycle host | No direct hook is installed. Captain Memo observes the host agent (for example Kimi or opencode) that runs the Ollama-backed loop. |

The detailed contract audit and upgrade rules live in
[Native lifecycle capture](native-lifecycle-capture.md).

**The fast path: `captain-memo connect`.** Every tool below except JetBrains can be wired automatically (for JetBrains it writes a snippet you paste in the IDE) —
`captain-memo connect` detects every installed tool and wires all of them in one shot;
`captain-memo connect --list` shows what's detected without changing anything;
`captain-memo connect <tool>` wires just one (`codex | gemini | agy | goose | cursor | opencode | vibe | kimi | vscode | jetbrains | claude-desktop`).
The manual steps in each section below are what `connect` does under the hood, for tools that don't have
one, want to inspect the exact config, or are on an unsupported OS.

**Added an AI tool *after* installing Captain Memo?** Just re-run `captain-memo connect` — it re-detects and
wires anything new (e.g. you had Claude Code, then installed `agy` → `captain-memo connect agy`). It's
idempotent: re-running never duplicates or clobbers your existing config.

## Codex CLI

```bash
# 1. register the MCP server (stdio → your local worker)
codex mcp add captain-memo -- bun /path/to/captain-memo/plugin/dist/mcp-server.js
codex mcp list   # confirm: captain-memo  enabled

# 2. install the skill
mkdir -p ~/.codex/skills/captain-memo
cp /path/to/captain-memo/skills/captain-memo/SKILL.md ~/.codex/skills/captain-memo/SKILL.md
```

Codex loads the skill automatically and will call `search_all` on its own. Verified live: Codex
recalled an observation that Claude Code had captured, from the same worker.

On current Codex versions, `captain-memo connect codex` also merges five managed commands into
`~/.codex/hooks.json`. The prompt hook (`UserPromptSubmit`) injects recall automatically, `PostToolUse` feeds
observations without waiting for the rollout to go idle, `Stop` flushes the session, `SessionStart` sends
the working rules and the open homework (again after `/compact`), and `PreToolUse` is the work-board guard. Gemini gets the same
five as `BeforeAgent`, `AfterTool`, `AfterAgent`, `SessionStart` and `BeforeTool`; Kimi gets three
(`UserPromptSubmit`, `PostToolUse`, `Stop`). Foreign hooks and top-level settings are preserved. Codex asks
you to review newly discovered hooks once in `/hooks` ("Trust all and continue"); until you do they do not
run, and until a Captain Memo hook actually succeeds, rollout capture remains active. Run
`captain-memo connect` again after upgrading from a release before 0.51.0 to add the newer `SessionStart` (0.50.0)
and `PreToolUse` (0.51.0) hooks.

**Registering the server is not enough to make it work non-interactively — `captain-memo connect
codex` also pre-approves the tools, and here is why.** Codex gates every MCP tool call behind an
approval elicitation. In the TUI you answer it; under `codex exec` there is no one to answer, so the
call is rejected in ~13 ms with `user cancelled MCP tool call`. The failure is silent in the worst
way: the skill still loads and still tells the model to recall, so the agent believes it has memory,
gets none, and carries on. Anyone scripting `codex exec` in CI or a pipeline hits this.

The approval is stored **per tool** in `~/.codex/config.toml`, in codex's own shape — it is exactly
what codex writes when you pick *"Always allow"* in the TUI:

```toml
[mcp_servers.captain-memo.tools.search_all]
approval_mode = "approve"
```

`connect codex` appends one such block per tool, adding only headers that are absent so your
config.toml is never rewritten or reflowed. Note there is **no server-level switch**: a
`[mcp_servers.captain-memo] approval_mode = …` is rejected by `codex --strict-config` as an unknown
field, which is why it has to be enumerated.

**A release that adds a tool does not leave it unapproved.** Each time the worker starts (every
update ends in a start) it appends the blocks that are missing, the same way and under the same
rules as `connect codex`: only where `[mcp_servers.captain-memo]` is already in config.toml (it never
creates the file and never registers a server you did not connect), only blocks whose header is
absent (a tool you already have a block for — whatever its `approval_mode` — is left alone), and one
log line in the worker log when it adds something. `captain-memo doctor` compares the file with the
tool list and warns, naming the tools, when one has no approval; `captain-memo connect codex` fixes
it at once. Set `CAPTAIN_MEMO_CODEX_APPROVALS=0` in `worker.env` to stop the worker doing this.

Do **not** reach for `--dangerously-bypass-approvals-and-sandbox` for this. It disables approvals
*and* the sandbox for everything in that run, which is a far larger grant than "let captain-memo read
my memory", and `-a never` / `approval_policy = "never"` do not help — the MCP elicitation is a
separate gate from the shell-command approval policy.

## Cursor

Add to `.cursor/mcp.json` (project) or the global MCP settings:

```json
{ "mcpServers": { "captain-memo": { "command": "bun", "args": ["/path/to/captain-memo/plugin/dist/mcp-server.js"] } } }
```

Then drop the skill body into `.cursor/rules/captain-memo.md` (Cursor reads project rules).

## Claude Desktop (chat app)

    captain-memo connect claude-desktop

Writes an `mcpServers` entry into `claude_desktop_config.json` (Windows: `%APPDATA%\Claude\`,
Roaming). Restart the app afterwards.

The entry names an **absolute** path to the `bun` binary. This is not cosmetic: the app launches
configured servers with a minimal PATH, so a bare `bun` works in your terminal and fails inside
the app — and it fails silently, with the server simply never starting.

Recall here is **tool-driven**: the chat app has no hook surface, so the model must choose to
search rather than having memory injected for it. There is also no passive capture — nothing
observes the conversation. Both are structural, not missing features.

## Gemini CLI

Register the MCP server in Gemini's settings (`~/.gemini/settings.json` `mcpServers`), same command/args,
and place the skill text in `GEMINI.md`.

When `gemini hooks --help` confirms support, `connect gemini` also installs `BeforeAgent`, `AfterTool`,
`AfterAgent`, `SessionStart` (the working rules and the open homework) and `BeforeTool` (the work-board guard, for `write_file`,
`replace` and `run_shell_command`) commands in that same settings file. It enables Gemini's two currently
required experimental flags and preserves unrelated settings and hooks. Unsupported versions remain fully
usable through MCP plus the existing session transcript reader.

Current gemini-cli (0.61 and later) writes sessions as `.jsonl`; capture reads both formats, and reads only
the part of a session that is new since the last read.

## Antigravity CLI (agy)

`agy` is the successor to the Gemini CLI. It reuses
`~/.gemini/` but keeps its **own** MCP config at `~/.gemini/config/mcp_config.json`, and there is no `agy mcp add`
subcommand — so `captain-memo connect agy` writes that file directly, merging:

```json
{ "mcpServers": { "captain-memo": { "command": "bun", "args": ["/path/to/captain-memo/plugin/dist/mcp-server.js"] } } }
```

(the same top-level `mcpServers` stdio shape as Cursor's, verified against agy 1.1.0), and drops the skill in
`~/.gemini/skills/`. agy's Google sign-in is a **separate keyring OAuth**, independent of this wiring. Once wired
and signed in, an `agy` session discovers captain-memo's full memory toolset.

Agy 1.1.11 has named lifecycle hooks, but its documented PostToolUse event carries only step/error
metadata rather than the executed tool input and result. Captain Memo therefore keeps the conversation
database reader instead of advertising a lower-fidelity native observation path.

## goose

[goose](https://github.com/block/goose) is Block's open-source coding agent. It loads MCP servers as
**extensions**, and there is no non-interactive way to register one: `goose configure` is a TUI that takes
no arguments, `goose plugin install` only accepts git repositories, and `goose mcp <SERVER>` runs a *bundled*
server. So `captain-memo connect goose` edits goose's `config.yaml` directly, merging one entry under the
top-level `extensions:` map:

```yaml
extensions:
  captain-memo:
    name: captain-memo
    cmd: bun
    args:
      - /path/to/captain-memo/plugin/dist/mcp-server.js
    enabled: true
    envs: {}
    type: stdio
    timeout: 300
```

Your other extensions and goose's own top-level keys (`GOOSE_PROVIDER`, `GOOSE_MODEL`, …) are preserved;
re-running reports `already registered` and leaves the file byte-identical. Comments are not preserved —
any parse-then-write round-trip loses them, and goose authors this file itself via `goose configure`.

**Where the file lives depends on the OS**, because goose resolves it through the `etcetera` crate's
per-platform app strategy:

| Platform | `config.yaml` |
|---|---|
| Linux | `$XDG_CONFIG_HOME/goose/` → `~/.config/goose/` |
| macOS | `~/Library/Application Support/Block.block.goose/` |
| Windows | `%APPDATA%\Block\goose\config\` |
| any | `$GOOSE_PATH_ROOT/config/` when that variable is set to an **absolute** path (it overrides all of the above; goose ignores relative values, and so do we) |

`connect goose` probes all of these and uses whichever already exists, falling back to the platform default
for a first-time write. Verified on goose 1.45.0: `goose info` reports the Linux path exactly. The macOS and
Windows layouts are derived from goose's `paths.rs` and etcetera's sources, not observed on a real machine
— which is precisely why it probes rather than trusting one answer.

**The skill is deliberately not installed.** `goose skills list` shows goose reads `~/.claude/skills/`, which
is Claude Code's directory — Claude Code already gets this skill from the plugin install, so writing there to
serve goose would plant a second copy in another tool's skill set. `connect goose` reports `skill skipped`
rather than reaching into a neighbour's config.

## opencode

opencode (MIT, model-agnostic) has no `mcp add` CLI — MCP servers, providers, and agents are all
config-file. `captain-memo connect opencode` merges `~/.config/opencode/opencode.json`: the
`captain-memo` MCP server, an `openrouter` provider (API key written as the `{env:OPENROUTER_API_KEY}`
*reference*, never a literal secret), a local runtime provider (Ollama by default; `--local-provider
vllm|lmstudio` picks another), and a permissive `captain-auto` agent for unattended sessions. The skill
is copied to `~/.config/opencode/skills/captain-memo/SKILL.md`.

## Mistral Vibe

Vibe (Apache-2.0, EU-sovereign — Devstral) reads MCP servers from `~/.vibe/config.toml` as
`[[mcp_servers]]` array-of-tables. `captain-memo connect vibe` appends one managed, marker-delimited
block — it never rewrites the rest of your TOML. Skill copied to
`~/.vibe/skills/captain-memo/SKILL.md`.

## Kimi CLI

Kimi CLI (Moonshot AI, Apache-2.0) keeps MCP servers in `~/.kimi/mcp.json` and providers/models in
`~/.kimi/config.toml`. `captain-memo connect kimi` does both: it registers the MCP server
(`kimi mcp add captain-memo -- …`) **and** writes a managed, marker-delimited block into `config.toml` — a
**local Ollama provider** plus one `[models."<id>"]` alias per model from `ollama list`. So Kimi runs
**entirely on your own machine: no Moonshot key, no `/login`** — and `kimi -m "<id>"` reaches every model
you've pulled. Foreign tables in your TOML are never touched, and re-running is idempotent (newly pulled
models simply appear). Skill copied to `~/.kimi/skills/captain-memo/SKILL.md`.

Kimi 1.28.0 and newer also receive a managed `[[hooks]]` block for immediate PostToolUse observation
capture and Stop flushing. It includes a UserPromptSubmit hook too, but as of Kimi CLI 1.52.0 only a block
decision from a prompt hook is read, so its recall output does not reach the model: Kimi recalls through the MCP tools. Older Kimi releases keep the transcript reader;
re-running `connect kimi` after an upgrade adds the native path automatically. The transcript reader also
reads Kimi 2.x sessions, from `<home>/sessions/*/*/agents/main/wire.jsonl` (`~/.kimi-code`, or `$KIMI_CODE_HOME`);
sub-agent transcripts are not captured yet.

The managed block writes `max_context_size = 131072` for the models it manages (kimi compacts its
conversation when its tokens plus a 50,000-token reserve reach that size, so a small value leaves no room
for your prompt) and `api_key = "ollama"` (kimi 1.48 requires the field even for a local server). It never
edits a provider or model table of yours, and it names any model table of yours below about 70,000, which
you have to raise yourself. Re-run `captain-memo connect kimi` to update the managed block.

Honest about capability, by design:

- **No local Ollama models ⇒ no managed Ollama provider/model block is written** (a `base_url`-only
  block would claim a capability you don't have). On Kimi 1.28+, `config.toml` may still receive the
  independent native-hooks block. It tells you to pull a chat model and re-run for local inference.
- The root **`default_model` is kept only if it still resolves** to a declared alias — so an `ollama rm`
  can't leave Kimi pointing at a model that's gone (bare `kimi` would die with *"LLM not set"* while the
  installer claimed success).
- An **embedding model is never chosen as the default.** `ollama list` returns embedders (Captain Memo's
  own docs tell you to pull one for the embedder backend) and an embedder cannot chat.

> Note: `default_model` is a **root** TOML key — it must precede every `[section]`, or TOML makes it a key of
> the preceding table and Kimi reports *"LLM not set"*. `connect kimi` always emits it in the right place.

### Kimi 2.x (kimi-code)

kimi 2.x (`kimi --version` prints `2.x.y`) is a rewrite that keeps the command name `kimi` but not the 1.x files: its home is
`$KIMI_CODE_HOME`, else `~/.kimi-code`; it has no `kimi mcp` command and never reads `~/.kimi`. `captain-memo connect kimi` takes
the machine for 2.x when `kimi --version` reports major 2 or higher (when no version can be read, when that home exists), and also
configures a 2.x home that sits beside a 1.x `kimi`. In that home it edits three things and prints each write with its reason:

- `mcp.json`: merges the `captain-memo` stdio server into `mcpServers`. Every other server and top-level key keeps its value and
  order, an entry `kimi migrate` copied from 1.x is updated in place, and a file kimi itself would reject (not JSON, not an object)
  is refused and left untouched.
- `config.toml`: appends the managed `[[hooks]]` block (kimi 2.x accepts exactly `event`, `matcher`, `command`, `timeout` per hook)
  and **one allow rule for our server only**: `[[permission.rules]]`, `decision = "allow"`, `pattern = "mcp__captain-memo__*"`. Kimi's
  default mode asks before every MCP tool call, so without the rule each recall waits on a prompt, the same reason
  `connect codex` writes Codex's per-tool approvals. It is idempotent, no other rule is touched, and your own **deny and ask rules
  still win**: kimi evaluates them before any allow. If your file writes `rules` as a static array, connect leaves it alone and
  prints the rule to add by hand.
- `skills/captain-memo/SKILL.md`.

Coming from 1.x: run `kimi` once first (it offers `kimi migrate`), then `connect kimi`. Connect puts its `[[hooks]]` block into the
2.x `config.toml`, and kimi's migration keeps that file's own `hooks` when it already has some, so hooks of your own in the 1.x
config would not be carried over (kimi records it as a config conflict). Providers, models and MCP servers are unaffected: the
migration merges them into the existing `config.toml` and `mcp.json`, and our `captain-memo` entry wins on a name clash.

On 2.x a `UserPromptSubmit` hook's plain stdout is added to the user turn, so recall reaches the model there (1.x drops it). Its sessions are
captured from `<home>/sessions/*/*/agents/main/wire.jsonl`; a host that captured 1.x and later gets 2.x does not
summarize every 2.x session newer than the 1.x cutoff in one burst: the 2.x folder starts from "now" when it first appears. Not done
yet: the 1.x provider block (2.x needs an `api_key` or `api_key_env` per provider, so
pick its model inside kimi). Every shape above comes from kimi-code 2.2.0's source; nothing has been run against a real 2.x yet.

## VS Code (Copilot agent mode)

VS Code's MCP support is GA and auto-wireable. `captain-memo connect vscode` merges `mcp.json` in VS Code's
user folder — note the top-level key is `servers`, not `mcpServers` like the other tools. The skill is copied
to `prompts/captain-memo.instructions.md` in the same folder. That folder is `~/.config/Code/User` on Linux,
`~/Library/Application Support/Code/User` on macOS and `%APPDATA%\Code\User` on Windows, which is where
VS Code's documentation puts its user settings. Only the Linux path has been seen on a real machine; the macOS
and Windows ones follow the documentation. Before 0.57.2 `connect vscode` wrote the Linux path on every OS, so
a file it left there on Windows or macOS is not read by VS Code and can be deleted.

## JetBrains (AI Assistant / Junie)

JetBrains configures MCP **in-IDE only** (Settings | Tools | AI Assistant | MCP) — there's no
programmatic config file to auto-wire. `captain-memo connect jetbrains` is honest about that: it writes
a paste-ready `mcpServers`-shaped snippet to `~/.config/JetBrains/captain-memo-mcp.json` (the shape
JetBrains' import expects) and copies the skill to `~/.config/JetBrains/captain-memo.md`, but you paste
the snippet in yourself.

---

**One worker, many tools.** Start the worker once (`captain-memo` installs it as a service); every tool
above connects to `localhost:39888`. They share recall; they do not each run their own store.
