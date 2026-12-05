# Claude Code status line (captain-aware)

An example status line for Claude Code. It does two jobs:

1. It draws the line: machine, checkout, session, model, context, account, spend, the 5-hour
   and 7-day rate-limit windows, and the Claude Code and captain-memo versions.
2. It writes the account's rate-limit figures to `<account dir>/rate-limits.json`, which is
   where `captain-memo accounts pick` gets them. Without this file every account reads
   "unknown", and the pick falls back to your own account if it is logged in; otherwise it
   exits 3.

It is not installed by `captain-memo install` and not part of the plugin: copy it yourself.
It needs `bash`, `jq` and GNU `date`, `stat` and `find`. `curl` (captain segment) and `git`
(branch segment) are optional; without them that segment is left out. It is written for Linux and Git Bash on
Windows; it has not been tried on macOS, whose BSD `date` and `stat` take other flags.

## Install

```bash
cp extras/statusline/statusline-command.sh ~/.claude/statusline-command.sh
chmod +x ~/.claude/statusline-command.sh
```

This replaces any `~/.claude/statusline-command.sh` you already have, including one built
from [docs/statusline-integration.md](../../docs/statusline-integration.md). Back yours up first.

Then point `settings.json` at it:

```json
"statusLine": { "type": "command", "command": "bash ~/.claude/statusline-command.sh", "padding": 0 }
```

**Every account needs it.** A second login run as `CLAUDE_CONFIG_DIR=~/.claude-b claude` reads
`~/.claude-b/settings.json`, not `~/.claude/settings.json`. Add the same `statusLine` there (or
make that file a symlink to the first one). Each account's `rate-limits.json` is written only by
a session of that account.

## What it shows

```
me@HOST │ ~/projects/my-app │ main* │ SESSION │ Opus think │ xhigh │ advisor opus │ ctx 41%/1M │
cache 392k │ you@example.com │ $2.31 │ 5h 7% →23:00 │ 7d 33% →10 Aug 21:00 │ claude 2.1.0 │ captain 0.60.0
```

Segments are ordered by **meaning**, so neighbours answer the same question:

| Group | Segments | Answers |
|---|---|---|
| WHERE | user@host · cwd · git branch (`*` when dirty) | which machine, which checkout |
| WHAT | session name | which piece of work |
| ENGINE | model (+`fast`/`think`) · effort · advisor | what is answering, how hard it thinks |
| CONTEXT | context used · cache | how full this conversation is |
| ACCOUNT | account · spend · 5h and 7d windows with reset times | whose account, spent, left |
| VERSIONS | Claude Code version · captain-memo version | the tooling |

Segments flow and wrap to the terminal width and are never split mid-segment. A segment with
nothing to show (no git checkout, no rate limits, worker down) is left out.

## The usage file

Besides drawing the line, the script writes the account's rate-limit figures to
`$CLAUDE_CONFIG_DIR/rate-limits.json` (default `~/.claude/rate-limits.json`):

```json
{"account":".claude-b","five_hour":{"used_pct":12.6,"resets_at":1765000000},"seven_day":{"used_pct":41,"resets_at":1765400000},"read_at":1764870000}
```

The account is the config dir's own name, so nothing maps one to the other. Figures are Claude
Code's, unrounded; times are epoch seconds. A window Claude Code did not send is `null` (an
Ultra account has no 5-hour limit, so its payload carries `seven_day` only and `five_hour` is
`null`: no such window; `accounts pick` neither skips the account nor counts the window as 0,
only the weekly figure decides, and its reason line shows `5h unknown`). Written at most once a minute, through a temporary file
and `mv`, and only by a session that renders a status line: an idle account keeps its last
figures, and `read_at` says how old they are (`accounts pick` adds a margin to figures older
than 30 minutes).

`captain-memo accounts pick` reads this file from `~/.claude` and each `~/.claude-<name>` in
your home folder, so keep the account dirs there.

## The captain segment

