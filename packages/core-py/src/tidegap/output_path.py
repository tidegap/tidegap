"""The location rules of a task's result file (``output_path``).

A port of ``outputPathError`` and the location rules in
``packages/core-ts/src/handoff.ts``: the same checks and the same
sentences, so a path one core refuses the other refuses too. Paths are
POSIX paths, as the Node core reads them on macOS and Linux.
"""

from __future__ import annotations

import json
import os
import posixpath
import re
import stat
from collections.abc import Callable, Sequence
from typing import Any

#: Longest result or output path, in UTF-16 code units (TS ``HANDOFF_PATH_MAX_CHARS``).
OUTPUT_PATH_MAX_CHARS = 1024

#: Folders under the home folder that no result file may be in (TS ``PROTECTED_HOME_DIRS``).
PROTECTED_HOME_DIRS: tuple[str, ...] = (".tidegap", ".config", ".claude", ".ssh", ".gnupg", ".aws", "Library")

_CONTROL_CHARS = re.compile("[\u0000-\u001f\u007f-\u009f]")
_LONE_SURROGATE = re.compile("[\ud800-\udfff]")
_NAME = "output path"


def _node_tmpdir() -> str:
    """The temp folder as Node's ``os.tmpdir()`` names it on POSIX."""
    path = os.environ.get("TMPDIR") or os.environ.get("TMP") or os.environ.get("TEMP") or "/tmp"
    return path[:-1] if len(path) > 1 and path.endswith("/") else path


def _load_libc_realpath() -> Callable[[bytes], str | None] | None:
    """The C library's ``realpath(3)``, which Node's ``realpathSync.native``
    calls: on a case- or normalization-insensitive disk (macOS) it returns
    the names as they are on disk, as ``os.path.realpath`` does not."""
    try:
        import ctypes

        libc = ctypes.CDLL(None, use_errno=True)
        c_realpath, c_free = libc.realpath, libc.free
    except (ImportError, OSError, AttributeError):
        return None
    c_realpath.argtypes, c_realpath.restype = [ctypes.c_char_p, ctypes.c_void_p], ctypes.c_void_p
    c_free.argtypes, c_free.restype = [ctypes.c_void_p], None

    def call(path: bytes) -> str | None:
        found = c_realpath(path, None)
        if not found:
            return None
        try:
            return os.fsdecode(ctypes.string_at(found))
        finally:
            c_free(found)

    return call


_LIBC_REALPATH = _load_libc_realpath() if os.name == "posix" else None


def _realpath(path: str) -> str | None:
    """The real path (links resolved, the names as on disk), or ``None``
    when nothing is there (TS ``nodeHandoffFs.realpath``)."""
    try:
        if _LIBC_REALPATH is None:
            return os.path.realpath(path, strict=True)
        if "\0" in path:
            return None
        return _LIBC_REALPATH(os.fsencode(path))
    except (OSError, ValueError):
        return None


def _identity(path: str) -> str | None:
    try:
        st = os.stat(path)
    except (OSError, ValueError):
        return None
    return f"{st.st_dev}:{st.st_ino}"


def _lstat(path: str) -> tuple[str, int] | None:
    """What is at ``path`` itself (kind, uid); a link is not followed."""
    try:
        st = os.lstat(path)
    except (OSError, ValueError):
        return None
    for kind, test in (("symlink", stat.S_ISLNK), ("dir", stat.S_ISDIR), ("file", stat.S_ISREG)):
        if test(st.st_mode):
            return kind, st.st_uid
    return "other", st.st_uid


def _uid() -> int | None:
    getuid = getattr(os, "getuid", None)
    return getuid() if getuid is not None else None


def _inside(path: str, folder: str) -> bool:
    return path == folder or path.startswith(folder if folder.endswith("/") else f"{folder}/")


def _segments(rel: str) -> list[str]:
    return [s for s in rel.split("/") if s]


def _unique(values: Sequence[Any]) -> list[str]:
    return list(dict.fromkeys(v for v in values if isinstance(v, str) and v))


