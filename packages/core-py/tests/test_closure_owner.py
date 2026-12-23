"""A closure row records its owner (the TS ``test/closure-owner.test.ts``).

The ``created`` event of a row with no body holds ``owner: {pid,
started_at}`` of the process that queued it, in the shape
``packages/core-ts/test/fixtures/closure-owner.json`` pins for both cores.
When ``ps`` cannot give this process's start time, the row gets no owner
fact. A row with the fact of a live owner lists, shows and runs as before;
``test_closure_dead_owner.py`` covers the tick that reads it.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import re
import sqlite3
import subprocess
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from tidegap import DeferOptions, ProviderCallSpec, Scheduler, mock_grid_feed
from tidegap import scheduler as scheduler_module

FIXTURE: dict[str, Any] = json.loads(
    (
        Path(__file__).resolve().parents[2]
        / "core-ts"
        / "test"
        / "fixtures"
        / "closure-owner.json"
    ).read_text()
)
FACT: dict[str, Any] = FIXTURE["fact"]
STARTED_AT = re.compile(FACT["started_at_pattern"])
TOLERANCE_S: float = FIXTURE["start_time_tolerance_ms"] / 1000


@pytest.fixture(autouse=True)
def _fresh_start_time_cache():
    """Each test reads this process's start time anew (it is cached per pid)."""
    scheduler_module._OWN_STARTED_AT.clear()
    yield
    scheduler_module._OWN_STARTED_AT.clear()


def _created(db: Path, task_id: str) -> dict[str, Any] | None:
    with contextlib.closing(sqlite3.connect(db)) as conn:
        row = conn.execute(
            "SELECT details FROM task_events WHERE task_id = ? AND kind = ? ORDER BY id",
            (task_id, FACT["event"]),
        ).fetchone()
    return json.loads(row[0]) if row else None


def _kinds(db: Path, task_id: str) -> list[str]:
    with contextlib.closing(sqlite3.connect(db)) as conn:
        rows = conn.execute(
            "SELECT kind FROM task_events WHERE task_id = ? ORDER BY id", (task_id,)
        ).fetchall()
    return [r[0] for r in rows]


def _assert_own_fact(details: dict[str, Any]) -> None:
    owner = details[FACT["key"]]
    assert sorted(owner) == FACT["fields"]
    assert owner["pid"] == os.getpid()
    assert STARTED_AT.match(owner["started_at"])


def test_the_fixture_names_each_case_a_reader_must_decide() -> None:
    cases = {d["case"] for d in FIXTURE["decisions"]}
    assert {"fact_absent", "alive", "gone", "pid_reused", "start_time_unknown"} <= cases
    for d in FIXTURE["decisions"]:
        assert d["outcome"] in ("keep", "fail")
        if d["owner"] is not None:
            assert sorted(d["owner"]) == FACT["fields"]
            assert STARTED_AT.match(d["owner"]["started_at"])
        # An absent fact or a start time nobody can read never fails a row.
        process = d["process"] or {}
        if d["owner"] is None or (
            process.get("exists") and not process.get("own") and process["ps_started_at"] is None
        ):
            assert d["outcome"] == "keep"


def test_ps_start_time_is_utc_whole_seconds_of_the_real_process() -> None:
    before = datetime.now(UTC).replace(microsecond=0)
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    try:
        after = datetime.now(UTC)
        started_at = scheduler_module._process_started_at(child.pid)
        if started_at is None:
            pytest.skip("ps gives no lstart here")
        assert STARTED_AT.match(started_at)
        at = datetime.fromisoformat(started_at.replace("Z", "+00:00"))
        assert before - timedelta(seconds=TOLERANCE_S) <= at <= after
    finally:
        child.kill()
        child.wait()


