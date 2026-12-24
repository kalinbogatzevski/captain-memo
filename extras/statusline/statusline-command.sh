#!/usr/bin/env bash
# Claude Code statusline — flat segments on │ separators, responsive, never blocks a render.
#
# Design notes:
#   * Scheme here is One Half Dark (#282C34). SGR 2 (dim) appears NOWHERE: terminals render
#     dim by darkening the foreground, which against that background lands near-unreadable.
#     Quiet text is an explicit grey instead, and the separator sits at 244 rather than the
#     240 that all but vanished.
#   * No powerline arrows: this terminal runs Cascadia Mono, which carries no powerline
#     glyphs (only the PL / NF variants do), so they would render as tofu. │ is a plain box
#     drawing character present in every normal font.
#   * Green/amber/red always means "how much budget is left", never decoration.
#
# Bugs this fixes, all of which were silent:
#   * effort came from `.effortLevel`, which does not exist in the payload (it is
#     `.effort.level`). The lookup fell through to ~/.claude/settings.json and reported a
#     STALE on-disk default — "high" while the session was on xhigh. That fallback is gone:
#     a confidently wrong value is worse than a missing one.
#   * `hostname -s` is a GNU flag; Windows hostname.exe rejects it and prints nothing,
#     which is why the line read "me@:C:\...".
#   * jq's @tsv escapes backslashes, turning every Windows cwd into C:\\src\\... — hence the
#     U+0001 field separator, a byte that cannot occur in the data.
#   * printf '%b' expands escapes in the DATA, and a cwd like C:\src\captain-memo-v023
#     contains \c, which %b treats as "produce no further output" — silently truncating the
#     path to "C:\src". Every colour is a real ESC byte so printf can use %s.
#   * the captain fetch used curl -m 1 while /stats answers in ~0.9s, so it randomly came
#     back empty. It is refreshed in the BACKGROUND now and never blocks a render.
#   * jq's Windows build writes CRLF when redirected to a file, so the cached captain version
#     arrived as "0.60.0\r" and silently failed the looks-like-a-version check.

input=$(cat)

