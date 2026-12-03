"""A lost Batch poll fails for good (batch 44 U5, KTD2).

A Batch row whose poll still fails a day after its deadline cannot have a
live batch: it fails with the lost marker, and ``retry_task`` refuses it
(the batch may have been billed). The shared fixture
``packages/core-ts/test/fixtures/lost-batch-polls.json`` holds the window,
the clock, the marker and the rows; ``packages/core-ts/test/lost-batch-polls.test.ts``
runs the Node core on the same file. The clock is injected: no sleeps.
"""

from __future__ import annotations

import contextlib
import json
import sqlite3
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from tidegap import Scheduler, mock_grid_feed
from tidegap.providers.base import (
    BatchHandle,
    BatchRetrieveResult,
    DispatchOptions,
    DispatchResult,
    ProviderAdapter,
)
from tidegap.scheduler import _BATCH_LOST_AFTER
from tidegap.types import ProviderCallSpec

FIXTURE: dict[str, Any] = json.loads(
    (
        Path(__file__).resolve().parents[2]
        / "core-ts"
        / "test"
        / "fixtures"
        / "lost-batch-polls.json"
    ).read_text(encoding="utf-8")
)
NOW = datetime.fromisoformat(FIXTURE["now"].replace("Z", "+00:00"))
ROWS: list[dict[str, Any]] = FIXTURE["rows"]
LOST = next(row for row in ROWS if row["after"] == "failed")
BODY = json.dumps(ProviderCallSpec(provider="anthropic", model="m", prompt="hi").to_dict())


@pytest.fixture
def fixed_now(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("tidegap.scheduler._now_utc", lambda: NOW)


def _insert(db: Path, row: dict[str, Any]) -> None:
    """A ``submitted`` Batch row enqueued four days before ``NOW``."""
    enqueued = (NOW - timedelta(days=4)).isoformat()
    with contextlib.closing(sqlite3.connect(db)) as conn, conn:
        conn.execute(
            "INSERT INTO tasks (task_id, status, enqueued_at, scheduled_for, region, "
            "body_json, deadline, batch_id, deadline_kind) "
            "VALUES (?, 'submitted', ?, ?, 'DE', ?, ?, ?, 'absolute')",
            (row["task_id"], enqueued, enqueued, BODY, row["deadline"], row["batch_id"]),
        )


def _events(db: Path, task_id: str) -> list[tuple[str, dict[str, Any]]]:
    with contextlib.closing(sqlite3.connect(db)) as conn:
        rows = conn.execute(
            "SELECT kind, details FROM task_events WHERE task_id = ? ORDER BY id", (task_id,)
        ).fetchall()
    return [(kind, json.loads(details) if details else {}) for kind, details in rows]


class PollAdapter(ProviderAdapter):
    """A Batch adapter whose poll raises for an ``error`` batch and answers
    ``in_progress`` otherwise; it makes no sync call."""

    name = "anthropic"

    def __init__(self, polls: dict[str, str]) -> None:
        self.polled: list[str] = []
        self.dispatched = 0
        self._polls = polls

    async def dispatch(
        self, model: str, prompt: str, options: DispatchOptions | None = None
    ) -> DispatchResult:
        self.dispatched += 1
        raise AssertionError("a poll makes no sync call")

    async def dispatch_batch(
        self, model: str, prompts: list[str], options: DispatchOptions | None = None
    ) -> BatchHandle:
        raise AssertionError("a poll submits no batch")

    async def retrieve_batch(self, batch_id: str) -> BatchRetrieveResult:
        self.polled.append(batch_id)
        if self._polls[batch_id] == "error":
            raise RuntimeError("provider unreachable")
        return BatchRetrieveResult(status="in_progress")


def test_the_window_matches_the_shared_fixture() -> None:
    assert timedelta(milliseconds=FIXTURE["lost_after_ms"]) == _BATCH_LOST_AFTER


async def test_one_tick_fails_only_a_row_whose_poll_errors_a_day_past_its_deadline(
    tmp_path: Path, fixed_now: None
) -> None:
    db = tmp_path / "queue.db"
    adapter = PollAdapter({row["batch_id"]: row["poll"] for row in ROWS})
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        for row in ROWS:
            _insert(db, row)
        await s.tick({"anthropic": adapter})
        after = {row["task_id"]: await s.load_persisted_task(row["task_id"]) for row in ROWS}
    assert sorted(adapter.polled) == sorted(row["batch_id"] for row in ROWS)
    assert {k: r.status for k, r in after.items() if r is not None} == {
        row["task_id"]: row["after"] for row in ROWS
    }
    lost = after[LOST["task_id"]]
    assert lost is not None
    assert lost.error == FIXTURE["error"].replace("{batch_id}", LOST["batch_id"])
    events = _events(db, LOST["task_id"])
    assert [kind for kind, _ in events] == ["failed"]
    assert events[0][1]["failure_class"] == "permanent"


async def test_retry_task_refuses_the_lost_row_and_runs_nothing(
    tmp_path: Path, fixed_now: None
) -> None:
    db = tmp_path / "queue.db"
    adapter = PollAdapter({LOST["batch_id"]: "error"})
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        _insert(db, LOST)
        await s.tick({"anthropic": adapter})
        with pytest.raises(RuntimeError) as err:
            await s.retry_task(LOST["task_id"], {"anthropic": adapter})
        record = await s.load_persisted_task(LOST["task_id"])
    assert "check the provider's batch list" in str(err.value)
    assert adapter.dispatched == 0
    assert record is not None and record.status == "failed"
