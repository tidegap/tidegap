# Tidegap CLI finder for the plugin hooks. Sourced, not run:
#   . "${0%/*}/find-cli.sh"
#
# tidegap_cli_found  returns 0 when a CLI is found, else 1.
# tidegap_cli ARGS   runs that CLI with ARGS, passing stdin, stdout, stderr
#                    and the exit code through; 127 when none is found.
# tidegap_cli_missing_line [delivery]  prints the one line for no CLI found;
#                    `delivery` names only the notices and wakes.
# tidegap_cli_old_line MIN  prints the one update line and returns 0 when the
#                    found CLI reports a version older than MIN (x.y.z);
#                    returns 1 when it is not older, 2 when its version
#                    cannot be read. The version comes from the CLI's
#                    package.json when that is exactly what `--version`
#                    prints, so no second node starts; else from `--version`.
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
  # `delivery`: the line of the delivery only mode, which has no /tidegap commands.
  _off='the /tidegap commands, task notices and wakes are off'
  [ "${1:-}" = delivery ] && _off='task notices and wakes (tidegap delivery) are off'
  printf 'Tidegap: no tidegap CLI found (not on this session'"'"'s PATH, and no runtime at %s with a node to run it), so %s. Install it (npm install -g @tidegap/cli) or add the folders of tidegap and node to the PATH that starts claude.\n' "$_runtime" "$_off"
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

# The path a chain of links at $1 ends in (16 links at most), printed.
_tidegap_real() {
  _f=$1
  _hops=0
  while [ -L "$_f" ]; do
    [ "$_hops" -lt 16 ] || return 1
    _l=$(readlink "$_f" 2>/dev/null) || return 1
    case "$_l" in
      /*) _f=$_l ;;
      *) _f=${_f%/*}/$_l ;;
    esac
    _hops=$((_hops + 1))
  done
  printf '%s\n' "$_f"
}

# 0 when the node at $1 (a path, or `node` on PATH) is Node 20 or later by
# the include/node/node_version.h its install ships beside bin/ (official
# builds, nvm, Homebrew, n, fnm); 1 when that file is not there to say so.
# An older node cannot load the CLI, and its `--version` prints nothing.
_tidegap_node_current() {
  _n=$1
  case "$_n" in */*) ;; *) _n=$(command -v "$_n") || return 1 ;; esac
  _n=$(_tidegap_real "$_n") || return 1
  [ -f "$_n" ] && [ -x "$_n" ] || return 1
  _b=$(cd -P -- "${_n%/*}" 2>/dev/null && pwd -P) || return 1
  case "$_b" in */bin) ;; *) return 1 ;; esac
  _m=$(LC_ALL=C awk '$1 == "#define" && $2 == "NODE_MAJOR_VERSION" { print $3; exit }' "${_b%/bin}/include/node/node_version.h" 2>/dev/null) || return 1
  case "$_m" in "" | *[!0-9]* | ?????*) return 1 ;; esac
  [ "$_m" -ge 20 ]
}

# The x.y.z that `--version` of the found CLI prints, read from its
# package.json without starting node; 1 when that is not certain. Only for
# <dir>/cli/dist/index.js (its real path, links followed) whose
# <dir>/cli/package.json is valid JSON naming @tidegap/cli and a version of
# 0.30.0 or later (that entry prints exactly this field), run by a node that
# _tidegap_node_current accepts, with no --preserve-symlinks in NODE_OPTIONS
# (it makes the entry read another package.json) and no dist/package.json
# (node would load the entry by that file's "type"). Anything else (a shim, no
# node on PATH for a linked CLI, an older node or CLI, a file that is
# missing, unreadable, malformed or has an escape in those fields) asks the
# CLI. Uses readlink and awk only.
_tidegap_pkg_version() {
  case "${NODE_OPTIONS:-}" in *preserve[-_]symlinks*) return 1 ;; esac
  tidegap_cli_found || return 1
  if [ "$_tidegap_cli_state" = path ]; then
    # The link runs `#!/usr/bin/env node`: the node on PATH.
    _tidegap_node_current node || return 1
    _f=$(command -v tidegap) || return 1
  else
    _tidegap_node_current "$_tidegap_cli_node" || return 1
    _f=$_tidegap_cli_main
  fi
  _f=$(_tidegap_real "$_f") || return 1
  case "$_f" in */dist/index.js) ;; *) return 1 ;; esac
  _d=$(cd -P -- "${_f%/*}" 2>/dev/null && pwd -P) || return 1
  case "$_d" in */cli/dist) ;; *) return 1 ;; esac
  [ -f "$_d/index.js" ] && [ ! -L "$_d/index.js" ] && [ ! -e "$_d/package.json" ] || return 1
  _pv=$(LC_ALL=C awk "$_tidegap_pkg_awk" "${_d%/dist}/package.json" 2>/dev/null) || return 1
  [ -n "$_pv" ] || return 1
  _tidegap_version_lt "$_pv" 0.30.0 2>/dev/null && return 1
  printf '%s\n' "$_pv"
}

