#!/bin/sh
# Tidegap session start: Claude Code SessionStart hook.
#
# Prints one line about finished tasks nobody has read, and names the tasks
# this session queued (`tidegap queue list --unread --hook`, which reads the
# hook input on stdin; an older tidegap gets the form without
# --hook-input; a 0.17 install gets the `ebb` command). Silent when nothing
# is unread. On a new session the same CLI call also prints the release
# check's sentence when a newer release is out, read from the cache the CLI
# keeps (it never asks the network here, and no other process starts); a
# CLI without that line prints nothing more.
#
# The CLI is `tidegap` on PATH, else node with the runtime CLI under
# ~/.tidegap/runtime (find-cli.sh). When neither nor `ebb` is found and the
# session is new ("source" is "startup" or absent), it prints one line that
# says the /tidegap commands, task notices and wakes are off and how to fix
# it, naming the runtime folder it looked in ($TIDEGAP_RUNTIME_DIR when set).
# When a new session finds a CLI older than the minimum in
# ../scripts/tidegap (the wrapper the commands run), it prints one line with
# the update command, the line the wrapper refuses with. Resume, clear and
# compact print neither line, so each comes once per session.
#
# Rules: POSIX sh, no jq, no network, no file writes, always exit 0. Reads
# only the "source" field; the CLI gets the input on stdin.

LC_ALL=C
export LC_ALL

# At most 256 KiB.
input=$(head -c 262144 2>/dev/null)

# The finder sits next to this script; without it, exit 0 (a failed `.`
# would end the shell with a non-zero code).
case "$0" in */*) hooks_dir=${0%/*} ;; *) hooks_dir=. ;; esac
[ -f "$hooks_dir/find-cli.sh" ] || exit 0
. "$hooks_dir/find-cli.sh"

src=$(printf '%s' "$input" | tr -d '\n\r' |
  sed -n 's/.*"source"[[:space:]]*:[[:space:]]*"\([A-Za-z_-]*\)".*/\1/p')
new_session=
case "$src" in "" | startup) new_session=1 ;; esac

if tidegap_cli_found; then
  printf '%s' "$input" | tidegap_cli queue list --unread --hook --hook-input - 2>/dev/null ||
    tidegap_cli queue list --unread --hook 2>/dev/null
  if [ -n "$new_session" ]; then
    min=$(sed -n 's/^TIDEGAP_MIN_CLI=\([0-9][0-9.]*\)$/\1/p' "$hooks_dir/../scripts/tidegap" 2>/dev/null)
    [ -n "$min" ] && tidegap_cli_old_line "$min"
  fi
elif command -v ebb >/dev/null 2>&1; then
  ebb queue list --unread --hook 2>/dev/null
elif [ -n "$new_session" ]; then
  tidegap_cli_missing_line
fi
exit 0