def test_ps_start_time_ignores_the_callers_time_zone_and_locale(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``lstart`` prints local time in the locale's words: the read sets
    TZ=UTC and LC_ALL=C itself, so a host with another zone (and its DST)
    or language reads the same instant."""
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    try:
        plain = scheduler_module._process_started_at(child.pid)
        if plain is None:
            pytest.skip("ps gives no lstart here")
        for tz, lang in (("America/New_York", "de_DE.UTF-8"), ("Asia/Kolkata", "ja_JP.UTF-8")):
            monkeypatch.setenv("TZ", tz)
            monkeypatch.setenv("LC_ALL", lang)
            monkeypatch.setenv("LANG", lang)
            assert scheduler_module._process_started_at(child.pid) == plain
    finally:
        child.kill()
        child.wait()


@pytest.mark.parametrize(
    ("stdout", "returncode", "expected"),
    [
        # macOS and procps-ng: a one-digit day is padded with a space.
        ("Wed Dec 23 10:00:00 2026\n", 0, "2026-12-23T10:00:00.000Z"),
        ("Thu Dec  3 09:05:07 2026\n", 0, "2026-12-03T09:05:07.000Z"),
        # A local DST gap does not exist in UTC: the read is UTC.
        ("Sun Mar  8 02:30:00 2026\n", 0, "2026-03-08T02:30:00.000Z"),
        # No such process: ps prints nothing and fails.
        ("", 1, None),
        # BusyBox ps has no lstart (and no -p): it fails.
        ("", 2, None),
        # A ps that ignored LC_ALL and printed other words, or another form.
        ("Mi Dez 23 10:00:00 2026\n", 0, None),
        ("2026-12-23 10:00:00\n", 0, None),
        ("Wed Dec 32 10:00:00 2026\n", 0, None),
    ],
)
def test_ps_start_time_parser(
    monkeypatch: pytest.MonkeyPatch, stdout: str, returncode: int, expected: str | None
) -> None:
    seen: list[dict[str, str]] = []

    def fake_run(args: list[str], **kw: Any) -> subprocess.CompletedProcess[str]:
        seen.append(kw["env"])
        return subprocess.CompletedProcess(args, returncode, stdout=stdout, stderr="")

    monkeypatch.setattr(scheduler_module.subprocess, "run", fake_run)
    assert scheduler_module._process_started_at(4242) == expected
    assert (seen[0]["TZ"], seen[0]["LC_ALL"]) == ("UTC", "C")


def test_own_start_time_is_read_once_per_process(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[int] = []
    monkeypatch.setattr(
        scheduler_module,
        "_process_started_at",
        lambda pid: calls.append(pid) or FACT["example"]["started_at"],
    )
    first = scheduler_module._own_process()
    assert scheduler_module._own_process() == first == {
        "pid": os.getpid(),
        "started_at": FACT["example"]["started_at"],
    }
    assert calls == [os.getpid()]


async def test_enqueue_writes_the_owner_fact(tmp_path: Path) -> None:
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        result = await asyncio.wait_for(
            s.defer(lambda: "done", DeferOptions(deadline=datetime.now(UTC) + timedelta(minutes=1))),
            timeout=5,
        )
        task_id = s.list_tasks()[0].task_id
    assert result == "done"
    details = _created(db, task_id)
    assert details is not None
    _assert_own_fact(details)
    assert set(details) == {"deadline", FACT["key"]}


async def test_the_schedule_write_that_lands_first_writes_the_one_created_event(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The background insert of ``enqueue`` lands after the schedule loop's
    first write inserted the row: the row still gets one ``created`` event,
    with the owner, from the write that inserted it."""
    gate = asyncio.Event()
    insert = scheduler_module._TaskStore.insert_if_absent

    async def late_insert(self: Any, *args: Any, **kwargs: Any) -> bool:
        await gate.wait()
        return await insert(self, *args, **kwargs)

    monkeypatch.setattr(scheduler_module._TaskStore, "insert_if_absent", late_insert)
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        result = await asyncio.wait_for(
            s.defer(lambda: "done", DeferOptions(deadline=datetime.now(UTC) + timedelta(minutes=1))),
            timeout=5,
        )
        task_id = s.list_tasks()[0].task_id
        gate.set()
        await asyncio.gather(*list(s._background))
    assert result == "done"
    assert _kinds(db, task_id) == ["created", "completed"]
    details = _created(db, task_id)
    assert details is not None
    _assert_own_fact(details)


async def test_no_ps_writes_no_owner_fact(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def no_ps(*_a: Any, **_k: Any) -> Any:
        raise FileNotFoundError("ps")

    monkeypatch.setattr(scheduler_module.subprocess, "run", no_ps)
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        await asyncio.wait_for(
            s.defer(lambda: 1, DeferOptions(deadline=datetime.now(UTC) + timedelta(minutes=1))),
            timeout=5,
        )
        task_id = s.list_tasks()[0].task_id
    details = _created(db, task_id)
    assert details is not None
    assert FACT["key"] not in details


async def test_a_row_with_a_body_carries_no_owner_fact(tmp_path: Path) -> None:
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        rec = await s.enqueue_provider_call(
            ProviderCallSpec(provider="anthropic", model="m", prompt="hi"),
            DeferOptions(deadline=datetime.now(UTC) + timedelta(hours=6), region="DE"),
        )
    assert FACT["key"] not in (_created(db, rec.task_id) or {})


async def test_a_row_with_the_fact_lists_and_runs_as_before(tmp_path: Path) -> None:
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        await asyncio.wait_for(
            s.defer(lambda: "ok", DeferOptions(deadline=datetime.now(UTC) + timedelta(minutes=1))),
            timeout=5,
        )
        task_id = s.list_tasks()[0].task_id
    # This core writes no `dispatched` for a closure run (README, "Task events").
    assert _kinds(db, task_id) == ["created", "completed"]
    # A Node-written closure row whose owner lives (this process, with its
    # own start time): this core's tick and list read it as before and leave
    # it alone.
    owner = scheduler_module._own_process()
    assert owner is not None
    now = datetime.now(UTC)
    with contextlib.closing(sqlite3.connect(db)) as conn, conn:
        conn.execute(
            "INSERT INTO tasks (task_id, status, enqueued_at, scheduled_for, region, deadline) "
            "VALUES ('node:closure', 'scheduled', ?, ?, 'DE', ?)",
            (
                (now - timedelta(minutes=5)).isoformat(),
                (now - timedelta(minutes=1)).isoformat(),
                (now + timedelta(hours=1)).isoformat(),
            ),
        )
        conn.execute(
            "INSERT INTO task_events (task_id, at, kind, actor, details) "
            "VALUES ('node:closure', ?, 'created', 'cli', ?)",
            (now.isoformat(), json.dumps({"deadline": "x", FACT["key"]: owner})),
        )
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        await s.tick({})
        rows = {r.task_id: r.status for r in await s.list_persisted_tasks()}
    assert rows == {task_id: "completed", "node:closure": "scheduled"}
    assert _kinds(db, "node:closure") == ["created"]
