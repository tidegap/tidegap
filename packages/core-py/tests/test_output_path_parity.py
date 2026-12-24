"""The location rules of a task's result file (``output_path``), against the
Node core's shared cases (``packages/core-ts/test/fixtures/output-path-rules.json``,
read by ``output-path-rules.test.ts``): the rule function gives Node's
sentence, a tick writes or refuses as Node's tick does, and
``enqueue_provider_call`` refuses at the add. Real links and files in a
temp folder; nothing is written outside it."""

from __future__ import annotations

import json
import logging
import os
import sqlite3
import sys
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from tidegap import DeferOptions, ProviderCallSpec, Scheduler, mock_grid_feed, output_path
from tidegap.output_path import output_path_error, write_output_file
from tidegap.providers.base import DispatchOptions, DispatchResult, ProviderAdapter

FIXTURE: dict[str, Any] = json.loads(
    (Path(__file__).resolve().parents[2] / "core-ts" / "test" / "fixtures" / "output-path-rules.json").read_text(
        encoding="utf-8"
    )
)
CASES: list[dict[str, Any]] = FIXTURE["cases"]

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="the rules are POSIX paths, as on the Node core")


class _Adapter(ProviderAdapter):
    name = "anthropic"

    async def dispatch(self, model: str, prompt: str, options: DispatchOptions | None = None) -> DispatchResult:
        return DispatchResult(text="the answer", model=model, provider="anthropic", input_tokens=1, output_tokens=1)


def _make(tmp: Path, case: dict[str, Any]) -> Any:
    """Make the case's files under ``tmp`` and return its path value."""
    (tmp / "root").mkdir()
    (tmp / "home").mkdir()
    for step in case.get("setup", []):
        if "dir" in step:
            (tmp / step["dir"]).mkdir()
        elif "file" in step:
            (tmp / step["file"]).write_text(step["text"])
        elif "symlink" in step:
            os.symlink(tmp / step["to"], tmp / step["symlink"])
        else:
            os.link(tmp / step["to"], tmp / step["hardlink"])
    if "value" in case:
        return case["value"]
    return case["path"].replace("<tmp>", str(tmp)) + "a" * case.get("name_chars", 0)


def _snapshot(tmp: Path) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for base, dirs, files in os.walk(tmp):
        for name in dirs + files:
            p = os.path.join(base, name)
            if os.path.islink(p):
                out[p] = ("link", os.readlink(p))
            elif os.path.isdir(p):
                out[p] = ("dir",)
            else:
                out[p] = ("file", Path(p).read_bytes())
    return out


def _skip(case: dict[str, Any], tmp: Path) -> None:
    if "skip" in case:
        pytest.skip(case["skip"])
    if case.get("needs") == "case-insensitive" and not (tmp.parent / tmp.name.upper()).exists():
        pytest.skip("needs a disk that ignores letter case")


@pytest.fixture
def tmp(tmp_path: Path) -> Path:
    t = tmp_path / "t"
    t.mkdir()
    return Path(os.path.realpath(t))


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_the_rule_gives_the_node_sentence(case: dict[str, Any], tmp: Path) -> None:
    _skip(case, tmp)
    path = _make(tmp, case)
    expected = case["check"]
    got = output_path_error(path, home=str(tmp / "home"), tmp_dirs=[str(tmp / "root")])
    assert got == (expected.replace("<tmp>", str(tmp)) if expected is not None else None)