def _resolved(path: str) -> str:
    """Node's ``path.resolve`` of an absolute POSIX path."""
    stack: list[str] = []
    for s in _segments(path):
        if s == "..":
            if stack:
                stack.pop()
        elif s != ".":
            stack.append(s)
    return "/" + "/".join(stack)


def _js(value: str) -> str:
    """``JSON.stringify`` of a string: a lone surrogate as a ``\\u`` escape."""
    return _LONE_SURROGATE.sub(lambda m: f"\\u{ord(m.group()):04x}", json.dumps(value, ensure_ascii=False))


def _join(folder: str, name: str) -> str:
    """Node's ``path.join``: the joined path, normalized."""
    joined = posixpath.normpath(posixpath.join(folder, name))
    return joined[1:] if joined.startswith("//") else joined


def _home_segment(path: str, home_dirs: Sequence[str]) -> tuple[str, str | None] | None:
    """(home, first name below it) when ``path`` is inside the home folder,
    by spelling in any letter case, then by the identity of each folder
    above it (TS ``homeSegment``)."""
    for h in home_dirs:
        if not _inside(path.lower(), h.lower()):
            continue
        parts = _segments(path)
        depth = len(_segments(h))
        return h, parts[depth] if depth < len(parts) else None
    home_ids = {i for i in (_identity(h) for h in home_dirs) if i is not None}
    if not home_ids:
        return None
    cur, child = path, None
    while True:
        if _identity(cur) in home_ids:
            return cur, child
        up = posixpath.dirname(cur)
        if up == cur:
            return None
        child = posixpath.basename(cur)
        cur = up


def _is_root_or_home(folder: str, home_dirs: Sequence[str]) -> bool:
    real = _realpath(folder) or folder
    if folder == "/" or real == "/":
        return True
    ident = _identity(real)
    if ident is not None and ident == _identity("/"):
        return True
    at = _home_segment(real, home_dirs)
    return at is not None and at[1] is None


def _protected_dir(path: str, home_dirs: Sequence[str]) -> str | None:
    at = _home_segment(path, home_dirs)
    first = at[1].lower() if at is not None and at[1] is not None else None
    match = next((d for d in PROTECTED_HOME_DIRS if d.lower() == first), None)
    if at is not None and match is not None:
        home = at[0] if at[0] in home_dirs else (home_dirs[0] if home_dirs else at[0])
        return _join(home, match)
    if any(s.lower() == ".git" for s in _segments(path)):
        return "a .git folder"
    return None


def _shape_error(path: Any) -> str | None:
    if not isinstance(path, str) or path == "":
        return f"{_NAME} must be an absolute path"
    if _CONTROL_CHARS.search(path):
        return f"{_NAME} must not contain control characters"
    if len(path.encode("utf-16-le", "surrogatepass")) // 2 > OUTPUT_PATH_MAX_CHARS:
        return f"{_NAME} is longer than {OUTPUT_PATH_MAX_CHARS} characters"
    if not path.startswith("/"):
        return f"{_NAME} must be an absolute path, got {_js(path)}"
    if _resolved(path) != path:
        return f'{_NAME} {_js(path)} must have no "." or ".." segments and no repeated or trailing "/"'
    return None


