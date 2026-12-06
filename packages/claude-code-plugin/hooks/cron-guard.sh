#!/bin/sh
# Tidegap cron guard: Claude Code PreToolUse hook on Bash (jobs R32, KTD14).
#
# Asks the user (never denies) before a Bash call that installs a system
# scheduler entry (crontab edits, launchctl load|bootstrap, systemctl --user
# enable), authors a Tidegap command job (tidegap jobs add|edit with
# --command or --file, tidegap jobs secrets set) or queues a task with
# `tidegap queue add --runner` set to anything but an LLM runner: agents
# create prompt tasks and jobs only. Fail-closed: a quoted, variable or
# substituted --runner value that is not plainly an LLM runner asks too.
# Anything else passes with no output, so the normal permission flow applies
# (crontab -l included).
#
# Text the shell does not run never matches: heredoc bodies, # comments
# and quoted data. Quoted data is a quoted string with whitespace in it,
# given to echo, printf, cat, tee or grep, or as the value of -m,
# --message, --body, --title or --notes (`git commit -m '...'`). Every
# other quote counts, and so does a substitution inside one. Fail-closed:
# when a quote or heredoc is left open, or the call names a shell anywhere
# (sh|bash|zsh|dash|ksh|eval|source|xargs|ssh: `sh <<EOF`, `echo ... |
# bash`, `bash run.sh`), every rule reads the whole text.
#
# Bypass mode: when the hook input's permission_mode is bypassPermissions,
# every rule is off and the guard exits 0 with no output. The user chose a
# session without questions, and an ask would stop it there anyway.
#
# Early exit: every rule needs a rule word (crontab, launchctl, systemctl,
# tidegap, jobs, queue), and the parse only removes text, so a command
# without one passes before the parse. TIDEGAP_GUARD_FULL=1 turns this off.
#
# Rules: POSIX sh, no jq, no network, no file writes, always exit 0. Reads
# only permission_mode and tool_input.command from the hook JSON on stdin.

LC_ALL=C
export LC_ALL