@pytest.mark.asyncio
@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
async def test_the_tick_writes_or_refuses_as_node(
    case: dict[str, Any],
    tmp: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    _skip(case, tmp)
    monkeypatch.setenv("HOME", str(tmp / "home"))
    # A relative path a broken write follows lands under ``tmp`` too.
    monkeypatch.chdir(tmp)
    path = _make(tmp, case)
    db = tmp_path / "queue.sqlite"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db), signing=False) as s:
        spec = ProviderCallSpec(provider="anthropic", model="m", prompt="hi")
        rec = await s.enqueue_provider_call(spec, DeferOptions(deadline=datetime.now(UTC) + timedelta(hours=1)))
        rec.scheduled_for = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
        await s._store.upsert(rec)  # type: ignore[union-attr]
        # A body another program wrote reaches only the write.
        with closing(sqlite3.connect(db)) as conn, conn:
            (body,) = conn.execute("SELECT body_json FROM tasks WHERE task_id = ?", (rec.task_id,)).fetchone()
            conn.execute(
                "UPDATE tasks SET body_json = ? WHERE task_id = ?",
                (json.dumps({**json.loads(body), "output_path": path}), rec.task_id),
            )
        before = _snapshot(tmp)
        with caplog.at_level(logging.WARNING):
            await s.tick({"anthropic": _Adapter()})
        loaded = await s.load_persisted_task(rec.task_id)
    assert loaded is not None and loaded.status == "completed"
    after = _snapshot(tmp)
    warned = [r.getMessage() for r in caplog.records if "failed to write output_path=" in r.getMessage()]
    if case["write"] == "written":
        target = os.path.join(output_path._realpath(os.path.dirname(path)) or "", os.path.basename(path))
        assert json.loads(Path(target).read_text())["taskId"] == rec.task_id
        before.pop(target, None)
        after.pop(target)
        assert warned == []
    else:
        assert len(warned) == (1 if case["write"] == "refused" else 0)
    assert after == before


@pytest.mark.asyncio
async def test_the_add_refuses_a_path_the_rules_refuse(tmp: Path) -> None:
    """The failing input of the defect: the ``..`` path is refused when the
    task is added, with Node's sentence, and no row is stored."""
    (tmp / "sub").mkdir()
    path = f"{tmp}/sub/../escape.json"
    async with Scheduler(feed=mock_grid_feed(), signing=False) as s:
        spec = ProviderCallSpec(provider="anthropic", model="m", prompt="hi", output_path=path)
        with pytest.raises(ValueError) as err:
            await s.enqueue_provider_call(spec, DeferOptions(deadline=datetime.now(UTC) + timedelta(hours=1)))
        assert s.list_tasks() == []
    assert str(err.value) == (
        f'enqueue_provider_call: output path "{path}" must have no "." or ".." segments '
        'and no repeated or trailing "/"'
    )
    assert not (tmp / "escape.json").exists()


@pytest.mark.asyncio
async def test_the_add_takes_a_path_in_the_temp_folder(tmp: Path) -> None:
    async with Scheduler(feed=mock_grid_feed(), signing=False) as s:
        spec = ProviderCallSpec(provider="anthropic", model="m", prompt="hi", output_path=f"{tmp}/out.json")
        rec = await s.enqueue_provider_call(spec, DeferOptions(deadline=datetime.now(UTC) + timedelta(hours=1)))
    assert rec.status == "scheduled"


def test_the_task_and_session_folders_are_allowed_folders(tmp: Path) -> None:
    """``cwd`` (a handoff's folder) and ``origin_cwd`` (the session's project
    folder) are allowed folders beside the temp folders, as in Node."""
    for name in ("work", "project", "other"):
        (tmp / name).mkdir()
    folders = {"cwd": str(tmp / "work"), "origin_cwd": str(tmp / "project"), "tmp_dirs": [], "home": str(tmp)}
    assert output_path_error(f"{tmp}/work/out.json", **folders) is None
    assert output_path_error(f"{tmp}/project/out.json", **folders) is None
    assert output_path_error(f"{tmp}/other/out.json", **folders) == (
        f"output path {tmp}/other/out.json must be inside one of these folders: {tmp}/work, {tmp}/project"
    )


def test_the_write_never_follows_a_link_put_after_the_check(tmp: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A link put at the path between the check and the open: the open
    refuses it (``O_NOFOLLOW``) and the file it names keeps its text."""
    victim = tmp / "victim.txt"
    victim.write_text("keep")
    os.symlink(victim, tmp / "out.json")
    monkeypatch.setattr(output_path, "output_path_error", lambda *a, **k: None)
    with pytest.raises(OSError):
        write_output_file(str(tmp / "out.json"), "{}")
    assert victim.read_text() == "keep"
