# Tidegap CLI finder for the plugin hooks. Sourced, not run:
#   . "${0%/*}/find-cli.sh"
#
# tidegap_cli_found  returns 0 when a CLI is found, else 1.
# tidegap_cli ARGS   runs that CLI with ARGS, passing stdin, stdout, stderr
#                    and the exit code through; 127 when none is found.
# tidegap_cli_missing_line  prints the one line for no CLI found.
# tidegap_cli_old_line MIN  prints the one update line and returns 0 when the
#                    found CLI reports a version older than MIN (x.y.z);
#                    returns 1 when it is not older, 2 when its version
#                    cannot be read.
#
# The CLI is `tidegap` on PATH, else the runtime CLI
# ${TIDEGAP_RUNTIME_DIR:-$HOME/.tidegap/runtime}/cli/dist/index.js run with
# a node: on macOS first the node that `tidegap install` pinned for the tick
# LaunchAgent, read-only from ~/Library/LaunchAgents/com.tidegap.tick.plist
# and used only when it is an executable file named node (the node the tick
# itself runs the runtime with), else `node` on PATH. Claude Code often
# starts without the login shell's PATH, so the runtime is the usual
# fallback on a Mac app install.
#
# Rules: POSIX sh, no file writes, never writes or loads a LaunchAgent.

_tidegap_cli_state=
_tidegap_cli_node=
_tidegap_cli_main=

# The pinned node of the tick LaunchAgent, printed; 1 when there is none.
_tidegap_launchd_node() {
  [ -n "${HOME:-}" ] || return 1
  _plist="$HOME/Library/LaunchAgents/com.tidegap.tick.plist"
  [ -f "$_plist" ] || return 1
  command -v plutil >/dev/null 2>&1 || return 1
  _n=$(plutil -extract ProgramArguments.0 raw -o - "$_plist" 2>/dev/null) || return 1
  case "$_n" in
    /*/node) ;;
    *) return 1 ;;
  esac
  [ -f "$_n" ] && [ -x "$_n" ] || return 1
  printf '%s\n' "$_n"
}

tidegap_cli_found() {
  case "$_tidegap_cli_state" in
    path | runtime) return 0 ;;
    none) return 1 ;;
  esac
  _tidegap_cli_state=none
  if command -v tidegap >/dev/null 2>&1; then
    _tidegap_cli_state=path
    return 0
  fi
  [ -n "${HOME:-}" ] || [ -n "${TIDEGAP_RUNTIME_DIR:-}" ] || return 1
  _tidegap_cli_main="${TIDEGAP_RUNTIME_DIR:-$HOME/.tidegap/runtime}/cli/dist/index.js"
  [ -f "$_tidegap_cli_main" ] || return 1
  if ! _tidegap_cli_node=$(_tidegap_launchd_node); then
    command -v node >/dev/null 2>&1 || return 1
    _tidegap_cli_node=node
  fi
  _tidegap_cli_state=runtime
  return 0
}

tidegap_cli() {
  tidegap_cli_found || return 127
  if [ "$_tidegap_cli_state" = path ]; then
    tidegap "$@"
  else
    "$_tidegap_cli_node" "$_tidegap_cli_main" "$@"
  fi
}

tidegap_cli_missing_line() {
  _runtime=${TIDEGAP_RUNTIME_DIR:-'~/.tidegap/runtime'}
  printf 'Tidegap: no tidegap CLI found (not on this session'"'"'s PATH, and no runtime at %s with a node to run it), so the /tidegap commands, task notices and wakes are off. Install it (npm install -g @tidegap/cli) or add the folders of tidegap and node to the PATH that starts claude.\n' "$_runtime"
}

# 0 when version $1 is older than $2, both x.y.z.
_tidegap_version_lt() {
  _a=$1
  _b=$2
  for _part in 1 2 3; do
    [ "${_a%%.*}" -lt "${_b%%.*}" ] && return 0
    [ "${_a%%.*}" -gt "${_b%%.*}" ] && return 1
    _a=${_a#*.}
    _b=${_b#*.}
  done
  return 1
}

tidegap_cli_old_line() {
  _v=$(tidegap_cli --version </dev/null 2>/dev/null |
    sed -n 's/^[^0-9]*\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' | head -n 1)
  [ -n "$_v" ] || return 2
  _tidegap_version_lt "$_v" "$1" || return 1
  printf 'Tidegap: the tidegap CLI is %s, older than the %s the /tidegap commands need. Update it: npm install -g @tidegap/cli@latest\n' "$_v" "$1"
}