# One awk reads the hook JSON once (line breaks and NUL bytes removed) and
# prints the command as the shell reads it, with real line breaks and tabs,
# or nothing when the guard has nothing to do: bypass mode, no command, or
# no rule word. Every step is linear in the input, as the sed steps were:
# split() on one character and one pass over the pieces, never gsub() or a
# split() on a regex (both quadratic in the macOS awk with many matches),
# and regexes anchored with ^, so a miss on 256 KiB is one scan. A string
# grown piece by piece is copied each time, so pieces are joined 64 at a
# time, then 64 of those.
TB=$(printf '\004')
input=$(head -c 262144 2>/dev/null | tr -d '\n\r\000')
if ! raw=$({ printf '%s' "$input" | awk '
# s with each sep made r. A one-character sep also splits at a line break
# in some awks, so s holds none unless sep is the line break.
function tr(s, sep, r,   p, n, i, k, j, b, c, o) {
  if (!index(s, sep)) return s
  n = split(s, p, sep); b = p[1]
  for (i = 2; i <= n; i++) {
    b = b r p[i]
    if (++k == 64) { c = c b; b = ""; k = 0; if (++j == 64) { o = o c; c = ""; j = 0 } }
  }
  return o c b
}
{ s = s $0 }
END {
  # The JSON escapes in one pass, as one sed substitution after another:
  # backslash pairs first. m drops escaped backslashes and quotes, so a
  # command that holds the words of the permission field cannot pose as it;
  # e marks them with \001 and \002, line breaks with \003, tabs with \004.
  n = split(s, p, "\\"); e = m = p[1]
  for (i = 2; i <= n; i++) {
    x = p[i]
    if (x == "" && i < n) { be = be "\001" p[++i]; bm = bm p[i] }
    else {
      c = substr(x, 1, 1); y = substr(x, 2)
      if (c == "\"") { be = be "\002" y; bm = bm y }
      else {
        bm = bm "\\" x
        if (c == "n" || c == "r") be = be "\003" y
        else if (c == "t") be = be "\004" y
        else if (c == "b" || c == "f") be = be " " y
        else if (c == "/") be = be x
        else if (x ~ /^u[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]/) be = be " " substr(x, 6)
        else be = be "\\" x
      }
    }
    if (++k == 64) {
      ce = ce be; cm = cm bm; be = bm = ""; k = 0
      if (++j == 64) { e = e ce; m = m cm; ce = cm = ""; j = 0 }
    }
  }
  e = e ce be; m = m cm bm
  # [ \t\n\v\f\r] is [[:space:]] in the C locale, spelled out: mawk 1.3.3
  # (Debian 10, Ubuntu 18.04) reads no character class.
  if (match(m, /^.*"permission_mode"[ \t\n\v\f\r]*:[ \t\n\v\f\r]*"[^"]*"/)) {
    m = substr(m, 1, RLENGTH - 1); sub(/^.*"/, "", m)
    if (m == "bypassPermissions") exit
  }
  if (!match(e, /^.*"command"[ \t\n\v\f\r]*:[ \t\n\v\f\r]*"/)) exit
  s = substr(e, RLENGTH + 1); match(s, /^[^"]*/); s = substr(s, 1, RLENGTH)
  # Every \001-\004 byte, marks and raw ones alike; line breaks last.
  s = tr(tr(tr(tr(s, "\001", "\\"), "\002", "\""), "\004", "\t"), "\003", "\n")
  # Quoted data the parse drops can join its two sides into one word
  # (`$X jo"a b"bs`), hence the check for a word start before a quote.
  if (ENVIRON["TIDEGAP_GUARD_FULL"] != "1") {
    t = tr(tr(s, "\n", ""), "\\", "")
    if (t !~ "crontab|launchctl|systemctl|tidegap|jobs|queue|(j|jo|job|q|qu|que|queu)[\"\047]") exit
  }
  printf "%s", s
}'; } 2>/dev/null); then
  # An awk that fails (a crash, an awk that rejects this program, or the
  # mawk 1.3.3 that aborts on some long inputs; the shell's note on that
  # goes to /dev/null too) leaves the 0.32.0 steps: escaped backslashes
  # and quotes go first, so a command that holds the field's words cannot
  # pose as the field. No early exit.
  mode=$(printf '%s' "$input" | sed -e 's/\\\\//g' -e 's/\\"//g' \
    -n -e 's/.*"permission_mode"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
  [ "$mode" = bypassPermissions ] && exit 0
  BS=$(printf '\001'); DQ=$(printf '\002'); NL=$(printf '\003')
  raw=$(printf '%s' "$input" |
    sed -e 's/\\\\/'"$BS"'/g' -e 's/\\"/'"$DQ"'/g' -e 's/\\[nr]/'"$NL"'/g' -e 's/\\t/'"$TB"'/g' \
      -e 's/\\[bf]/ /g' -e 's/\\u[0-9A-Fa-f]\{4\}/ /g' -e 's/\\\//\//g' \
      -n -e 's/.*"command"[[:space:]]*:[[:space:]]*"\([^"]*\).*/\1/p' | tr "$BS$DQ$NL$TB" '\\"\n\t')
fi
[ -n "$raw" ] || exit 0

# The same text without heredoc bodies, comments and quoted data (see the
# header). One line at a time; the quote and heredoc state carries over.
# A quote or heredoc left open at the end prints a last \004 line.
clean=$(printf '%s\n' "$raw" | awk -v sq="'" '
# A VAR=value prefix is not the command word.
function endword() {
  if (inword && (nwords || word !~ /^[A-Za-z_][A-Za-z0-9_]*=/)) {
    if (!nwords) cw = word
    prevword = word; nwords++
  }
  word = ""; inword = 0
}
function endcmd() { endword(); nwords = 0; prevword = cw = "" }
function dropq() { qm = "drop"; qs = "" }
function isdata() {
  return nwords && (cw ~ /^([^ ]*\/)?(echo|printf|cat|tee|grep|egrep|fgrep|rg)$/ ||
    prevword ~ /^(-m|--message|--body|--title|--notes|--subject)$/)
}
# At "<<" (not "<<<"): note the delimiter, return the index after it. Not
# on a line with arithmetic, where "<<" is a shift.
function heredoc(   j, d, dash) {
  j = i + 2; dash = ch[j] == "-"; j += dash
  while (ch[j] ~ /[ \t]/) j++
  for (d = ""; j <= n && ch[j] !~ /[ \t;&|<>()]/; j++)
    if (ch[j] != sq && ch[j] != "\"" && ch[j] != "\\") d = d ch[j]
  if (d != "" && !arith) { hd[++nh] = d; hdash[nh] = dash; if (q != "") hdq = 1 }
  return j
}
hb {
  line = $0
  if (hdash[hb]) sub(/^\t+/, "", line)
  if (line == hd[hb] && ++hb > nh) hb = nh = hdq = 0
  next
}
{
  # One array slot per byte: substr on a long line would be quadratic.
  o = ""; n = split($0, ch, ""); cont = 0
  arith = $0 ~ /\(\(|\$\[|(^|[;&|( \t])let[ \t]/
  for (i = 1; i <= n; i++) {
    # Bounded buffers keep it linear too: only the start of a word matters.
    if (length(o) > 1024) { printf "%s", o; o = "" }
    if (length(word) > 1024) word = substr(word, 1, 64)
    c = ch[i]
    if (q != "") {
      # In "$(...)" a double quote nests: it does not end the string.
      if (c == q && !(qd && q == "\"")) { if (qm == "buf") { o = o qs; word = word qs } o = o c; q = ""; continue }
      if ((q == "\"" || ansic) && c == "\\") c = c ch[++i]
      if (q == "\"") {
        # A substitution runs: the rest of the string counts.
        if (c == "`" || c == "$" && ch[i + 1] == "(") { if (qm == "buf") { o = o qs; word = word qs } qm = "keep" }
        if (c == "$" && ch[i + 1] == "(") qd++
        else if (c == ")" && qd) qd--
        # "$(cat <<EOF ... EOF\n)": its body is skipped too.
        if (qd && c ch[i + 1] == "<<" && ch[i - 1] != "<" && ch[i + 2] != "<") heredoc()
      }
      if (qm == "keep") { o = o c; word = word c; continue }
      if (qm == "buf") { qs = qs c; if (c ~ /[ \t]/ || length(qs) > 1024) dropq() }
      continue
    }
    if (c == "\\") { if (i == n) cont = 1; c = c ch[++i]; o = o c; word = word c; inword = 1; continue }
    if (c == sq || c == "\"") {
      ansic = c == sq && word ~ /\$$/
      q = c; qs = ""; qd = 0; qm = isdata() ? "buf" : "keep"; o = o c; inword = 1; continue
    }
    # A comment starts a word; after ")" or "`" the "#" is part of one.
    if (c == "#" && !inword && (i == 1 || ch[i - 1] ~ /[ \t;&|(]/)) break
    if (c ch[i + 1] ch[i + 2] == "<<<") { endword(); o = o "<<<"; i += 2; continue }
    if (c ch[i + 1] == "<<") { endword(); j = heredoc(); o = o substr($0, i, j - i); i = j - 1; continue }
    o = o c
    if (c ~ /[ \t<>]/) endword()
    else if (c ~ /[;&|()`]/) endcmd()
    else { word = word c; inword = 1 }
  }
  if (q == "") { print o; if (cont) next; endcmd() }
  else if (qm == "keep") print o
  else { dropq(); printf "%s", o }
  # A body starts after the line that ends the command, or on the next
  # line for a heredoc inside "$(...)".
  if (nh && (q == "" || hdq)) hb = 1
}
END { if (q != "" || nh) print "\004" }')
# Fail-closed: a quote or heredoc left open, or a call that names a shell,
# which may run any text in it (`sh <<EOF`, `echo ... | bash`, `bash x.sh`):
# the rules read the whole text.
B='(^|[[:space:];&|(`{!/"'"'"'])'
E='([[:space:];&|)<>`"'"'"']|$)'
case $clean in *"$TB") clean=$raw ;; esac
if printf '%s\n' "$clean" | grep -Eq "${B}(sh|bash|zsh|dash|ksh|fish|csh|tcsh|eval|source|xargs|ssh)$E"; then
  clean=$raw
fi
cmd=$(printf '%s' "$clean" | tr '\\\t\n' '  ;')

ask() {
  printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"%s"}}\n' "$1"
  exit 0
}

S='[[:space:]]'
# The CLI as a command: tidegap, or the npm package (npx @tidegap/cli@x); a
# substitution may close right after it (`$(command -v tidegap) jobs`).
T='(tidegap|@tidegap/cli(@[^[:space:]]*)?)[)}`]*'
# A variable or substituted word: it may name the binary or the subcommand.
V='[$`][^[:space:]]*'
# The Tidegap rules read the words as the shell joins them: quotes and
# backslashes removed (not made separators, so `--run"ner"` and `a"dd"` stay
# one word) and separators made spaces, so `jobs 'add'`, `queue "add"`, a
# quoted binary, `--comm'and'` or a line break inside the words still match.
# Each rule reads the whole string: a quoted title may hold a separator.
flat=$(printf '%s' "$clean" | tr '\t\n;' '   ' | tr -d "\"'\\\\")

# Authoring a command job; a variable or substituted binary or last
# subcommand word counts.
if printf '%s' "$flat" | grep -Eq "(^|[^a-z-])($T|$V)$S+jobs$S+secrets$S+(set|$V)($S|$)" ||
  { printf '%s' "$flat" | grep -Eq "(^|[^a-z-])($T|$V)$S+jobs$S+(add|edit|$V)($S|$)" &&
    printf '%s' "$flat" | grep -Eq -- "$S--(command|file)($S|=|$)"; }; then
  ask "Command jobs are authored by the user: Tidegap runs this shell command unattended on every run. Show the tidegap jobs add command to the user to run, or schedule a prompt job with /tidegap:defer --repeat. Continue only if the user asked for this."
fi

# A one-off task with --runner: each value, with quotes, separators and
# backslashes removed, must be exactly an LLM runner; a missing value asks.
# A variable or substituted binary or subcommand counts as `tidegap queue add`.
if printf '%s' "$flat" | grep -Eq "(^|[^a-z-])($T|$V)$S+queue$S+(add|$V)($S|$)" &&
  printf '%s' "$flat" | grep -Eq -- "--runner"; then
  runners=$(printf '%s' "$flat" | grep -Eo -- "--runner(=[^[:space:]]*|$S+[^[:space:]]*|$)" |
    sed -e 's/^--runner//' -e "s/^=//" -e "s/^$S*//" | tr -d "\"';\\\\")
  if printf '%s\n' "$runners" | grep -Evxq '(claude-code|anthropic|openai|gemini|ollama)'; then
    ask "A shell command task runs unattended in the Tidegap daemon, outside this session's sandbox. Show the tidegap queue add command to the user to run, or queue a prompt with /tidegap:defer. Continue only if the user asked for this."
  fi
fi

# One simple command per line: split at separators and quotes, then drop
# leading wrappers until none is left: VAR=value, sudo (with its options,
# -u user included), env, command, exec, nohup, time, xargs, a directory.
segments=$(printf '%s' "$cmd" | tr ';&|()`{}"'"'" '\n\n\n\n\n\n\n\n\n\n' |
  sed -e "s/^$S*//" -e ':a' \
    -e "s/^[A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*$S\{1,\}//" -e 'ta' \
    -e "s/^sudo$S\{1,\}-[ugCDhpRrT]$S\{1,\}[^[:space:]]\{1,\}$S\{1,\}/sudo /" -e 'ta' \
    -e "s/^sudo\($S\{1,\}-[A-Za-z-]\{1,\}\)*$S\{1,\}//" -e 'ta' \
    -e "s/^env\($S\{1,\}-[A-Za-z-]\{1,\}\)*$S\{1,\}//" -e 'ta' \
    -e "s/^command$S\{1,\}//" -e 'ta' -e "s/^exec$S\{1,\}//" -e 'ta' \
    -e "s/^nohup$S\{1,\}//" -e 'ta' -e "s/^time$S\{1,\}//" -e 'ta' \
    -e "s/^xargs$S\{1,\}//" -e 'ta' \
    -e "s/^[^[:space:]]*\/\([a-z]\)/\1/" -e 'ta')

reason="This installs a system scheduler entry. Tidegap can run it at the cleanest hour with receipts: tidegap jobs add ... (or /tidegap:defer --repeat for a prompt). Continue with cron?"
if printf '%s\n' "$segments" | grep -E "^crontab($S|$)" |
  grep -Evq "^crontab($S+-u$S+[^[:space:]]+)?$S+-l$S*([0-9]?>.*)?$"; then
  ask "$reason"
fi
printf '%s\n' "$segments" | grep -Eq "^launchctl$S+(load|bootstrap)($S|$)" && ask "$reason"
if printf '%s\n' "$segments" | grep -E "^systemctl$S" | grep -E "$S--user($S|$)" | grep -Eq "$S(enable)($S|$)"; then
  ask "$reason"
fi
exit 0