`captain <version>` is the running worker's version, from its `/stats` route. The fetch runs
in the background at most once a minute and the line uses the cached value, so a slow or
stopped worker never delays a render (the segment is simply missing). The script sends the
worker token, read from `$CAPTAIN_MEMO_CONFIG_DIR/worker.token`, default
`~/.config/captain-memo/worker.token`; the worker requires it when
`CAPTAIN_MEMO_WORKER_AUTH=enforce`, and refuses a wrong token in any mode. On Windows the worker keeps its token under
`%APPDATA%\captain-memo`, which the script does not look in: set `CAPTAIN_MEMO_CONFIG_DIR` to that
folder (untested). The port is `CAPTAIN_MEMO_WORKER_PORT` (default 39888).
The token goes to `curl` on stdin, never on its command line.

## The account segment

The signed-in account is **not** in the status-line payload, so it is read from
`$CLAUDE_CONFIG_DIR/.claude.json` (default `~/.claude.json`), field
`oauthAccount.emailAddress`, falling back to `oauthAccount.displayName`. No config, no
segment. It carries no label (an email address announces what it is) and wears its own colour,
which keeps it apart from the `user@host` that opens the line.

## Things that are easy to get wrong here

Each of these was a real bug found while building it, worth reading before editing:

- **Effort is `.effort.level`, not `.effortLevel`.** The wrong path silently falls back to
  whatever `settings.json` holds on disk, which reports a stale value. There is deliberately no
  settings fallback.
- **`hostname -s` fails on Windows**: `hostname.exe` rejects `-s` and prints nothing, giving
  `user@:`. Plain `hostname` works on both platforms.
- **`printf '%b'` eats Windows paths.** `%b` expands escapes in the *data*, and a path such as
  `C:\src\captain-memo` contains `\c`, which means "produce no further output". Every colour is a
  real ESC byte so `printf '%s'` is used throughout.
- **jq's `@tsv` escapes backslashes**, turning every Windows path into `C:\\src\\...`. Fields
  are joined on a literal U+0001 byte instead. If an editor ever strips control characters
  from this file, the fields will run together: that is the symptom to recognise.
- **jq on Windows writes CRLF when redirected to a file**, so the cached version arrives with a
  trailing `\r`; it is stripped.
- **A plain `&` background job does not survive.** The status-line process exits the moment it
  has printed, killing the child mid-write and leaving a 0-byte cache. The refresh uses `nohup`
  + `disown`, and the temp file is only renamed into place when non-empty.
- **No SGR 2 (dim) anywhere.** Terminals render dim by darkening the foreground, which against a
  dark background is close to unreadable. Quiet text is an explicit grey.
- **No powerline glyphs.** Many monospace fonts carry none, so arrows would render as tofu. `│`
  is a plain box-drawing character present in every font.
- **No background colours.** Filled blocks look wrong across displays with different contrast.

## Width

Claude Code passes no terminal width, so it uses `STATUSLINE_WIDTH`, then `COLUMNS` (which
Claude Code exports), then `tput`, then a conservative 80, minus a small margin, because
overflowing costs a truncated segment (Claude Code cuts the line with `...`) while wrapping early
only costs a line break.

If a session still truncates, `COLUMNS` there is stale (it is captured at session start, so
resizing the window can leave it wrong). Override it explicitly:

```bash
export STATUSLINE_WIDTH=100
```

**Measuring line width:** with no UTF-8 locale `awk length()`, `wc -m` and bash's `${#s}` all
count **bytes**, and `│ → …` are three bytes each, so a 107-column line measures 121. Measure
real columns with `perl -CSD -ne 'chomp; print length($_)'`.

## Cost

One `jq` for the payload, a second `jq` for the account (the cost is process startup rather
than parsing), a third at most once a minute for `rate-limits.json`, one `git rev-parse` + one
`git status` (the dominant cost), and a captain `/stats` fetch that is cached 60 s and refreshed
**off** the render path.