IFS=$'\001' read -r model fast effort thinking cwd session used_pct rem_pct ctx_size cache_read cost five_h five_at seven_d seven_at cli_ver <<EOF
$(printf '%s' "$input" | jq -r '[
  .model.display_name // "?",
  (.fast_mode // false | tostring),
  .effort.level // "",
  (.thinking.enabled // false | tostring),
  .workspace.current_dir // .cwd // "",
  .session_name // "",
  (.context_window.used_percentage // "" | tostring),
  (.context_window.remaining_percentage // "" | tostring),
  (.context_window.context_window_size // "" | tostring),
  (.context_window.current_usage.cache_read_input_tokens // "" | tostring),
  (.cost.total_cost_usd // "" | tostring),
  (.rate_limits.five_hour.used_percentage | if . == null then "" else (round | tostring) end),
  (.rate_limits.five_hour.resets_at       | if . == null then "" else tostring end),
  (.rate_limits.seven_day.used_percentage | if . == null then "" else (round | tostring) end),
  (.rate_limits.seven_day.resets_at       | if . == null then "" else tostring end),
  .version // ""
] | join("")' 2>/dev/null)
EOF

# Per-account usage for whoever balances work between Claude accounts (`captain-memo accounts pick` reads
# this file from every account dir). It lives in the account dir itself, so
# the account is the dir's name (".claude", ".claude-b") and nothing maps one to the other. Figures are
# Claude Code's own, unrounded; times are epoch seconds. At most one write a minute, atomic (tmp + mv).
# ponytail: only a rendering session refreshes it; an idle account keeps its last figures, read_at says how old.
rl_dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"; rl_dir="${rl_dir%/}"
rl_file="$rl_dir/rate-limits.json"
rl_acct="${rl_dir//\\//}"; rl_acct="${rl_acct##*/}"   # the account dir's name; a Windows CLAUDE_CONFIG_DIR (C:\Users\x\.claude-b) has backslashes
if [ -n "$five_h$seven_d" ] && [ -d "$rl_dir" ] && [ -z "$(find "$rl_file" -newermt '60 seconds ago' 2>/dev/null)" ]; then
    printf '%s' "$input" | jq -c --arg a "$rl_acct" --argjson now "$(date +%s)" '
        def win: if . == null or .used_percentage == null then null
                 else {used_pct: .used_percentage, resets_at: (.resets_at | tonumber? // null)} end;
        {account: $a, five_hour: (.rate_limits.five_hour | win), seven_day: (.rate_limits.seven_day | win), read_at: $now}' \
        > "$rl_file.$$" 2>/dev/null && mv -f "$rl_file.$$" "$rl_file" 2>/dev/null || rm -f "$rl_file.$$"
fi

R=$'\033[0m'; B=$'\033[1m'
fg() { printf '\033[38;5;%sm' "$1"; }

rich=0
case "${COLORTERM:-}" in truecolor|24bit) rich=1 ;; esac
case "${TERM:-}" in *256color*|*direct*) rich=1 ;; esac

if [ "$rich" -eq 1 ]; then
    LBL=$(fg 248)     # labels — lifted from 245 so they read on a dark background
    VAL=$(fg 252)     # neutral values
    SEPC=$(fg 244)    # separator — 240 was effectively invisible
    HOSTC=$(fg 110); PATHC=$(fg 117); GITC=$(fg 114); DIRTYC=$(fg 215)
    SESSC=$(fg 183); MODELC=$(fg 81); FASTC=$(fg 220)
    EFFC=$(fg 208);  MAXC=$(fg 203); ACCTC=$(fg 180)
    OK=$(fg 84); WARN=$(fg 221); CRIT=$(fg 203)
else
    LBL=$'\033[37m'; VAL=$'\033[37m'; SEPC=$'\033[37m'
    HOSTC=$'\033[36m'; PATHC=$'\033[36m'; GITC=$'\033[32m'; DIRTYC=$'\033[33m'
    SESSC=$'\033[35m'; MODELC=$'\033[36m'; FASTC=$'\033[33m'
    EFFC=$'\033[33m'; MAXC=$'\033[31m'; ACCTC=$'\033[33m'
    OK=$'\033[32m'; WARN=$'\033[33m'; CRIT=$'\033[31m'
fi

budget() {
    case 1 in
        $(( ${1:-100} < 10 ))) printf '%s' "$B$CRIT" ;;
        $(( ${1:-100} < 25 ))) printf '%s' "$WARN" ;;
        *)                     printf '%s' "$OK" ;;
    esac
}

# ── responsive packing ───────────────────────────────────────────────────────
# Claude Code passes no terminal width, but it DOES export COLUMNS (verified) and tput
# agrees. Segments flow and wrap at that width and are never split mid-segment, so the line
# reflows on resize instead of being hard-split into a fixed number of rows.
# Claude Code truncates any line that exceeds ITS render area with a trailing "...", and that
# area can be narrower than COLUMNS (or COLUMNS can be stale/absent in some sessions — a wrong
# width showed up as "claude 2.1...." mid-segment). So: prefer an explicit override, then
# COLUMNS, then tput, then a deliberately CONSERVATIVE 80 rather than an optimistic 100 — and
# always keep a margin, because overflowing costs a truncated segment while wrapping early
# only costs a line break.
width=${STATUSLINE_WIDTH:-0}
[ "${width:-0}" -lt 20 ] 2>/dev/null && width=${COLUMNS:-0}
[ "${width:-0}" -lt 20 ] 2>/dev/null && width=$(tput cols 2>/dev/null || echo 0)
[ "${width:-0}" -lt 20 ] 2>/dev/null && width=80
# Claude Code's usable width is NARROWER than COLUMNS, and it CUTS the overflow with "…"
# rather than wrapping it. Measured on a live session: COLUMNS=133, and the line was cut at
# exactly 130 — so it reserves 3 columns. A 2-column margin was one short and produced
# "… cache 23…". This reserves double the measured amount: overflow costs a truncated
# segment, wrapping early costs only a line break.
width=$(( width - 6 ))
[ "$width" -lt 20 ] && width=20
# Measuring a rendered line is a trap. With no UTF-8 locale set (LANG/LC_ALL unset, the norm
# here) bash's ${#s}, awk length() and wc -m ALL count bytes, and │ → … are three bytes each —
# so a 107-column line measures 121. For real columns: perl -CSD -ne 'chomp; print length($_)'.
#
# The accounting below is unaffected for ordinary segments: SEPLEN is a hardcoded 3, which is
# the separator's width in COLUMNS, and every other segment is ASCII where bytes and columns
# agree. Only a segment carrying → or … (the rate-limit resets, a shortened path) is scored 2
# over. That errs toward wrapping early, never toward overflowing, so it is left alone.

SEP="${SEPC} │ ${R}"; SEPLEN=3
cur=0; started=0
emit() {   # emit <plain-for-measuring> <coloured-for-printing>
    [ -z "$1" ] && return
    local plen=${#1}
    if [ "$started" -eq 0 ]; then
        printf '%s' "$2"; cur=$plen; started=1
    elif [ $((cur + SEPLEN + plen)) -le "$width" ]; then
        printf '%s%s' "$SEP" "$2"; cur=$((cur + SEPLEN + plen))
    else
        printf '\n%s' "$2"; cur=$plen
    fi
}

reset_at() { [ -n "$1" ] && date -d "@$1" +"$2" 2>/dev/null; }

# A deep cwd used to swallow the line and push everything else onto later rows. Collapse $HOME
# to ~, then keep as many TRAILING components as fit the budget — the tail is the part that
# identifies where you are; the leading directories are the part you already know. The final
# component is always kept whole, even if it alone exceeds the budget.
shorten_path() {
    local p="$1" max="$2" sep='/' i j n out
    case "$p" in *'\'*) sep='\' ;; esac
    [ -n "$HOME" ]        && case "$p" in "$HOME"*)        p="~${p#"$HOME"}"        ;; esac
    [ -n "$USERPROFILE" ] && case "$p" in "$USERPROFILE"*) p="~${p#"$USERPROFILE"}" ;; esac
    if [ ${#p} -le "$max" ]; then printf '%s' "$p"; return; fi

    local IFS="$sep"
    local -a parts=( $p )
    IFS=$' \t\n'
    n=${#parts[@]}
    [ "$n" -le 1 ] && { printf '%s' "$p"; return; }

    out="…${sep}${parts[n-1]}"
    for (( i = 2; i < n; i++ )); do
        local cand=""
        for (( j = n - i; j < n; j++ )); do cand="${cand}${sep}${parts[j]}"; done
        cand="…${cand}"
        [ ${#cand} -le "$max" ] || break
        out="$cand"
    done
    printf '%s' "$out"
}

# ── captain-memo: version, refreshed off the critical path ───────────────────
# The running worker is the authority — a repo package.json reports whatever is checked out,
# not what is live. The refresh runs detached and the render uses whatever is already cached,
# so a slow or dead worker costs nothing. The stamp claims the slot so concurrent renders
# cannot pile up background curls.
# Per-user 0700 dir, not a shared /tmp: a predictable /tmp name can be pre-planted as a symlink.
cm_dir="${XDG_CACHE_HOME:-$HOME/.cache}/captain-memo"
mkdir -p -m 700 "$cm_dir" 2>/dev/null
cm_cache="$cm_dir/statusline-captain"
cm_stamp="${cm_cache}.stamp"
if [ $(( $(date +%s) - $(stat -c %Y "$cm_stamp" 2>/dev/null || echo 0) )) -gt 60 ]; then
    : > "$cm_stamp" 2>/dev/null      # claim the refresh slot before spawning
    # nohup + disown, NOT a bare `&`. The statusline process exits the instant it has
    # printed, and a plain background subshell dies with it — which left a 0-byte cache and
    # no captain segment at all. Detaching lets the write outlive us. The temp file is only
    # renamed into place when non-empty, so a killed fetch can never publish an empty cache.
    # /stats needs the worker token (#229). Piped to curl as a header file (-H @-), never on argv where ps shows it.
    cm_tok="${CAPTAIN_MEMO_CONFIG_DIR:-$HOME/.config/captain-memo}/worker.token"
    nohup bash -c "{ printf 'x-captain-memo-worker-token: '; cat '${cm_tok}' 2>/dev/null; } | curl -s --noproxy 127.0.0.1 -m 5 -H @- 'http://127.0.0.1:${CAPTAIN_MEMO_WORKER_PORT:-39888}/stats' \
        | jq -r '.version // \"\"' > '${cm_cache}.new' 2>/dev/null; \
        if [ -s '${cm_cache}.new' ]; then mv -f '${cm_cache}.new' '${cm_cache}'; \
        else rm -f '${cm_cache}.new'; fi" >/dev/null 2>&1 </dev/null &
    disown 2>/dev/null
fi
cm_ver=""
[ -s "$cm_cache" ] && read -r cm_ver < "$cm_cache"
# jq's Windows build writes CRLF when redirected to a file, so the value arrives as "0.60.0\r".
cm_ver=${cm_ver%$'\r'}
# A partial write, or a cache in another format, must never reach the screen. Accept the
# version only if it looks like one, and drop the stamp so the next render refetches
# immediately instead of showing something wrong for up to a minute.
case "$cm_ver" in
    ''|*[!0-9.]*) cm_ver=""; rm -f "$cm_stamp" 2>/dev/null ;;
esac

# ── segments ─────────────────────────────────────────────────────────────────
# Ordered by MEANING, so that neighbours answer the same question and the eye can stop at the
# group it cares about. The groups, in order:
#
#   WHERE    host · path · branch      — the machine and the checkout
#   WHAT     session name              — which piece of work this is
#   ENGINE   model · effort · advisor  — what is answering, and how hard it is thinking
#   CONTEXT  ctx · cache               — how full this conversation is
#   ACCOUNT  email · cost · 5h · 7d    — whose account, what it has spent, what is left
#   VERSIONS claude · captain          — the tooling, which changes least and matters least
#
# Spend used to sit next to the CLI version and the rate-limit windows lived at the far end of
# the line, so the three facts about the same budget were split across three groups.
host=$(hostname 2>/dev/null | tr -d '\r' | cut -d. -f1)
[ -z "$host" ] && host="${COMPUTERNAME:-${HOSTNAME:-local}}"
me="${USER:-$(whoami)}@${host}"
emit "$me" "${HOSTC}${me}${R}"

# Give the path at most a third of the line, never less than 24 columns.
path_max=$(( width / 3 )); [ "$path_max" -lt 24 ] && path_max=24
disp_cwd=$(shorten_path "$cwd" "$path_max")
emit "$disp_cwd" "${B}${PATHC}${disp_cwd}${R}"

if [ -n "$cwd" ]; then
    b=$(git -c core.fsmonitor=false -C "$cwd" --no-optional-locks rev-parse --abbrev-ref HEAD 2>/dev/null)
    if [ -n "$b" ]; then
        if [ -n "$(git -c core.fsmonitor=false -C "$cwd" --no-optional-locks status --porcelain -uno 2>/dev/null | head -1)" ]; then
            emit "${b}*" "${GITC}${b}${B}${DIRTYC}*${R}"
        else
            emit "$b" "${GITC}${b}${R}"
        fi
    fi
fi

[ -n "$session" ] && emit "$session" "${SESSC}${session}${R}"

m="$model"; mc="${MODELC}${model}${R}"
if [ "$fast" = "true" ]; then     m="$m fast";  mc="${mc} ${B}${FASTC}fast${R}"; fi
if [ "$thinking" = "true" ]; then m="$m think"; mc="${mc} ${LBL}think${R}"; fi
emit "$m" "$mc"

# Effort is quiet at ordinary levels and loud only when unusual — that is the point of
# showing it, and it is the field that was reporting a stale value before.
[ -z "$effort" ] && effort="$CLAUDE_CODE_EFFORT_LEVEL"
if [ -n "$effort" ]; then
    case "$effort" in
        max)   ec="${B}${MAXC}" ;;
        xhigh) ec="${B}${EFFC}" ;;
        *)     ec="${VAL}"      ;;
    esac
    # No "effort" label — the level names are self-identifying, and the label cost more
    # width than it carried meaning.
    emit "$effort" "${ec}${effort}${R}"
fi

# Advisor is not in the statusline payload, so it is read from settings — project-local first,
# then user, matching Claude Code's own precedence. Plain greps rather than jq: this runs on
# every render and the value is a single string. Absent setting ⇒ no segment at all.
advisor=""
for f in "$cwd/.claude/settings.local.json" "$cwd/.claude/settings.json" \
         "$HOME/.claude/settings.local.json" "$HOME/.claude/settings.json"; do
    [ -f "$f" ] || continue
    advisor=$(grep -o '"advisorModel"[[:space:]]*:[[:space:]]*"[^"]*"' "$f" 2>/dev/null \
              | head -1 | sed 's/.*:[[:space:]]*"//; s/"$//')
    [ -n "$advisor" ] && break
done
advisor=${advisor//[[:cntrl:]]/}   # read from the repo's .claude/: no terminal escapes
[ -n "$advisor" ] && emit "advisor $advisor" "${LBL}advisor${R} ${VAL}${advisor}${R}"

if [ -n "$used_pct" ]; then
    if   [ "${ctx_size:-0}" -ge 1000000 ] 2>/dev/null; then sz="/$((ctx_size / 1000000))M"
    elif [ "${ctx_size:-0}" -gt 0 ]       2>/dev/null; then sz="/$((ctx_size / 1000))k"
    else sz=""
    fi
    printf -v pct '%.0f' "$used_pct"
    emit "ctx ${pct}%${sz}" "${LBL}ctx${R} $(budget "${rem_pct%.*}")${pct}%${R}${LBL}${sz}${R}"
fi

if [ -n "$cache_read" ] && [ "$cache_read" -gt 0 ] 2>/dev/null; then
    emit "cache $((cache_read / 1000))k" "${LBL}cache${R} ${VAL}$((cache_read / 1000))k${R}"
fi

# The signed-in account. NOT in the statusline payload — that was checked against a live
# capture, whose complete field list is session_id, transcript_path, cwd, prompt_id, effort,
# session_name, model, workspace, version, output_style, cost, context_window, thinking and
# rate_limits, with nothing about the account anywhere in it. So it comes from Claude Code's
# own config, which is where the OAuth identity is stored, honouring CLAUDE_CONFIG_DIR for
# relocated configs.
#
# No label: an email address announces what it is. It sits at the head of the ACCOUNT group,
# far from the "user@host" that opens the line, and in its own colour — enough to keep the two
# @-strings apart without spending five columns on the word "acct".
acct=""
cc_cfg="${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json"
[ -f "$cc_cfg" ] && acct=$(jq -r '.oauthAccount.emailAddress // .oauthAccount.displayName // empty' \
                           "$cc_cfg" 2>/dev/null | tr -d '\r')
[ -n "$acct" ] && emit "$acct" "${ACCTC}${acct}${R}"

if [ -n "$cost" ]; then
    printf -v cost_fmt '%.2f' "$cost"
    emit "\$$cost_fmt" "${VAL}\$${cost_fmt}${R}"
fi

if [ -n "$five_h" ]; then
    t=$(reset_at "$five_at" '%H:%M')
    emit "5h ${five_h}%${t:+ →$t}" "${LBL}5h${R} $(budget $((100 - ${five_h:-0})))${five_h}%${R}${t:+${LBL} →${t}${R}}"
fi

if [ -n "$seven_d" ]; then
    t=$(reset_at "$seven_at" '%-d %b %H:%M')
    emit "7d ${seven_d}%${t:+ →$t}" "${LBL}7d${R} $(budget $((100 - ${seven_d:-0})))${seven_d}%${R}${t:+${LBL} →${t}${R}}"
fi

[ -n "$cli_ver" ] && emit "claude $cli_ver" "${LBL}claude${R} ${VAL}${cli_ver}${R}"

[ -n "$cm_ver" ] && emit "captain ${cm_ver}" "${LBL}captain${R} ${VAL}${cm_ver}${R}"

[ "$started" -eq 1 ] && printf '\n'