# Reads package.json the way JSON.parse does (whitespace, strings, numbers,
# literals, nesting; the last of repeated keys wins) and prints the x.y.z at
# the start of the top-level "version" when the top-level "name" is
# "@tidegap/cli" and "type" is "module" (what node needs to load the entry).
# Exits 1 on anything it does not accept, a byte above 0x7f included (node
# rejects a file that is not valid UTF-8; the CLI's own file is ASCII).
_tidegap_pkg_awk='
function ws(  c) {
  while (p <= n) {
    c = substr(s, p, 1)
    if (c == " " || c == "\t" || c == "\n" || c == "\r") p++
    else break
  }
}
function str(  c, out, h) {
  p++
  out = ""
  while (p <= n) {
    c = substr(s, p, 1)
    if (c == "\"") { p++; return out }
    if (c == "\\") {
      c = substr(s, p + 1, 1)
      esc = 1
      if (c == "u") {
        h = substr(s, p + 2, 4)
        if (h !~ /^[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]$/) { err = 1; return "" }
        p += 6
      } else if (c != "" && index("\"\\/bfnrt", c) > 0) p += 2
      else { err = 1; return "" }
      continue
    }
    if (index(ctl, c) > 0 || index(hi, c) > 0) { err = 1; return "" }
    out = out c
    p++
  }
  err = 1
  return ""
}
function value(d,  c, t) {
  ws()
  c = substr(s, p, 1)
  vt = "x"
  if (c == "{") obj(d + 1)
  else if (c == "[") arr(d + 1)
  else if (c == "\"") { esc = 0; vs = str(); vt = "s"; ve = esc }
  else if (substr(s, p, 4) == "true" || substr(s, p, 4) == "null") p += 4
  else if (substr(s, p, 5) == "false") p += 5
  else {
    t = substr(s, p, 64)
    if (match(t, /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/) && RLENGTH > 0) p += RLENGTH
    else err = 1
  }
}
function arr(d,  c) {
  if (d > 64) { err = 1; return }
  p++
  ws()
  if (substr(s, p, 1) == "]") { p++; vt = "x"; return }
  while (!err) {
    value(d)
    if (err) return
    ws()
    c = substr(s, p, 1)
    if (c == ",") { p++; continue }
    if (c == "]") { p++; vt = "x"; return }
    err = 1
  }
}
function obj(d,  c, k, ke) {
  if (d > 64) { err = 1; return }
  p++
  ws()
  if (substr(s, p, 1) == "}") { p++; vt = "x"; return }
  while (!err) {
    ws()
    if (substr(s, p, 1) != "\"") { err = 1; return }
    esc = 0
    k = str()
    ke = esc
    if (err) return
    ws()
    if (substr(s, p, 1) != ":") { err = 1; return }
    p++
    value(d)
    if (err) return
    if (d == 1) {
      if (ke) odd = 1
      else if (k == "name") { nt = vt; nv = vs; ne = ve }
      else if (k == "version") { wt = vt; wv = vs; we = ve }
      else if (k == "type") { yt = vt; yv = vs; ye = ve }
    }
    ws()
    c = substr(s, p, 1)
    if (c == ",") { p++; continue }
    if (c == "}") { p++; vt = "x"; return }
    err = 1
  }
}
{
  s = s $0 "\n"
  if (length(s) > 65536) { big = 1; exit }
}
END {
  if (big) exit 1
  for (i = 1; i < 32; i++) ctl = ctl sprintf("%c", i)
  for (i = 128; i < 256; i++) hi = hi sprintf("%c", i)
  n = length(s)
  p = 1
  ws()
  if (substr(s, p, 1) != "{") exit 1
  obj(1)
  if (err) exit 1
  ws()
  if (p <= n || odd) exit 1
  if (nt != "s" || ne || nv != "@tidegap/cli" || wt != "s" || we || yt != "s" || ye || yv != "module") exit 1
  sub(/^[^0-9]*/, "", wv)
  if (!match(wv, /^[0-9]+\.[0-9]+\.[0-9]+/)) exit 1
  print substr(wv, 1, RLENGTH)
}'

tidegap_cli_old_line() {
  _v=$(_tidegap_pkg_version) ||
    _v=$(tidegap_cli --version </dev/null 2>/dev/null |
      sed -n 's/^[^0-9]*\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' | head -n 1)
  [ -n "$_v" ] || return 2
  _tidegap_version_lt "$_v" "$1" || return 1
  printf 'Tidegap: the tidegap CLI is %s, older than the %s the /tidegap commands need. Update it: npm install -g @tidegap/cli@latest\n' "$_v" "$1"
}
