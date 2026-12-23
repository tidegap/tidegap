"""The tick ends the closure rows of a gone owner (the TS
``test/closure-dead-owner.test.ts``).

A row with no body whose ``created`` event names a process that ended fails
as interrupted, once, with no retry. A row whose owner may live stays: the
decision table of ``packages/core-ts/test/fixtures/closure-owner.json``, its
``rules`` in order. Owner processes are this test's own children; a live
child ends when the test closes its stdin, so no test signals a process.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import sqlite3
import subprocess
import sys
import time
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from tidegap import Scheduler, mock_grid_feed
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
GONE_ERROR = scheduler_module._CLOSURE_OWNER_GONE_ERROR
FAILED_DETAILS = {
    "error": GONE_ERROR,
    "reason": "interrupted",
    "attempts": 1,
    "failure_class": "interrupted",
}


@pytest.fixture(autouse=True)
def _fresh_start_time_cache() -> Iterator[None]:
    scheduler_module._OWN_STARTED_AT.clear()
    yield
    scheduler_module._OWN_STARTED_AT.clear()


# ---- the rule against the fixture's decision table ----


def _cases() -> list[tuple[dict[str, Any], str]]:
    return [
        (d, platform)
        for d in FIXTURE["decisions"]
        for platform in ([d["platform"]] if "platform" in d else ["darwin", "linux"])
    ]


@pytest.mark.parametrize(
    ("decision", "platform"), _cases(), ids=[f"{d['case']}-{p}" for d, p in _cases()]
)
def test_the_rule_decides_each_fixture_case(decision: dict[str, Any], platform: str) -> None:
    owner = scheduler_module._read_owner(
        {} if decision["owner"] is None else {"owner": decision["owner"]}
    )
    p = decision["process"] or {}
    own = p.get("own", False)
    probe = scheduler_module._OwnerProbe(
        pid=decision["owner"]["pid"] if own else 999_999_999,
        platform=platform,
        own_started_at=lambda: p.get("own_started_at", "2026-12-23T12:00:00.000Z"),
        exists=lambda _pid: p.get("exists", True),
        started_at=lambda _pid: p.get("ps_started_at"),
    )
    gone = owner is not None and scheduler_module._owner_gone(owner, probe)
    assert ("fail" if gone else "keep") == decision["outcome"]


def test_the_tolerance_and_platforms_are_the_fixtures() -> None:
    assert timedelta(
        milliseconds=FIXTURE["start_time_tolerance_ms"]
    ) == scheduler_module._START_TIME_TOLERANCE
    assert sorted(scheduler_module._STORED_START_TIME_PLATFORMS) == sorted(
        FIXTURE["stored_start_time_platforms"]
    )


@pytest.mark.parametrize(
    "owner",
    [{"pid": 0}, {"pid": -1}, {"pid": 1.5}, {"pid": "4242"}, {"pid": True},
     {"pid": 4242, "started_at": "soon"}, {"pid": 4242, "started_at": 17}, "4242", None],
)
def test_a_malformed_fact_is_not_read(owner: Any) -> None:
    if isinstance(owner, dict):
        owner = {"started_at": "2026-12-23T10:00:00.000Z", **owner}
    assert scheduler_module._read_owner({"owner": owner}) is None


def test_a_whole_float_pid_reads_as_the_integer_node_parses() -> None:
    # JSON 4242.0 is the integer 4242 in Node.
    assert scheduler_module._read_owner(
        {"owner": {"pid": 4242.0, "started_at": "2026-12-23T10:00:00.000Z"}}
    ) == {"pid": 4242, "started_at": "2026-12-23T10:00:00.000Z"}


# ---- the tick and a closure row's owner ----


@pytest.fixture
def db(tmp_path: Path) -> Path:
    path = tmp_path / "queue.db"

    async def create() -> None:
        async with Scheduler(feed=mock_grid_feed(), db_path=str(path)):
            pass

    asyncio.run(create())
    return path


def _exited_pid() -> int:
    """The pid of a child this test started and waited for: no process has it now."""
    out = subprocess.run(
        [sys.executable, "-c", "import os; print(os.getpid())"],
        capture_output=True, text=True, check=True, timeout=30,
    )
    return int(out.stdout)


@contextlib.contextmanager
def _live_child() -> Iterator[int]:
    """A child that waits until the test closes its stdin, then exits."""
    child = subprocess.Popen(
        [sys.executable, "-c", "import sys; sys.stdin.read()"], stdin=subprocess.PIPE
    )
    try:
        yield child.pid
    finally:
        assert child.stdin is not None
        child.stdin.close()
        child.wait(timeout=30)


def _ps_started_at(pid: int) -> str:
    started = scheduler_module._process_started_at(pid)
    if started is None:
        pytest.skip("ps gives no start time on this host")
    return started


STARTED = "2026-12-23T10:00:00.000Z"


def _shift(iso: str, seconds: float) -> str:
    at = scheduler_module._parse_iso(iso)
    assert at is not None
    return scheduler_module._iso_utc(at + timedelta(seconds=seconds))


def _insert(
    db: Path,
    task_id: str,
    status: str,
    owner: Any,
    *,
    body: str | None = None,
    job_id: str | None = None,
    scheduled_in: timedelta = timedelta(hours=1),
) -> None:
    now = datetime.now(UTC)
    details: dict[str, Any] = {"deadline": (now + timedelta(hours=6)).isoformat()}
    if owner is not None:
        details["owner"] = owner
    with contextlib.closing(sqlite3.connect(db)) as conn, conn:
        conn.execute(
            "INSERT INTO tasks (task_id, status, enqueued_at, scheduled_for, region, deadline, "
            "body_json, job_id) VALUES (?, ?, ?, ?, 'DE', ?, ?, ?)",
            (
                task_id,
                status,
                (now - timedelta(minutes=5)).isoformat(),
                (now + scheduled_in).isoformat(),
                (now + timedelta(hours=6)).isoformat(),
                body,
                job_id,
            ),
        )
        conn.execute(
            "INSERT INTO task_events (task_id, at, kind, actor, details) "
            "VALUES (?, ?, 'created', 'cli', ?)",
            (task_id, now.isoformat(), json.dumps(details)),
        )


def _status(db: Path, task_id: str) -> tuple[str, str | None]:
    with contextlib.closing(sqlite3.connect(db)) as conn:
        row = conn.execute("SELECT status, error FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
    return row[0], row[1]


def _events(db: Path, task_id: str) -> list[tuple[str, dict[str, Any]]]:
    with contextlib.closing(sqlite3.connect(db)) as conn:
        rows = conn.execute(
            "SELECT kind, details FROM task_events WHERE task_id = ? ORDER BY id", (task_id,)
        ).fetchall()
    return [(kind, json.loads(details) if details else {}) for kind, details in rows]


async def _tick(db: Path) -> Any:
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        return await s.tick({})


def _failed_ids(result: Any) -> list[str]:
    return [e.task_id for e in result.results if e.status == "failed"]


@pytest.fixture
def probe_calls(monkeypatch: pytest.MonkeyPatch) -> dict[str, list[int]]:
    """Records each signal 0 and each ``ps`` read of an owner pid."""
    calls: dict[str, list[int]] = {"exists": [], "ps": []}
    exists, started_at = scheduler_module._process_exists, scheduler_module._process_started_at

    def counted_exists(pid: int) -> bool:
        calls["exists"].append(pid)
        return exists(pid)

    def counted_started_at(pid: int) -> str | None:
        calls["ps"].append(pid)
        return started_at(pid)

    monkeypatch.setattr(scheduler_module, "_process_exists", counted_exists)
    monkeypatch.setattr(scheduler_module, "_process_started_at", counted_started_at)
    return calls


_OWNER_SCRIPT = """
import asyncio, sys
from datetime import UTC, datetime, timedelta
from tidegap import DeferOptions, Scheduler, mock_grid_feed

