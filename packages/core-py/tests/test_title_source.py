"""Who wrote a task's title: ``tasks.title_source``, Python side.

The Python core stores ``typed`` or ``derived`` by the TS rule, once, at
insert. It has no title option, so its provider call writes ``derived`` and
its closure writes nothing. No update, completion, redaction or tick changes
the value. The migration adds ``tasks.title_source`` and, on a ledger the TS
core gave a ``jobs`` table, ``jobs.title_source`` (this port never writes
jobs). The cases come from the fixture the TS suite reads.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import sqlite3
from dataclasses import fields
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import aiosqlite
import pytest

from tests.test_tick import FakeAdapter
from tidegap import DeferOptions, ProviderCallSpec, Scheduler, mock_grid_feed
from tidegap.scheduler import _add_text_column, _TaskStore

FIXTURE: dict[str, Any] = json.loads(
    (
        Path(__file__).resolve().parents[2] / "core-ts" / "test" / "fixtures" / "title-source.json"
    ).read_text(encoding="utf-8")
)
PY_WRITES = [c for c in FIXTURE["writes"] if "py" in c["twins"]]

# The TS-only jobs table of an older TS core, abridged to its NOT NULL columns.
TS_JOBS_TABLE = """
CREATE TABLE jobs (
  job_id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL,
  cadence TEXT NOT NULL, time_zone TEXT NOT NULL, runner TEXT NOT NULL,
  template_json TEXT NOT NULL, caps_json TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
"""


def _deadline() -> datetime:
    return datetime.now(UTC) + timedelta(hours=6)


def _past() -> str:
    return (datetime.now(UTC) - timedelta(minutes=1)).isoformat()


def _columns(path: Path, table: str) -> list[str]:
    with contextlib.closing(sqlite3.connect(path)) as conn:
        return [r[0] for r in conn.execute(f"SELECT name FROM pragma_table_info('{table}')")]


def _stored(path: Path, task_id: str) -> tuple[str | None, str | None]:
    with contextlib.closing(sqlite3.connect(path)) as conn:
        row = conn.execute(
            "SELECT title, title_source FROM tasks WHERE task_id = ?", (task_id,)
        ).fetchone()
    return row[0], row[1]


def _sql(path: Path, sql: str, *params: object) -> None:
    with contextlib.closing(sqlite3.connect(path)) as conn, conn:
        conn.execute(sql, params)


async def _create_ledger(path: Path) -> None:
    store = _TaskStore(str(path))
    await store.connect()
    await store.close()


def _insert_row(
    path: Path,
    task_id: str,
    source: str | None,
    *,
    body: dict[str, object] | None = None,
    job_id: str | None = None,
) -> None:
    """A due row another writer (the TS core) stored with ``source``."""
    _sql(
        path,
        "INSERT INTO tasks (task_id, status, enqueued_at, scheduled_for, region, body_json, "
        "deadline, title, title_source, job_id) VALUES (?, 'scheduled', ?, ?, 'DE', ?, ?, "
        "'Mail triage', ?, ?)",
        task_id,
        _past(),
        _past(),
        json.dumps(body) if body is not None else None,
        _deadline().isoformat(),
        source,
        job_id,
    )


def test_a_python_caller_has_no_title_option() -> None:
    """The fixture tags only the no-title cases for this core. A title option
    would make ``typed`` reachable here: tag its cases then."""
    assert "title" not in {f.name for f in fields(DeferOptions)}
    assert "title" not in {f.name for f in fields(ProviderCallSpec)}
    assert {c["path"] for c in PY_WRITES} == {"provider_call", "closure"}
    assert all("title" not in c for c in PY_WRITES)


@pytest.mark.parametrize("case", PY_WRITES, ids=[c["case"] for c in PY_WRITES])
async def test_a_python_writer_stores_the_fixture_value(tmp_path: Path, case: dict[str, Any]) -> None:
    path = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(path)) as sched:
        if case["path"] == "provider_call":
            record = await sched.enqueue_provider_call(
                ProviderCallSpec(provider="anthropic", model="m", prompt=case["input"]),
                DeferOptions(deadline=_deadline()),
            )
        else:

            async def closure() -> str:
                return "done"

            record = sched.enqueue(closure, DeferOptions(deadline=_deadline()))
            await asyncio.gather(*sched._background)
        loaded = await sched.load_persisted_task(record.task_id)
    expect = case["expect"]
    assert _stored(path, record.task_id) == (expect["title"], expect["title_source"])
    assert record.title_source == expect["title_source"]
    assert loaded is not None and loaded.title_source == expect["title_source"]


async def test_a_prompt_that_gives_no_title_stores_no_source(tmp_path: Path) -> None:
    path = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(path)) as sched:
        record = await sched.enqueue_provider_call(
            ProviderCallSpec(provider="anthropic", model="m", prompt=" \n\t"),
            DeferOptions(deadline=_deadline()),
        )
    assert _stored(path, record.task_id) == (None, None)


@pytest.mark.parametrize("case", FIXTURE["reads"], ids=[str(c["stored"]) for c in FIXTURE["reads"]])
async def test_a_read_returns_the_stored_value(tmp_path: Path, case: dict[str, Any]) -> None:
    path = tmp_path / "queue.db"
    await _create_ledger(path)
    _insert_row(path, "t1", case["stored"])
    store = _TaskStore(str(path))
    await store.connect()
    try:
        record = await store.load("t1")
        listed = await store.list_all()
    finally:
        await store.close()
    assert record is not None and record.title_source == case["record"]
    assert [r.title_source for r in listed] == [case["record"]]
    # A reader that must not show prompt text fails closed.
    assert ("typed" if record.title_source == "typed" else "derived") == case["reader"]


@pytest.mark.parametrize("stored", ["typed", None])
async def test_no_python_write_to_an_existing_row_changes_it(
    tmp_path: Path, stored: str | None
) -> None:
    path = tmp_path / "queue.db"
    await _create_ledger(path)
    _insert_row(path, "t1", stored)
    store = _TaskStore(str(path))
    await store.connect()
    try:
        record = await store.load("t1")
        assert record is not None
        record.title_source = "derived"
        assert not await store.insert_if_absent(record)
        assert await store.claim_scheduled("t1")
        record.status = "failed"
        record.error = "python ticker"
        await store.upsert(record)
        again = await store.load("t1")
    finally:
        await store.close()
    assert again is not None and again.status == "failed"
    assert _stored(path, "t1") == ("Mail triage", stored)


async def test_completion_and_redaction_keep_the_value(tmp_path: Path) -> None:
    path = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(path)) as sched:
        record = await sched.enqueue_provider_call(
            ProviderCallSpec(provider="anthropic", model="m", prompt="Summarize my inbox"),
            DeferOptions(deadline=_deadline(), task_id="t1"),
        )
        record.scheduled_for = _past()
        await sched._store.upsert(record)  # type: ignore[union-attr]
        result = await sched.tick({"anthropic": FakeAdapter()})
        loaded = await sched.load_persisted_task("t1")
    assert result.dispatched == 1
    assert loaded is not None and loaded.status == "completed"
    assert _stored(path, "t1") == ("Summarize my inbox", "derived")


async def test_the_tick_that_holds_rows_for_node_writes_neither_column(tmp_path: Path) -> None:
    path = tmp_path / "queue.db"
    _sql(path, TS_JOBS_TABLE)
    await _create_ledger(path)
    _sql(
        path,
        "INSERT INTO jobs (job_id, title, status, cadence, time_zone, runner, template_json, "
        "caps_json, created_at, updated_at, title_source) VALUES ('job-0000000a', 'Digest', "
        "'active', 'daily', 'UTC', 'prompt', '{}', '{}', ?, ?, 'typed')",
        _past(),
        _past(),
    )
    llm = {"type": "provider_call", "provider": "anthropic", "model": "m", "prompt": "hi"}
    command = {**llm, "provider": "command", "command": {"run": "echo hi", "secrets": []}}
    _insert_row(path, "job-0000000a~1", "typed", body=llm, job_id="job-0000000a")
    _insert_row(path, "cmd-1", "derived", body=command)
    async with Scheduler(feed=mock_grid_feed(), db_path=str(path)) as sched:
        result = await sched.tick({"anthropic": FakeAdapter()})
    assert sorted(result.held_for_node) == ["cmd-1", "job-0000000a~1"]
    assert _stored(path, "job-0000000a~1") == ("Mail triage", "typed")
    assert _stored(path, "cmd-1") == ("Mail triage", "derived")
    with contextlib.closing(sqlite3.connect(path)) as conn:
        assert conn.execute("SELECT title_source FROM jobs").fetchall() == [("typed",)]


async def test_a_fresh_python_ledger_has_the_tasks_column_and_no_jobs_table(tmp_path: Path) -> None:
    path = tmp_path / "queue.db"
    await _create_ledger(path)
    assert _columns(path, "tasks")[-1] == "title_source"
    assert _columns(path, "jobs") == []


async def test_an_older_ledger_migrates_once_without_index_or_backfill(tmp_path: Path) -> None:
    path = tmp_path / "queue.db"
    with contextlib.closing(sqlite3.connect(path)) as conn, conn:
        # The ledger of a core before this column (the tasks table abridged).
        conn.executescript(
            "CREATE TABLE tasks (task_id TEXT PRIMARY KEY, status TEXT NOT NULL, "
            "enqueued_at TEXT NOT NULL, completed_at TEXT, region TEXT NOT NULL, title TEXT);"
            + TS_JOBS_TABLE
        )
    _sql(
        path,
        "INSERT INTO tasks (task_id, status, enqueued_at, region, title) "
        "VALUES ('old', 'completed', '2026-10-01T00:00:00Z', 'DE', 'Mail triage')",
    )
    await _create_ledger(path)
    await _create_ledger(path)
    tasks, jobs = _columns(path, "tasks"), _columns(path, "jobs")
    assert tasks[-1] == "title_source" and tasks.count("title_source") == 1
    assert jobs[-1] == "title_source" and jobs.count("title_source") == 1
    assert _stored(path, "old") == ("Mail triage", None)
    with contextlib.closing(sqlite3.connect(path)) as conn:
        indexed = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'index' AND sql LIKE '%title_source%'"
        ).fetchall()
    assert indexed == []


async def test_the_loser_of_a_migration_race_does_not_fail(tmp_path: Path) -> None:
    """Two opens both see no column; the second ALTER meets a duplicate."""
    path = tmp_path / "queue.db"
    await _create_ledger(path)
    async with aiosqlite.connect(path) as conn:
        assert not await _add_text_column(conn, "tasks", "title_source")
    assert _columns(path, "tasks").count("title_source") == 1