def _location_error(
    path: Any,
    cwd: Any,
    origin_cwd: Any,
    home: str | None,
    tmp_dirs: Sequence[str] | None,
    uid: int | None,
) -> str | None:
    """TS ``locationError``: the shape rule; the parent's real path inside
    an allowed root (never ``/`` or the home folder), with no name below
    that root starting with ``.`` and every folder below it this user's;
    neither the path nor the parent's real path in a protected folder."""
    shape = _shape_error(path)
    if shape:
        return shape
    p: str = path
    home = home if home is not None else os.path.expanduser("~")
    home_dirs = _unique([home, _realpath(home)])
    defaults = [_node_tmpdir(), "/tmp"] if tmp_dirs is None else list(tmp_dirs)
    roots = [r for r in _unique([cwd, origin_cwd, *defaults]) if not _is_root_or_home(r, home_dirs)]
    allowed = f"; allowed folders: {', '.join(roots) or 'none'}"

    def is_protected(candidate: str) -> str | None:
        folder = _protected_dir(candidate, home_dirs)
        return f"{_NAME} {p} is inside {folder}, a protected folder{allowed}" if folder else None

    given = is_protected(p)
    if given:
        return given
    parent = posixpath.dirname(p)
    real_parent = _realpath(parent)
    if real_parent is None:
        return f"{_NAME} {p}: the folder {parent} does not exist{allowed}"
    real = is_protected(posixpath.join(real_parent, posixpath.basename(p)))
    if real:
        return real
    dotted = False
    for root in roots:
        real_root = _realpath(root)
        if real_root is None or not _inside(real_parent, real_root):
            continue
        below = [*_segments(real_parent[len(real_root) :]), posixpath.basename(p)]
        lexical = _segments(p[len(root) :]) if _inside(p, root) else []
        if any(s.startswith(".") for s in [*below, *lexical]):
            dotted = True
            continue
        # Another user's folder below the root could be swapped for a link after this check.
        folder = real_parent
        while folder != real_root and _inside(folder, real_root):
            entry = _lstat(folder)
            if entry is None or entry[0] != "dir" or (uid is not None and entry[1] != uid):
                return f"{_NAME} {p}: the folder {folder} is not a folder you own{allowed}"
            folder = posixpath.dirname(folder)
        return None
    if dotted:
        return f'{_NAME} {p}: no folder or file name below the allowed folder may start with "."{allowed}'
    return f"{_NAME} {p} must be inside one of these folders: {', '.join(roots) or 'none'}"


def output_path_error(
    path: Any,
    *,
    cwd: Any = None,
    origin_cwd: Any = None,
    home: str | None = None,
    tmp_dirs: Sequence[str] | None = None,
    uid: int | None = None,
) -> str | None:
    """Why ``path`` may not take a result file, or ``None`` (TS ``outputPathError``).

    The location rules against the task's folder (``cwd``), the session's
    project folder (``origin_cwd``) and the temp folders (``tmp_dirs``,
    default: Node's ``os.tmpdir()`` and ``/tmp``); a file already there
    must be a regular file (not a link) this user owns, which the JSON then
    replaces. ``home`` defaults to this user's home folder, ``uid`` to this
    process's user id.
    """
    uid = uid if uid is not None else _uid()
    location = _location_error(path, cwd, origin_cwd, home, tmp_dirs, uid)
    if location:
        return location
    entry = _lstat(path)
    if entry is None:
        return None
    if entry[0] != "file" or (uid is not None and entry[1] != uid):
        return f"{_NAME} {path} exists and is not a regular file you own"
    return None


def write_output_file(path: str, text: str, *, cwd: Any = None, origin_cwd: Any = None) -> None:
    """Write ``text`` to ``path`` after the rules pass again (TS
    ``writeOutputFile``): the folder must exist; a link at the path is
    never followed; the opened file must be a regular file this user owns
    with one name, and only then is it truncated. Raises on a refusal."""
    refused = output_path_error(path, cwd=cwd, origin_cwd=origin_cwd)
    if refused:
        raise ValueError(refused)
    # Never through a link, never into a pipe (O_NONBLOCK fails at once with
    # no reader), and no truncation before the opened file is checked.
    # O_BINARY (Windows only): the bytes as given, as Node writes them.
    flags = os.O_WRONLY | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = os.open(path, flags | getattr(os, "O_BINARY", 0), 0o666)
    try:
        st = os.fstat(fd)
        uid = _uid()
        # A second name (a hard link) could sit outside the allowed folders.
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or (uid is not None and st.st_uid != uid):
            raise ValueError("the file there is not a regular file you own with one name")
        os.ftruncate(fd, 0)
        data = memoryview(text.encode("utf-8"))
        while data:
            data = data[os.write(fd, data) :]
    finally:
        os.close(fd)