async def main():
    s = Scheduler(feed=mock_grid_feed(), db_path=sys.argv[1])
    await s.connect()
    rec = s.enqueue(lambda: 1, DeferOptions(deadline=datetime.now(UTC) + timedelta(hours=6)))
    await asyncio.gather(*list(s._background))
    await s.shutdown()
    print(rec.task_id)

asyncio.run(main())
"""


def test_a_closure_whose_process_ended_fails_as_interrupted_once(db: Path) -> None:
    """The A reproduction: a Python process enqueues a closure task and exits."""
    out = subprocess.run(
        [sys.executable, "-c", _OWNER_SCRIPT, str(db)],
        capture_output=True, text=True, check=True, timeout=60,
    )
    task_id = out.stdout.strip().splitlines()[-1]
    assert _status(db, task_id)[0] in ("queued", "scheduled")
    assert "owner" in _events(db, task_id)[0][1]

    first = asyncio.run(_tick(db))
    assert [(e.task_id, e.status, e.error) for e in first.results] == [
        (task_id, "failed", GONE_ERROR)
    ]
    assert first.failed == 1
    assert _status(db, task_id) == ("failed", GONE_ERROR)
    assert [k for k, _ in _events(db, task_id)] == ["created", "failed"]
    assert _events(db, task_id)[1][1] == FAILED_DETAILS

    second = asyncio.run(_tick(db))
    assert second.results == []
    assert [k for k, _ in _events(db, task_id)] == ["created", "failed"]


def test_owner_exited_scheduled_queued_and_running_rows_fail_each_once(db: Path) -> None:
    pid = _exited_pid()
    owner = {"pid": pid, "started_at": "2026-12-23T10:00:00.000Z"}
    for status in ("scheduled", "queued", "running"):
        _insert(db, f"c-{status}", status, owner)
    result = asyncio.run(_tick(db))
    assert sorted(_failed_ids(result)) == ["c-queued", "c-running", "c-scheduled"]
    for status in ("scheduled", "queued", "running"):
        assert _status(db, f"c-{status}") == ("failed", GONE_ERROR)
        assert _events(db, f"c-{status}")[-1] == ("failed", FAILED_DETAILS)
    assert asyncio.run(_tick(db)).results == []


def test_owner_alive_the_rows_stay_and_ps_reads_the_pid_once(
    db: Path, probe_calls: dict[str, list[int]]
) -> None:
    with _live_child() as pid:
        owner = {"pid": pid, "started_at": _ps_started_at(pid)}
        probe_calls["ps"].clear()
        _insert(db, "c-1", "scheduled", owner)
        _insert(db, "c-2", "queued", owner)
        result = asyncio.run(_tick(db))
    assert result.results == []
    assert _status(db, "c-1")[0] == "scheduled"
    assert _status(db, "c-2")[0] == "queued"
    assert probe_calls == {"exists": [pid], "ps": [pid]}


@pytest.mark.parametrize(
    ("platform", "shift_s", "outcome"),
    [("darwin", -10, "failed"), ("linux", -10, "scheduled"), ("darwin", 10, "scheduled")],
)
def test_pid_reused_fails_only_where_ps_stores_the_start_time(
    db: Path, monkeypatch: pytest.MonkeyPatch, platform: str, shift_s: float, outcome: str
) -> None:
    # The recorded start 10 s before the ps start reads as a pid reused later.
    monkeypatch.setattr(scheduler_module, "_platform", lambda: platform)
    with _live_child() as pid:
        _insert(db, "c", "scheduled", {"pid": pid, "started_at": _shift(_ps_started_at(pid), shift_s)})
        asyncio.run(_tick(db))
    assert _status(db, "c")[0] == outcome


def test_another_users_live_process_keeps_the_row(db: Path) -> None:
    try:
        os.kill(1, 0)
    except PermissionError:
        pass
    else:
        pytest.skip("this user may signal pid 1 (root)")
    _insert(db, "c", "scheduled", {"pid": 1, "started_at": _ps_started_at(1)})
    assert asyncio.run(_tick(db)).results == []
    assert _status(db, "c")[0] == "scheduled"


def test_ps_unreadable_for_a_live_pid_keeps_the_row(
    db: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    with _live_child() as pid:
        owner = {"pid": pid, "started_at": _ps_started_at(pid)}
        monkeypatch.setattr(scheduler_module, "_process_started_at", lambda _pid: None)
        _insert(db, "c", "scheduled", owner)
        asyncio.run(_tick(db))
    assert _status(db, "c")[0] == "scheduled"


def test_a_slow_ps_stops_at_the_tick_budget_and_the_unread_rows_stay(
    db: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Each read takes 30 ms against a 50 ms budget: the third pid is never read.
    reads: list[int] = []

    def slow_ps(pid: int) -> str:
        reads.append(pid)
        time.sleep(0.03)
        return _shift(STARTED, 10)

    monkeypatch.setattr(scheduler_module, "_OWNER_PS_BUDGET_S", 0.05)
    monkeypatch.setattr(scheduler_module, "_platform", lambda: "darwin")
    monkeypatch.setattr(scheduler_module, "_process_exists", lambda _pid: True)
    monkeypatch.setattr(scheduler_module, "_process_started_at", slow_ps)
    pids = [900_001, 900_002, 900_003]
    for pid in pids:
        _insert(db, f"c-{pid}", "scheduled", {"pid": pid, "started_at": STARTED})
    asyncio.run(_tick(db))
    assert 1 <= len(reads) < 3
    for pid in pids:
        assert _status(db, f"c-{pid}")[0] == ("failed" if pid in reads else "scheduled")


def test_a_pid_no_process_can_have_exists_and_is_never_failed() -> None:
    # os.kill raises OverflowError past the C pid range; Node's probe keeps such a pid too.
    assert scheduler_module._process_exists(2**63) is True


def test_no_owner_fact_or_a_malformed_one_keeps_the_row_and_reads_no_process(
    db: Path, probe_calls: dict[str, list[int]]
) -> None:
    _insert(db, "c-none", "scheduled", None)
    _insert(db, "c-bad", "scheduled", {"pid": -1, "started_at": "2026-12-23T10:00:00.000Z"})
    assert asyncio.run(_tick(db)).results == []
    assert _status(db, "c-none")[0] == "scheduled"
    assert _status(db, "c-bad")[0] == "scheduled"
    assert probe_calls == {"exists": [], "ps": []}


async def test_own_closure_stays_and_an_earlier_process_with_this_pid_is_gone(
    db: Path,
) -> None:
    own = scheduler_module._own_process()
    if own is None:
        pytest.skip("ps gives no start time on this host")
    _insert(db, "c-mine", "scheduled", own)
    _insert(db, "c-earlier", "scheduled", {**own, "started_at": _shift(own["started_at"], -3600)})
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        result = await s.tick({})
    assert _failed_ids(result) == ["c-earlier"]
    assert _status(db, "c-mine")[0] == "scheduled"


async def test_a_closure_this_process_holds_is_never_read(
    db: Path, probe_calls: dict[str, list[int]], monkeypatch: pytest.MonkeyPatch
) -> None:
    # Its owner fact names a gone pid; the closure is still in this scheduler.
    monkeypatch.setattr(
        scheduler_module, "_own_process",
        lambda: {"pid": _exited_pid(), "started_at": "2026-12-23T10:00:00.000Z"},
    )
    from tidegap import DeferOptions

    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        rec = s.enqueue(lambda: 1, DeferOptions(deadline=datetime.now(UTC) + timedelta(hours=6)))
        await asyncio.gather(*list(s._background))
        result = await s.tick({})
        assert _failed_ids(result) == []
        # The mock window may be now: the closure may run; it is never failed.
        assert _status(db, rec.task_id)[0] != "failed"
    assert probe_calls == {"exists": [], "ps": []}


def test_a_row_with_a_body_or_a_job_is_never_read_as_a_closure_row(
    db: Path, probe_calls: dict[str, list[int]]
) -> None:
    owner = {"pid": _exited_pid(), "started_at": "2026-12-23T10:00:00.000Z"}
    body = json.dumps({"provider": "anthropic", "model": "m", "prompt": "hi"})
    _insert(db, "c-body", "scheduled", owner, body=body)
    _insert(db, "c-body-running", "running", owner, body=body)
    _insert(db, "c-job", "scheduled", owner, job_id="j-1")
    _insert(db, "c-job-running", "running", owner, job_id="j-1")
    result = asyncio.run(_tick(db))
    assert _failed_ids(result) == []
    assert _status(db, "c-body")[0] == "scheduled"
    assert _status(db, "c-body-running")[0] == "running"
    assert _status(db, "c-job")[0] == "scheduled"
    assert _status(db, "c-job-running")[0] == "running"
    assert probe_calls == {"exists": [], "ps": []}


def test_another_writer_cancels_the_row_after_the_read_no_failure_no_notice(
    db: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _insert(db, "c", "scheduled", {"pid": _exited_pid(), "started_at": "2026-12-23T10:00:00.000Z"})

    def cancel_then_gone(_pid: int) -> bool:
        with contextlib.closing(sqlite3.connect(db)) as conn, conn:
            conn.execute("UPDATE tasks SET status = 'cancelled' WHERE task_id = 'c'")
        return False

    monkeypatch.setattr(scheduler_module, "_process_exists", cancel_then_gone)
    assert asyncio.run(_tick(db)).results == []
    assert _status(db, "c")[0] == "cancelled"
    assert [k for k, _ in _events(db, "c")] == ["created"]


def test_a_move_after_the_read_misses_the_timing_guard(
    db: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _insert(db, "c", "scheduled", {"pid": _exited_pid(), "started_at": "2026-12-23T10:00:00.000Z"})

    def move_then_gone(_pid: int) -> bool:
        with contextlib.closing(sqlite3.connect(db)) as conn, conn:
            conn.execute("UPDATE tasks SET scheduled_for = '2030-01-01T00:00:00.000Z' WHERE task_id = 'c'")
        return False

    monkeypatch.setattr(scheduler_module, "_process_exists", move_then_gone)
    assert asyncio.run(_tick(db)).results == []
    assert _status(db, "c")[0] == "scheduled"


async def test_two_ticks_on_one_row_at_once_fail_it_once(db: Path) -> None:
    _insert(db, "c", "scheduled", {"pid": _exited_pid(), "started_at": "2026-12-23T10:00:00.000Z"})
    async with (
        Scheduler(feed=mock_grid_feed(), db_path=str(db)) as a,
        Scheduler(feed=mock_grid_feed(), db_path=str(db)) as b,
    ):
        results = await asyncio.gather(a.tick({}), b.tick({}))
    assert sum(len(_failed_ids(r)) for r in results) == 1
    assert [k for k, _ in _events(db, "c")] == ["created", "failed"]


def test_an_idle_tick_reads_no_process(db: Path, probe_calls: dict[str, list[int]]) -> None:
    assert asyncio.run(_tick(db)).results == []
    assert probe_calls == {"exists": [], "ps": []}


def test_windows_signals_no_pid_and_keeps_the_row(
    db: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # os.kill(pid, 0) ends the process on Windows: the probe never calls it there.
    monkeypatch.setattr(scheduler_module, "_platform", lambda: "win32")
    _insert(db, "c", "scheduled", {"pid": _exited_pid(), "started_at": "2026-12-23T10:00:00.000Z"})

    def no_kill(*_a: Any) -> None:
        raise AssertionError("os.kill called on Windows")

    monkeypatch.setattr(scheduler_module.os, "kill", no_kill)
    assert asyncio.run(_tick(db)).results == []
    assert _status(db, "c")[0] == "scheduled"


def test_a_row_deleted_after_the_read_is_not_written_back(
    db: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _insert(db, "c", "scheduled", {"pid": _exited_pid(), "started_at": "2026-12-23T10:00:00.000Z"})

    def delete_then_gone(_pid: int) -> bool:
        with contextlib.closing(sqlite3.connect(db)) as conn, conn:
            conn.execute("DELETE FROM tasks WHERE task_id = 'c'")
        return False

    monkeypatch.setattr(scheduler_module, "_process_exists", delete_then_gone)
    assert asyncio.run(_tick(db)).results == []
    with contextlib.closing(sqlite3.connect(db)) as conn:
        assert conn.execute("SELECT COUNT(*) FROM tasks").fetchone() == (0,)
