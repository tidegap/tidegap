"""Compare-and-set task writes in the Python core (batch 27 U6, U7).

Every Python write to an existing ledger row is compare-and-set on the
statuses its Node twin accepts. One shared fixture,
``packages/core-ts/test/fixtures/task-transition-guards.json``, lists them;
``packages/core-ts/test/task-transition-guards.test.ts`` drives the Node
twins with the same file.

A race test has two writers on one ledger: "another process" writes the row
between this scheduler's read and its write, through its own connection.
The stale write must miss, so the row keeps what the other process stored.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import sqlite3
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from tests.test_tick import _FutureTroughFeed
from tidegap import Scheduler, TaskCancelledError, mock_grid_feed
from tidegap.grid import GridFeed
from tidegap.providers.base import (
    BatchHandle,
    BatchResultItem,
    BatchRetrieveResult,
    DispatchOptions,
    DispatchResult,
    ProviderAdapter,
)
from tidegap.scheduler import _PENDING_STATUSES, _UNFINISHED_STATUSES, _is_ledger_busy, _TaskStore
from tidegap.types import (
    CarbonReceipt,
    DeferOptions,
    GridForecast,
    GridForecastEntry,
    GridSource,
    ProviderCallSpec,
    TaskRecord,
)

FIXTURE: dict[str, Any] = json.loads(
    (
        Path(__file__).resolve().parents[2]
        / "core-ts"
        / "test"
        / "fixtures"
        / "task-transition-guards.json"
    ).read_text()
)
STATUSES: list[str] = FIXTURE["statuses"]
# The actions the Python core has (``python: null`` marks a Node-only one).
ACTIONS: dict[str, dict[str, Any]] = {
    name: spec for name, spec in FIXTURE["actions"].items() if spec["python"] is not None
}
TASK = "tt:row"
BODY = json.dumps(ProviderCallSpec(provider="anthropic", model="m", prompt="hi").to_dict())


class RecordingAdapter(ProviderAdapter):
    """A sync adapter that records each call."""

    name = "anthropic"

    def __init__(self) -> None:
        self.calls: list[str] = []

    async def dispatch(
        self, model: str, prompt: str, options: DispatchOptions | None = None
    ) -> DispatchResult:
        self.calls.append(prompt)
        return DispatchResult(
            text="ours", model=model, provider=self.name, input_tokens=3, output_tokens=2
        )


def _iso(delta: timedelta = timedelta()) -> str:
    return (datetime.now(UTC) + delta).isoformat()


def _insert(
    db: Path,
    task_id: str,
    status: str,
    *,
    deadline_hours: float = 3,
    batch_id: str | None = None,
) -> None:
    """A provider-call row in ``status``, due now, with a deadline 3 h out
    (over 24 h makes it a Batch row)."""
    terminal = status in ("completed", "failed", "cancelled")
    with contextlib.closing(sqlite3.connect(db)) as conn, conn:
        conn.execute(
            "INSERT INTO tasks (task_id, status, enqueued_at, scheduled_for, completed_at, "
            "region, error, body_json, deadline, batch_id, deadline_kind) "
            "VALUES (?, ?, ?, ?, ?, 'DE', ?, ?, ?, ?, 'absolute')",
            (
                task_id,
                status,
                _iso(timedelta(minutes=-10)),
                _iso(timedelta(minutes=-1)),
                _iso(timedelta(minutes=-1)) if terminal else None,
                "boom" if status == "failed" else None,
                BODY,
                _iso(timedelta(hours=deadline_hours)),
                batch_id,
            ),
        )


def _events(db: Path, task_id: str) -> list[str]:
    with contextlib.closing(sqlite3.connect(db)) as conn:
        rows = conn.execute(
            "SELECT kind FROM task_events WHERE task_id = ? ORDER BY id", (task_id,)
        ).fetchall()
    return [row[0] for row in rows]


FIRST_RECEIPT = CarbonReceipt(
    task_id=TASK,
    ran_at="2026-11-02T10:00:00+00:00",
    region="DE",
    estimated_carbon_g_co2=1.5,
    actual_carbon_g_co2=1.25,
    delta_pct=-16.7,
)


async def _other_process_writes(db: Path, task_id: str, status: str) -> None:
    """Another process moves the row to ``status`` through its own connection,
    as the Node daemon would: a claim (``running``), a completion with its
    receipt (``completed``), or a retry (``scheduled``)."""
    async with _TaskStore(str(db)) as other:
        row = await other.load(task_id)
        assert row is not None
        row.status = status  # type: ignore[assignment]
        if status == "completed":
            row.completed_at = _iso()
            row.result = "theirs"
            row.receipt = FIRST_RECEIPT
        elif status == "cancelled":
            row.completed_at = _iso()
        elif status == "scheduled":
            row.error = None
            row.completed_at = None
            row.scheduled_for = _iso()
        await other.upsert(row)


async def _act(s: Scheduler, action: str, adapter: RecordingAdapter) -> TaskRecord:
    adapters: dict[str, ProviderAdapter | None] = {"anthropic": adapter}
    if action == "cancel":
        return await s.cancel_task(TASK)
    if action == "expedite":
        return await s.expedite_task(TASK, adapters)
    if action == "update_deadline":
        return await s.update_deadline(TASK, _iso(timedelta(hours=5)))
    if action == "retry":
        return await s.retry_task(TASK, adapters)
    raise AssertionError(action)


def test_the_status_sets_match_the_shared_fixture() -> None:
    assert list(_PENDING_STATUSES) == FIXTURE["pending"]
    assert list(_UNFINISHED_STATUSES) == FIXTURE["unfinished"]
    writes = {name: spec["accepts"] for name, spec in FIXTURE["writes"].items()}
    assert writes == {
        "schedule": FIXTURE["pending"],
        "closure_dispatch": FIXTURE["pending"],
        "pre_call": ["running", "scheduled"],
        "result": ["running"],
        "retry": ["running"],
        "fail_while_planning": FIXTURE["pending"],
        "fail_stranded": ["queued"],
        "fail": FIXTURE["unfinished"],
    }
    assert {spec["python"] for spec in ACTIONS.values()} == {
        "cancel_task",
        "expedite_task",
        "update_deadline",
        "retry_task",
    }


@pytest.mark.parametrize(
    ("action", "status"), [(a, s) for a in ACTIONS for s in STATUSES]
)
async def test_each_action_writes_exactly_the_statuses_the_fixture_lists(
    tmp_path: Path, action: str, status: str
) -> None:
    """A fresh process (nothing cached) acts on a ledger row in ``status``."""
    db = tmp_path / "queue.db"
    adapter = RecordingAdapter()
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        _insert(db, TASK, status)
        before = await s.load_persisted_task(TASK)
        try:
            await _act(s, action, adapter)
            raised = False
        except RuntimeError:
            raised = True
        row = await s.load_persisted_task(TASK)
    assert before is not None and row is not None
    accepted = status in ACTIONS[action]["accepts"]
    if action == "cancel":
        assert not raised
        assert row.status == ("cancelled" if accepted else status)
        return
    assert raised is not accepted
    if not accepted:
        assert row.status == status
        assert row.deadline == before.deadline
        assert adapter.calls == []
    elif action == "update_deadline":
        assert row.status == "scheduled"
        assert row.deadline != before.deadline
    else:
        assert adapter.calls == ["hi"]
        assert row.status == "completed"


@pytest.mark.parametrize(
    "race", FIXTURE["races"], ids=lambda r: f"{r['action']}-{r['read']}-to-{r['ledger']}"
)
async def test_an_action_on_a_stale_read_leaves_the_other_process_write(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, race: dict[str, str]
) -> None:
    """AE4, AE5: this scheduler reads the row as ``read``; another process
    then writes ``ledger``; this scheduler's write misses."""
    db = tmp_path / "queue.db"
    adapter = RecordingAdapter()
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        _insert(db, TASK, race["read"])
        read = s._lookup_record
        reads = 0

        async def read_then_other_process_writes(task_id: str) -> TaskRecord | None:
            nonlocal reads
            record = await read(task_id)
            reads += 1
            if reads == 1:
                await _other_process_writes(db, task_id, race["ledger"])
            return record

        monkeypatch.setattr(s, "_lookup_record", read_then_other_process_writes)
        events_before = _events(db, TASK)
        if race["outcome"] == "refused":
            refusal = {
                "expedite": "just claimed by another process",
                "retry": "just claimed by another process",
                "update_deadline": f"is {race['ledger']!r}",
            }[race["action"]]
            with pytest.raises(RuntimeError, match=refusal):
                await _act(s, race["action"], adapter)
        else:
            returned = await _act(s, race["action"], adapter)
            assert returned.status == race["ledger"]
            assert returned.receipt == FIRST_RECEIPT
            assert returned.result == "theirs"
        row = await s.load_persisted_task(TASK)
    assert adapter.calls == []
    assert row is not None
    assert row.status == race["ledger"]
    # The only new event is the other process's own write.
    new_events = _events(db, TASK)[len(events_before) :]
    assert new_events == (["completed"] if race["ledger"] == "completed" else [])


async def test_a_cancel_that_hits_writes_one_cancelled_event(tmp_path: Path) -> None:
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        _insert(db, TASK, "scheduled")
        first = await s.cancel_task(TASK)
        second = await s.cancel_task(TASK)
    assert first.status == second.status == "cancelled"
    assert _events(db, TASK) == ["cancelled"]


async def test_a_cancel_that_misses_twice_returns_the_row_the_ledger_holds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Each read is stale: another process moves the row between the read and
    the write, twice. The cancel then returns the row as the ledger holds it."""
    db = tmp_path / "queue.db"
    moves = iter(["queued", "scheduled"])
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        _insert(db, TASK, "scheduled")
        lookup = s._lookup_record

        async def read_then_other_process_writes(task_id: str) -> TaskRecord | None:
            record = await lookup(task_id)
            status = next(moves, None)
            if status is not None:
                await _other_process_writes(db, task_id, status)
            return record

        monkeypatch.setattr(s, "_lookup_record", read_then_other_process_writes)
        returned = await s.cancel_task(TASK)
        row = await s.load_persisted_task(TASK)
    assert returned.status == "scheduled"
    assert row is not None and row.status == "scheduled"
    assert _events(db, TASK) == []


async def test_a_cancel_whose_write_fails_leaves_the_cached_row_as_it_was(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        _insert(db, TASK, "scheduled")
        assert s._store is not None

        async def busy(*_args: Any, **_kwargs: Any) -> bool:
            raise sqlite3.OperationalError("database is locked")

        monkeypatch.setattr(s._store, "transition_if", busy)
        with pytest.raises(sqlite3.OperationalError):
            await s.cancel_task(TASK)
        cached = s.get_task(TASK)
    assert cached is not None and cached.status == "scheduled"
    assert cached.completed_at is None


async def test_a_scheduler_without_a_ledger_still_cancels_and_expedites() -> None:
    adapter = RecordingAdapter()
    async with Scheduler(feed=mock_grid_feed()) as s:
        spec = ProviderCallSpec(provider="anthropic", model="m", prompt="hi")
        one = await s.enqueue_provider_call(spec)
        two = await s.enqueue_provider_call(spec)
        assert (await s.cancel_task(one.task_id)).status == "cancelled"
        assert (await s.expedite_task(two.task_id, {"anthropic": adapter})).status == "completed"
    assert adapter.calls == ["hi"]


async def test_transition_if_guards_status_and_timing_and_inserts_only_when_asked(
    tmp_path: Path,
) -> None:
    db = tmp_path / "queue.db"
    async with _TaskStore(str(db)) as store:
        _insert(db, TASK, "scheduled")
        row = await store.load(TASK)
        assert row is not None
        timing = await store.timing_of(TASK)
        assert timing is not None and timing["not_before"] is None

        row.status = "running"
        assert not await store.transition_if(row, ("queued",))
        stale = {**timing, "scheduled_for": _iso(timedelta(hours=1))}
        assert not await store.transition_if(row, ("scheduled",), stale)
        loaded = await store.load(TASK)
        assert loaded is not None and loaded.status == "scheduled"
        # NULL matches NULL in the timing guard.
        assert await store.transition_if(row, ("scheduled",), timing)
        loaded = await store.load(TASK)
        assert loaded is not None and loaded.status == "running"

        # A moved occurrence of a quota_reset series keeps its label (the TS rule).
        with contextlib.closing(sqlite3.connect(db)) as conn, conn:
            conn.execute(
                "UPDATE tasks SET repeat = 'quota_reset', quota_provider = 'anthropic' "
                "WHERE task_id = ?",
                (TASK,),
            )
        series = await store.load(TASK)
        assert series is not None and series.deadline_kind == "absolute"
        series.status = "cancelled"
        assert await store.transition_if(series, ("running",))
        loaded = await store.load(TASK)
        assert loaded is not None and loaded.quota_provider == "anthropic"

        absent = TaskRecord(task_id="tt:absent", status="queued", enqueued_at=_iso(), region="DE")
        assert not await store.transition_if(absent, ("queued",))
        assert await store.load("tt:absent") is None
        assert await store.transition_if(absent, ("queued",), insert_if_absent=True)
        assert await store.load("tt:absent") is not None


# ---- U7: the dispatch writes ------------------------------------------- #


class RacingAdapter(ProviderAdapter):
    """A Batch-capable adapter: while the call named by ``race["call"]`` is in
    flight, another process writes ``race["other_writer"]`` on the row."""

    name = "anthropic"

    def __init__(self, db: Path, race: dict[str, str]) -> None:
        self._db = db
        self._race = race

    async def _other_process(self) -> None:
        await _other_process_writes(self._db, TASK, self._race["other_writer"])

    async def dispatch(
        self, model: str, prompt: str, options: DispatchOptions | None = None
    ) -> DispatchResult:
        await self._other_process()
        if self._race["call"] == "fails":
            raise ValueError("provider refused the call")
        return DispatchResult(
            text="ours", model=model, provider=self.name, input_tokens=3, output_tokens=2
        )

    async def dispatch_batch(
        self, model: str, prompts: list[str], options: DispatchOptions | None = None
    ) -> BatchHandle:
        await self._other_process()
        if self._race["call"] == "routed_fallback":
            raise ValueError("batch endpoint rejected the request")
        return BatchHandle(
            batch_id="batch-ours", provider=self.name, model=model, prompt_count=len(prompts)
        )

    async def retrieve_batch(self, batch_id: str) -> BatchRetrieveResult:
        await self._other_process()
        return BatchRetrieveResult(
            status="completed",
            results=[BatchResultItem(text="ours", model="m", input_tokens=3, output_tokens=2)],
        )


ROUTING: dict[str, Any] = {
    "considered": [{"provider": "anthropic", "model": "m", "score": 1.0}],
    "chosen": "anthropic:m",
}


@pytest.mark.parametrize(
    "race",
    FIXTURE["dispatch_races"],
    ids=lambda r: f"{r['call']}-while-{r['other_writer']}",
)
async def test_a_dispatch_result_never_overwrites_another_process_write(
    tmp_path: Path, race: dict[str, str]
) -> None:
    """The row keeps what the other process wrote during the call; the tick
    reports the result as dropped."""
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        if race["call"] == "poll":
            _insert(db, TASK, "submitted", deadline_hours=48, batch_id="batch-theirs")
        else:
            batch = race["call"] in ("submit", "routed_fallback")
            _insert(db, TASK, "scheduled", deadline_hours=48 if batch else 3)
        if race["call"] == "routed_fallback":
            with contextlib.closing(sqlite3.connect(db)) as conn, conn:
                conn.execute(
                    "UPDATE tasks SET routing_decision = ? WHERE task_id = ?",
                    (json.dumps(ROUTING), TASK),
                )
        result = await s.tick({"anthropic": RacingAdapter(db, race)})
        row = await s.load_persisted_task(TASK)
    assert row is not None
    assert row.status == race["after"]
    events = _events(db, TASK)
    assert "failed" not in events
    if race["after"] == "completed":
        assert row.result == "theirs"
        assert row.receipt == FIRST_RECEIPT
        assert events.count("completed") == 1
    if race["call"] == "submit":
        assert row.batch_id is None
    assert [e.status for e in result.results] == ["failed"]
    if race["call"] == "submit":
        assert "batch batch-ours is not stored" in (result.results[0].error or "")
    if race["call"] == "routed_fallback":
        # The sync call after the failed submit is never made.
        assert "before dispatch; not sent" in (result.results[0].error or "")


async def test_fail_on_a_row_another_process_completed_writes_nothing(tmp_path: Path) -> None:
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        spec = ProviderCallSpec(provider="anthropic", model="m", prompt="hi")
        await s.enqueue_provider_call(spec, DeferOptions(deadline=_iso(timedelta(hours=3)), task_id=TASK))
        cached = s.get_task(TASK)
        assert cached is not None and cached.status == "scheduled"
        await _other_process_writes(db, TASK, "completed")
        assert not await s._fail(TASK, RuntimeError("late failure"))
        row = await s.load_persisted_task(TASK)
    assert row is not None
    assert row.status == "completed"
    assert row.result == "theirs"
    assert _events(db, TASK) == ["completed"]


async def test_an_enqueue_whose_plan_throws_after_another_process_ran_the_row_keeps_that_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """fail_stranded: the enqueue's fail takes ``queued`` only."""
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:

        async def plan_then_throw(task_id: str, deadline: object) -> bool:
            await _other_process_writes(db, task_id, "running")
            raise RuntimeError("routing failed")

        monkeypatch.setattr(s, "_schedule_provider_call", plan_then_throw)
        spec = ProviderCallSpec(provider="anthropic", model="m", prompt="hi")
        with pytest.raises(RuntimeError, match="routing failed"):
            await s.enqueue_provider_call(spec, DeferOptions(deadline=_iso(timedelta(hours=3)), task_id=TASK))
        row = await s.load_persisted_task(TASK)
    assert row is not None
    assert row.status == "running"
    assert "failed" not in _events(db, TASK)


class HookedFeed(GridFeed):
    """The mock feed, with ``hook`` run once inside the first forecast fetch:
    another process writes while this scheduler awaits the forecast."""

    source: GridSource = "mock"

    def __init__(self, hook: Callable[[], Awaitable[None]]) -> None:
        self._inner = mock_grid_feed()
        self._hook: Callable[[], Awaitable[None]] | None = hook

    async def fetch_forecast(self, region: str, hours: int) -> GridForecast:
        hook, self._hook = self._hook, None
        if hook is not None:
            await hook()
        return await self._inner.fetch_forecast(region, hours)


async def test_a_closure_another_process_cancelled_before_its_window_never_runs(
    tmp_path: Path,
) -> None:
    db = tmp_path / "queue.db"
    ran: list[int] = []
    s: Scheduler

    async def cancel_from_another_process() -> None:
        # The enqueue's background insert lands first; then the cancel.
        await asyncio.gather(*s._background)
        await _other_process_writes(db, TASK, "cancelled")

    async with Scheduler(feed=HookedFeed(cancel_from_another_process), db_path=str(db)) as s:
        # A deadline inside the current hour: the window is now.
        awaiter = s.defer(
            lambda: ran.append(1),
            DeferOptions(deadline=_iso(timedelta(milliseconds=300)), task_id=TASK),
        )
        with pytest.raises(TaskCancelledError):
            await asyncio.wait_for(awaiter, timeout=5)
        row = await s.load_persisted_task(TASK)
    assert ran == []
    assert row is not None and row.status == "cancelled"
    assert _events(db, TASK) == ["created", "cancelled"]


async def test_a_budget_failure_after_the_forecast_leaves_a_row_another_process_claimed(
    tmp_path: Path,
) -> None:
    db = tmp_path / "queue.db"

    async def claim_from_another_process() -> None:
        await _other_process_writes(db, TASK, "running")

    async with Scheduler(feed=HookedFeed(claim_from_another_process), db_path=str(db)) as s:
        spec = ProviderCallSpec(provider="anthropic", model="m", prompt="hi")
        record = await s.enqueue_provider_call(
            spec,
            DeferOptions(
                deadline=_iso(timedelta(hours=3)), task_id=TASK, carbon_budget_g=0.000001
            ),
        )
        row = await s.load_persisted_task(TASK)
    assert record.status == "running"
    assert row is not None and row.status == "running" and row.error is None
    assert _events(db, TASK) == []


async def test_a_schedule_write_after_the_forecast_keeps_another_process_run_now(
    tmp_path: Path,
) -> None:
    db = tmp_path / "queue.db"
    run_now_at = _iso()

    async def run_now_from_another_process() -> None:
        # The Node runNow: scheduled for now, out of the window picker.
        with contextlib.closing(sqlite3.connect(db)) as conn, conn:
            conn.execute(
                "UPDATE tasks SET status = 'scheduled', scheduled_for = ?, "
                "intensity_source = 'expedited' WHERE task_id = ?",
                (run_now_at, TASK),
            )

    async with Scheduler(feed=HookedFeed(run_now_from_another_process), db_path=str(db)) as s:
        spec = ProviderCallSpec(provider="anthropic", model="m", prompt="hi")
        record = await s.enqueue_provider_call(
            spec, DeferOptions(deadline=_iso(timedelta(hours=3)), task_id=TASK)
        )
        row = await s.load_persisted_task(TASK)
    assert row is not None
    assert (row.status, row.scheduled_for, row.intensity_source) == (
        "scheduled",
        run_now_at,
        "expedited",
    )
    assert record.scheduled_for == run_now_at


class FixedFeed(GridFeed):
    """A forecast with the clean hour next (``NOW`` sits at 10:07:30Z), so a
    closure's window is ahead and its schedule loop writes ``scheduled``.
    ``hook`` runs once inside the first fetch."""

    source: GridSource = "mock"

    def __init__(self, hook: Callable[[], Awaitable[None]] | None = None) -> None:
        self.hook = hook

    async def fetch_forecast(self, region: str, hours: int) -> GridForecast:
        hook, self.hook = self.hook, None
        if hook is not None:
            await hook()
        entries = [
            GridForecastEntry(
                datetime=(NOW.replace(minute=0, second=0) + timedelta(hours=h)).isoformat(),
                carbon_intensity_g_co2_per_kwh=g,
                band="average",
            )
            for h, g in ((0, 900.0), (1, 50.0), (2, 900.0))
        ]
        return GridForecast(
            region=region, source="mock", generated_at=NOW.isoformat(), entries=entries
        )


NOW = datetime(2026, 11, 2, 10, 7, 30, tzinfo=UTC)


def _record_scheduled_writes(
    s: Scheduler, monkeypatch: pytest.MonkeyPatch
) -> tuple[list[bool], asyncio.Event]:
    """Each write of a ``scheduled`` closure row: whether it landed, and an
    event set when one is made (the loop then sleeps toward 11:00)."""
    wrote = asyncio.Event()
    hits: list[bool] = []
    write_if = s._write_if

    async def recording(record: TaskRecord, *args: Any, **kwargs: Any) -> bool:
        hit = await write_if(record, *args, **kwargs)
        if record.task_id == TASK and (record.status == "scheduled" or not hit):
            hits.append(hit)
            wrote.set()
        return hit

    monkeypatch.setattr(s, "_write_if", recording)
    return hits, wrote


def _defer_closure(s: Scheduler, ran: list[int]) -> asyncio.Future[Any]:
    deadline = (NOW + timedelta(hours=3)).isoformat()
    return asyncio.ensure_future(
        s.defer(lambda: ran.append(1), DeferOptions(deadline=deadline, task_id=TASK))
    )


async def test_a_closure_schedule_write_ignores_a_timing_change_by_another_process(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Status only, as the TS ``schedule``: a deadline another process wrote
    during the forecast fetch does not strand the closure or reject its
    awaiter. The re-plan after an ``update_deadline`` reads the stored
    timing before its fetch."""
    monkeypatch.setattr("tidegap.scheduler._now_utc", lambda: NOW)
    db = tmp_path / "queue.db"
    ran: list[int] = []

    async def move_deadline_from_another_process() -> None:
        with contextlib.closing(sqlite3.connect(db)) as conn, conn:
            conn.execute(
                "UPDATE tasks SET deadline = ? WHERE task_id = ?",
                ((NOW + timedelta(hours=5)).isoformat(), TASK),
            )

    feed = FixedFeed()
    async with Scheduler(feed=feed, db_path=str(db)) as s:
        hits, wrote = _record_scheduled_writes(s, monkeypatch)
        awaiter = _defer_closure(s, ran)
        await asyncio.wait_for(wrote.wait(), timeout=5)
        wrote.clear()
        feed.hook = move_deadline_from_another_process
        await s.update_deadline(TASK, (NOW + timedelta(hours=4)).isoformat())
        await asyncio.wait_for(wrote.wait(), timeout=5)
        row = await s.load_persisted_task(TASK)
        assert hits == [True, True]
        assert not awaiter.done()
        assert TASK in s._bodies
        await s.cancel_task(TASK)
        with pytest.raises(TaskCancelledError):
            await awaiter
    assert row is not None and row.status == "scheduled"
    assert ran == []


async def test_update_deadline_on_a_closure_another_process_cancelled_rejects_its_awaiter(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("tidegap.scheduler._now_utc", lambda: NOW)
    db = tmp_path / "queue.db"
    ran: list[int] = []
    async with Scheduler(feed=FixedFeed(), db_path=str(db)) as s:
        _hits, wrote = _record_scheduled_writes(s, monkeypatch)
        awaiter = _defer_closure(s, ran)
        await asyncio.wait_for(wrote.wait(), timeout=5)
        await _other_process_writes(db, TASK, "cancelled")
        with pytest.raises(RuntimeError, match="is 'cancelled'"):
            await s.update_deadline(TASK, (NOW + timedelta(hours=5)).isoformat())
        with pytest.raises(TaskCancelledError):
            await asyncio.wait_for(awaiter, timeout=5)
        assert TASK not in s._bodies
    assert ran == []
    assert _events(db, TASK) == ["created", "cancelled"]


async def test_update_deadline_refuses_when_another_process_runs_the_task_now_meanwhile(
    tmp_path: Path,
) -> None:
    """The first write lands; another process runs the task now during the
    forecast fetch, so the schedule write misses and the update is refused."""
    db = tmp_path / "queue.db"
    run_now_at = _iso()

    async def run_now_from_another_process() -> None:
        with contextlib.closing(sqlite3.connect(db)) as conn, conn:
            conn.execute(
                "UPDATE tasks SET status = 'scheduled', scheduled_for = ?, "
                "intensity_source = 'expedited' WHERE task_id = ?",
                (run_now_at, TASK),
            )

    feed = HookedFeed(run_now_from_another_process)
    feed._hook = None
    async with Scheduler(feed=feed, db_path=str(db)) as s:
        spec = ProviderCallSpec(provider="anthropic", model="m", prompt="hi")
        await s.enqueue_provider_call(spec, DeferOptions(deadline=_iso(timedelta(hours=3)), task_id=TASK))
        feed._hook = run_now_from_another_process
        with pytest.raises(RuntimeError, match="update_deadline"):
            await s.update_deadline(TASK, _iso(timedelta(hours=5)))
        row = await s.load_persisted_task(TASK)
    assert row is not None
    assert (row.status, row.scheduled_for, row.intensity_source) == (
        "scheduled",
        run_now_at,
        "expedited",
    )


async def test_enqueue_provider_call_never_overwrites_a_row_another_process_inserted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A row with the same id from another process stays, and this enqueue
    is refused by the insert-once, with no ledger read first."""
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        assert s._store is not None
        _insert(db, TASK, "running")

        async def no_read(task_id: str) -> TaskRecord | None:
            raise AssertionError("the duplicate check read the ledger")

        monkeypatch.setattr(s._store, "load", no_read)
        spec = ProviderCallSpec(provider="anthropic", model="m", prompt="hi")
        with pytest.raises(ValueError, match="already in the queue"):
            await s.enqueue_provider_call(spec, DeferOptions(deadline=_iso(timedelta(hours=3)), task_id=TASK))
        monkeypatch.undo()
        row = await s.load_persisted_task(TASK)
        assert s.get_task(TASK) is None
    assert row is not None and row.status == "running"


async def test_enqueue_provider_call_on_a_busy_ledger_leaves_nothing_in_memory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The insert fails (another process holds the write lock past the busy
    timeout): the error reaches the caller and no task stays in memory."""
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        assert s._store is not None

        async def busy(record: TaskRecord) -> bool:
            raise sqlite3.OperationalError("database is locked")

        monkeypatch.setattr(s._store, "insert_if_absent", busy)
        spec = ProviderCallSpec(provider="anthropic", model="m", prompt="hi")
        with pytest.raises(sqlite3.OperationalError, match="locked"):
            await s.enqueue_provider_call(spec, DeferOptions(deadline=_iso(timedelta(hours=3)), task_id=TASK))
        monkeypatch.undo()
        assert s.get_task(TASK) is None
        assert s.list_tasks() == []
        assert await s.load_persisted_task(TASK) is None


async def test_enqueue_provider_call_whose_window_and_fail_writes_are_refused_leaves_nothing_in_memory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The row is inserted, then the ledger stays busy: the window write and
    the fail both throw, and memory holds no window the ledger never got."""
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        assert s._store is not None

        async def busy(*args: Any, **kwargs: Any) -> bool:
            raise sqlite3.OperationalError("database is locked")

        monkeypatch.setattr(s._store, "transition_if", busy)
        spec = ProviderCallSpec(provider="anthropic", model="m", prompt="hi")
        with pytest.raises(sqlite3.OperationalError, match="locked"):
            await s.enqueue_provider_call(spec, DeferOptions(deadline=_iso(timedelta(hours=3)), task_id=TASK))
        monkeypatch.undo()
        assert s.list_tasks() == []
        row = await s.load_persisted_task(TASK)
    assert row is not None and (row.status, row.scheduled_for) == ("queued", None)


async def test_a_fail_the_ledger_refused_leaves_the_cached_task_as_the_ledger_holds_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        assert s._store is not None
        spec = ProviderCallSpec(provider="anthropic", model="m", prompt="hi")
        await s.enqueue_provider_call(spec, DeferOptions(deadline=_iso(timedelta(hours=3)), task_id=TASK))

        async def busy(*args: Any, **kwargs: Any) -> bool:
            raise sqlite3.OperationalError("database is locked")

        monkeypatch.setattr(s._store, "transition_if", busy)
        with pytest.raises(sqlite3.OperationalError, match="locked"):
            await s._fail(TASK, RuntimeError("boom"))
        monkeypatch.undo()
        cached = s.get_task(TASK)
        assert cached is not None and (cached.status, cached.error) == ("scheduled", None)


async def _stranded_row(s: Scheduler, monkeypatch: pytest.MonkeyPatch, deadline: timedelta) -> None:
    """A provider-call row the ledger holds ``queued`` with no time: its
    window write and its fail were refused by a busy ledger."""
    assert s._store is not None

    async def busy(*args: Any, **kwargs: Any) -> bool:
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(s._store, "transition_if", busy)
    spec = ProviderCallSpec(provider="anthropic", model="m", prompt="hi")
    with pytest.raises(sqlite3.OperationalError, match="locked"):
        await s.enqueue_provider_call(spec, DeferOptions(deadline=_iso(deadline), task_id=TASK))
    monkeypatch.undo()


def _after_grace(monkeypatch: pytest.MonkeyPatch) -> None:
    """The tick's clock once a stranded row is past the grace its own process may still need."""
    later = datetime.now(UTC) + timedelta(minutes=3)
    monkeypatch.setattr("tidegap.scheduler._now_utc", lambda: later)


async def test_the_tick_plans_a_queued_row_a_busy_ledger_left_with_no_time_and_runs_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The TS ``replanSweep`` rule: the tick plans the row as a fresh enqueue
    does, and a window in the current hour runs in the same tick."""
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        await _stranded_row(s, monkeypatch, timedelta(minutes=30))
        _after_grace(monkeypatch)
        adapter = RecordingAdapter()
        await s.tick({"anthropic": adapter})
        row = await s.load_persisted_task(TASK)
    assert adapter.calls == ["hi"]
    assert row is not None and row.status == "completed" and row.scheduled_for is not None


async def test_the_tick_leaves_a_queued_row_its_own_process_may_still_be_planning(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        await _stranded_row(s, monkeypatch, timedelta(minutes=30))
        adapter = RecordingAdapter()
        await s.tick({"anthropic": adapter})
        row = await s.load_persisted_task(TASK)
    assert adapter.calls == []
    assert row is not None and (row.status, row.scheduled_for) == ("queued", None)


async def test_the_tick_holds_a_stranded_row_it_planned_whose_not_before_is_ahead(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The holds are read after the plan: the row is ``scheduled`` by then."""
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        await _stranded_row(s, monkeypatch, timedelta(minutes=30))
        with contextlib.closing(sqlite3.connect(db)) as conn, conn:
            conn.execute(
                "UPDATE tasks SET not_before = ? WHERE task_id = ?",
                (_iso(timedelta(hours=1)), TASK),
            )
        _after_grace(monkeypatch)
        adapter = RecordingAdapter()
        await s.tick({"anthropic": adapter})
        row = await s.load_persisted_task(TASK)
    assert adapter.calls == []
    assert row is not None and row.status == "scheduled" and row.scheduled_for is not None


async def test_the_tick_fails_a_stranded_row_whose_plan_fails_for_a_reason_other_than_a_busy_ledger(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        await _stranded_row(s, monkeypatch, timedelta(hours=3))
        _after_grace(monkeypatch)

        async def broken(*args: Any, **kwargs: Any) -> bool:
            raise RuntimeError("no plan")

        monkeypatch.setattr(s, "_schedule_provider_call", broken)
        await s.tick({"anthropic": RecordingAdapter()})
        row = await s.load_persisted_task(TASK)
    assert row is not None and (row.status, row.error) == ("failed", "no plan")


async def test_the_tick_does_not_fail_a_stranded_row_another_process_planned_meanwhile(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        await _stranded_row(s, monkeypatch, timedelta(hours=3))
        _after_grace(monkeypatch)

        async def planned_elsewhere(*args: Any, **kwargs: Any) -> bool:
            # The enqueuing process writes its window; this plan then fails.
            with contextlib.closing(sqlite3.connect(db)) as conn, conn:
                conn.execute(
                    "UPDATE tasks SET status = 'scheduled', scheduled_for = ? WHERE task_id = ?",
                    (_iso(timedelta(hours=1)), TASK),
                )
            raise RuntimeError("no plan")

        monkeypatch.setattr(s, "_schedule_provider_call", planned_elsewhere)
        await s.tick({"anthropic": RecordingAdapter()})
        row = await s.load_persisted_task(TASK)
    assert row is not None and (row.status, row.error) == ("scheduled", None)


_BUDGET_ERROR = "No window inside the deadline keeps the task under"
# Where the other process moves each timing column the fixture names.
_MOVED = {
    "not_before": timedelta(hours=24),
    "scheduled_for": timedelta(hours=25),
    "deadline": timedelta(hours=30),
}


def _stranded_budget_row(db: Path, status: str) -> None:
    """A provider-call row in ``status`` with no time and a carbon budget no
    forecast hour meets, enqueued past the re-plan sweep's grace."""
    _insert(db, TASK, status)
    with contextlib.closing(sqlite3.connect(db)) as conn, conn:
        conn.execute(
            "UPDATE tasks SET scheduled_for = NULL, carbon_budget_g = 0.000001 WHERE task_id = ?",
            (TASK,),
        )


def _row_columns(db: Path) -> dict[str, Any]:
    with contextlib.closing(sqlite3.connect(db)) as conn:
        conn.row_factory = sqlite3.Row
        row = conn.execute("SELECT * FROM tasks WHERE task_id = ?", (TASK,)).fetchone()
    return dict(row)


@pytest.mark.parametrize(
    "race", FIXTURE["timing_races"], ids=lambda r: f"{r['write']}-{r['read']}-to-{r['other_writer']}"
)
async def test_a_budget_fail_on_a_row_another_process_moved_keeps_that_write(
    tmp_path: Path, race: dict[str, Any]
) -> None:
    """AE1: while the re-plan sweep loads the forecast, another process
    writes ``other_writer`` and moves the timing; the budget fail writes
    nothing and the row stays as that process left it."""
    assert race["outcome"] == "refused"
    db = tmp_path / "queue.db"
    theirs: dict[str, Any] = {}

    async def move_timing_from_another_process() -> None:
        sets = ", ".join(f"{col} = ?" for col in race["moves"])
        with contextlib.closing(sqlite3.connect(db)) as conn, conn:
            conn.execute(
                f"UPDATE tasks SET status = ?, {sets} WHERE task_id = ?",
                (race["other_writer"], *(_iso(_MOVED[c]) for c in race["moves"]), TASK),
            )
        theirs.update(_row_columns(db))

    async with Scheduler(
        feed=HookedFeed(move_timing_from_another_process), db_path=str(db)
    ) as s:
        _stranded_budget_row(db, race["read"])
        await s.tick({"anthropic": RecordingAdapter()})
        cached = s._tasks.get(TASK)
    assert theirs and _row_columns(db) == theirs
    assert theirs["status"] == race["other_writer"] and theirs["error"] is None
    assert "failed" not in _events(db, TASK)
    # Memory follows the ledger's answer.
    assert cached is not None and cached.status == race["other_writer"]


@pytest.mark.parametrize(
    "race", FIXTURE["timing_races"], ids=lambda r: f"{r['write']}-{r['read']}-unraced"
)
async def test_a_budget_fail_on_a_row_no_one_moved_lands_once(
    tmp_path: Path, race: dict[str, Any]
) -> None:
    """AE2: with no concurrent change the budget fail lands as before, once."""
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        _stranded_budget_row(db, race["read"])
        await s.tick({"anthropic": RecordingAdapter()})
    row = _row_columns(db)
    assert row["status"] == race["unraced"]
    assert row["error"].startswith(_BUDGET_ERROR)
    assert _events(db, TASK).count("failed") == 1


async def test_a_closure_whose_fail_a_busy_ledger_refused_fails_once_the_ledger_takes_the_write(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The TS ``failClosure`` rule: no sweep runs in a library process, so
    the scheduler tries the fail again; the awaiter gets the original error."""
    db = tmp_path / "queue.db"
    monkeypatch.setattr("tidegap.scheduler._REFUSED_FAIL_RETRY_S", 0.0)
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        assert s._store is not None

        async def broken(task_id: str, deadline: datetime) -> None:
            await asyncio.gather(*s._background)
            raise RuntimeError("no plan")

        monkeypatch.setattr(s, "_schedule", broken)
        write = s._store.transition_if
        refused: list[int] = []

        async def busy_twice(*args: Any, **kwargs: Any) -> bool:
            if len(refused) < 2:
                refused.append(1)
                raise sqlite3.OperationalError("database is locked")
            return await write(*args, **kwargs)

        monkeypatch.setattr(s._store, "transition_if", busy_twice)
        awaiter = s.defer(lambda: 1, DeferOptions(deadline=_iso(timedelta(hours=3)), task_id=TASK))
        with pytest.raises(RuntimeError, match="no plan"):
            await asyncio.wait_for(awaiter, timeout=5)
        row = await s.load_persisted_task(TASK)
    assert refused == [1, 1]
    assert row is not None and (row.status, row.error) == ("failed", "no plan")


def test_a_busy_ledger_is_told_by_its_extended_error_code() -> None:
    snapshot = sqlite3.OperationalError("snapshot conflict")
    snapshot.sqlite_errorcode = 517  # SQLITE_BUSY_SNAPSHOT
    locked = sqlite3.OperationalError("database table is locked")
    locked.sqlite_errorcode = sqlite3.SQLITE_LOCKED
    assert _is_ledger_busy(snapshot)
    assert not _is_ledger_busy(locked)
    assert not _is_ledger_busy(RuntimeError("database is locked"))


async def test_the_tick_does_not_plan_a_row_that_already_has_a_window_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A lone trough hours ahead: with ``mock_grid_feed()`` the random
    tie-break could pick the current hour, and the tick then ran the row."""
    db = tmp_path / "queue.db"
    async with Scheduler(feed=_FutureTroughFeed(), db_path=str(db)) as s:
        spec = ProviderCallSpec(provider="anthropic", model="m", prompt="hi")
        await s.enqueue_provider_call(spec, DeferOptions(deadline=_iso(timedelta(hours=40)), task_id=TASK))
        before = await s.load_persisted_task(TASK)
        planned: list[str] = []
        plan = s._schedule_provider_call

        async def counting(task_id: str, deadline: datetime) -> bool:
            planned.append(task_id)
            return await plan(task_id, deadline)

        monkeypatch.setattr(s, "_schedule_provider_call", counting)
        await s.tick({"anthropic": RecordingAdapter()})
        after = await s.load_persisted_task(TASK)
    assert planned == []
    assert after == before


@pytest.mark.parametrize(("place", "reads"), [("held", 0), ("plan", 3), ("claim", 1)])
async def test_the_tick_reads_a_row_once_more_only_to_plan_it(
    tmp_path: Path, place: str, reads: int
) -> None:
    """Up to the first commit (the plan's or the claim's write), the reload
    costs one read where the tick plans a row (load, timing, the write's
    status check) and none where it claims one (the claim's own read
    replaces the body read); a held row costs no read."""
    db = tmp_path / "queue.db"
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        assert s._store is not None and s._store._conn is not None
        _insert(db, TASK, "queued" if place == "plan" else "scheduled")
        with contextlib.closing(sqlite3.connect(db)) as conn, conn:
            scheduled_for = {"held": _iso(timedelta(hours=2)), "plan": None}.get(place, _iso(timedelta(minutes=-1)))
            conn.execute("UPDATE tasks SET scheduled_for = ? WHERE task_id = ?", (scheduled_for, TASK))
        statements: list[str] = []
        await s._store._conn.set_trace_callback(statements.append)
        await s.tick({"anthropic": RecordingAdapter()})
        await s._store._conn.set_trace_callback(None)
    first_write = next((i for i, q in enumerate(statements) if q == "COMMIT"), len(statements))
    row_reads = [
        q for q in statements[:first_write] if q.startswith("SELECT") and f"'{TASK}'" in q
    ]
    assert len(row_reads) == reads, row_reads


FIRST = "tt:first"


def _reload_race_rows(db: Path, race: dict[str, Any]) -> None:
    """The raced row and a row the tick takes before it, both ``read``. A
    ``plan`` row is stranded (no time, past the sweep's grace); a
    ``batch_claim`` row has a deadline over a day out."""
    hours = 48 if race["place"] == "batch_claim" else 3
    for task_id, minutes in ((FIRST, -20), (TASK, -10)):
        _insert(db, task_id, race["read"], deadline_hours=hours)
        with contextlib.closing(sqlite3.connect(db)) as conn, conn:
            conn.execute(
                "UPDATE tasks SET enqueued_at = ? WHERE task_id = ?",
                (_iso(timedelta(minutes=minutes)), task_id),
            )
            if race["place"] == "plan":
                conn.execute("UPDATE tasks SET scheduled_for = NULL WHERE task_id = ?", (task_id,))


def _move_raced_row(db: Path, race: dict[str, Any]) -> dict[str, Any]:
    """Another process writes ``other_writer`` on the raced row and moves the
    ``moves`` columns a day on (``to_hours``: that many hours from now),
    through its own connection."""
    sets = "".join(f", {col} = ?" for col in race["moves"])
    to_hours = race.get("to_hours", {})
    moved = [
        _iso(timedelta(hours=to_hours[c]) if c in to_hours else _MOVED[c]) for c in race["moves"]
    ]
    with contextlib.closing(sqlite3.connect(db)) as conn, conn:
        cur = conn.execute(
            f"UPDATE tasks SET status = ?{sets} WHERE task_id = ? AND status = ?",
            (race["other_writer"], *moved, TASK, race["read"]),
        )
        assert cur.rowcount == 1
    return _row_columns(db)


class MovingAdapter(ProviderAdapter):
    """A Batch-capable adapter whose first call (sync or submit) runs ``hook``:
    another process writes while this tick runs the row before the raced one."""

    name = "anthropic"

    def __init__(self, hook: Callable[[], None] | None = None) -> None:
        self._hook = hook
        self.calls = 0
        self.submits = 0

    def _first(self) -> None:
        hook, self._hook = self._hook, None
        if hook is not None:
            hook()

    async def dispatch(
        self, model: str, prompt: str, options: DispatchOptions | None = None
    ) -> DispatchResult:
        self.calls += 1
        self._first()
        return DispatchResult(
            text="ours", model=model, provider=self.name, input_tokens=3, output_tokens=2
        )

    async def dispatch_batch(
        self, model: str, prompts: list[str], options: DispatchOptions | None = None
    ) -> BatchHandle:
        self.submits += 1
        self._first()
        return BatchHandle(
            batch_id=f"batch-{self.submits}", provider=self.name, model=model, prompt_count=len(prompts)
        )

    async def retrieve_batch(self, batch_id: str) -> BatchRetrieveResult:
        return BatchRetrieveResult(status="in_progress", results=[])


@pytest.mark.parametrize(
    "race",
    FIXTURE["reload_races"],
    ids=lambda r: f"{r['place']}-{r['read']}-to-{r['other_writer']}-{'-'.join(r['moves']) or 'status'}",
)
async def test_the_tick_reloads_a_row_another_process_moved_before_it_plans_or_runs_it(
    tmp_path: Path, race: dict[str, Any]
) -> None:
    """The TS ``planStranded`` (``refreshTask``) and the tick's claim
    (``reloadClaimed``, ``isDue``, ``releaseClaim``): a row another process
    moved after the tick read it keeps that write, and is not run early."""
    db = tmp_path / "queue.db"
    theirs: dict[str, Any] = {}

    def move() -> None:
        theirs.update(_move_raced_row(db, race))

    async def move_async() -> None:
        move()

    plan = race["place"] == "plan"
    adapter = MovingAdapter(None if plan else move)
    feed: GridFeed = HookedFeed(move_async) if plan else mock_grid_feed()
    async with Scheduler(feed=feed, db_path=str(db)) as s:
        _reload_race_rows(db, race)
        await s.tick({"anthropic": adapter})
        cached = s._tasks.get(TASK)
    assert theirs, "the other process never wrote"
    after = _row_columns(db)
    events = _events(db, TASK)
    if race["after"] == "theirs":
        assert after == theirs
        assert events == [], events
        # Memory follows the ledger's answer: the status and the timing.
        assert cached is None or (cached.status, cached.scheduled_for, cached.deadline) == (
            theirs["status"],
            theirs["scheduled_for"],
            theirs["deadline"],
        )
        if not plan:
            # Only the first row ran or went to the Batch API.
            assert (adapter.calls, adapter.submits) == ((0, 1) if race["place"] == "batch_claim" else (1, 0))
    else:
        assert after["status"] == race["after"]
        assert {c: after[c] for c in race["moves"]} == {c: theirs[c] for c in race["moves"]}
        # The raced row runs through the sync call; a Batch first row was submitted.
        batch = race["place"] == "batch_claim"
        assert (adapter.calls, adapter.submits) == ((1, 1) if batch else (2, 0))


async def test_run_now_marks_the_row_before_it_claims_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A tick in another process that takes the row between the run-now
    write and the claim sees the run-now marker, so it never sends the row
    to the Batch API."""
    db = tmp_path / "queue.db"
    seen: list[str | None] = []
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        _insert(db, TASK, "scheduled", deadline_hours=48)
        claim = s._claim_for_dispatch

        async def look_then_claim(record: Any, **kwargs: Any) -> bool:
            seen.append(_row_columns(db)["intensity_source"])
            return await claim(record, **kwargs)

        monkeypatch.setattr(s, "_claim_for_dispatch", look_then_claim)
        done = await s.expedite_task(TASK, {"anthropic": RecordingAdapter()})
    assert seen == ["expedited"]
    assert done.intensity_source == "expedited"


def _batch_candidate_row(db: Path, case: dict[str, Any]) -> None:
    """One ``scheduled`` provider-call row, due a minute ago, shaped by a
    ``batch_candidates`` case."""
    _insert(db, TASK, "scheduled")
    hours = case.get("deadline_hours", 48)
    offset = case.get("not_before_minutes")
    body = json.loads(BODY)
    if "prefer_batch" in case:
        # The camelCase key both cores read.
        del body["prefer_batch"]
        body["preferBatch"] = case["prefer_batch"]
    body = case.get("body", body)
    deadline = case.get("deadline") or (None if hours is None else _iso(timedelta(hours=hours)))
    with contextlib.closing(sqlite3.connect(db)) as conn, conn:
        conn.execute(
            "UPDATE tasks SET deadline = ?, intensity_source = ?, body_json = ?, "
            "not_before = CASE WHEN ? THEN scheduled_for ELSE ? END WHERE task_id = ?",
            (
                deadline,
                case.get("intensity_source"),
                json.dumps(body),
                offset == "scheduled_for",
                None if offset in (None, "scheduled_for") else _iso(timedelta(minutes=offset)),
                TASK,
            ),
        )


@pytest.mark.parametrize("case", FIXTURE["batch_candidates"], ids=lambda c: c["name"])
async def test_the_tick_sends_to_the_batch_api_only_the_rows_the_node_tick_sends(
    tmp_path: Path, case: dict[str, Any]
) -> None:
    """The TS ``isBatchCandidate``: a run-now row, a pinned row, a row held
    by ``not_before``, a short or missing deadline and an opt-out never go
    to the Batch API."""
    db = tmp_path / "queue.db"
    adapter = SubmitOnlyAdapter() if case.get("adapter") == "submit_only" else MovingAdapter()
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        _batch_candidate_row(db, case)
        if case.get("good_row"):
            # A Batch candidate read after the case's row.
            _insert(db, "tt:good", "scheduled", deadline_hours=48)
            with contextlib.closing(sqlite3.connect(db)) as conn, conn:
                conn.execute(
                    "UPDATE tasks SET scheduled_for = ? WHERE task_id = 'tt:good'",
                    (_iso(timedelta(seconds=-30)),),
                )
        await s.tick({"anthropic": adapter})
    assert adapter.submits == (1 if case["batch"] else 0) + (1 if case.get("good_row") else 0)
    if "source_after" in case:
        assert _row_columns(db)["intensity_source"] == case["source_after"]
    if "status_after" in case:
        assert _row_columns(db)["status"] == case["status_after"]


class SubmitOnlyAdapter(ProviderAdapter):
    """A sync adapter that can submit a Batch job but has no poll method."""

    name = "anthropic"

    def __init__(self) -> None:
        self.calls = 0
        self.submits = 0

    async def dispatch(
        self, model: str, prompt: str, options: DispatchOptions | None = None
    ) -> DispatchResult:
        self.calls += 1
        return DispatchResult(
            text="ours", model=model, provider=self.name, input_tokens=3, output_tokens=2
        )

    async def dispatch_batch(
        self, model: str, prompts: list[str], options: DispatchOptions | None = None
    ) -> BatchHandle:
        self.submits += 1
        return BatchHandle(batch_id="batch-1", provider=self.name, model=model, prompt_count=1)


class SendingAdapter(MovingAdapter):
    """A Batch-capable adapter that records the options of each call."""

    def __init__(self) -> None:
        super().__init__()
        self.sent: list[DispatchOptions] = []

    async def dispatch(
        self, model: str, prompt: str, options: DispatchOptions | None = None
    ) -> DispatchResult:
        self.sent.append(options or DispatchOptions())
        return await super().dispatch(model, prompt, options)

    async def dispatch_batch(
        self, model: str, prompts: list[str], options: DispatchOptions | None = None
    ) -> BatchHandle:
        self.sent.append(options or DispatchOptions())
        return await super().dispatch_batch(model, prompts, options)


@pytest.mark.parametrize("case", FIXTURE["body_keys"], ids=lambda c: c["name"])
async def test_the_tick_sends_what_the_body_writer_asked_whichever_core_wrote_it(
    tmp_path: Path, case: dict[str, Any]
) -> None:
    """A body the Node core wrote (camelCase keys) and one this package
    wrote (snake_case keys, ``None`` for a key it was not given) reach the
    adapter, the receipt and the result file the same way."""
    db = tmp_path / "queue.db"
    out = tmp_path / "result.json"
    body = {k: str(out) if v == "$OUT" else v for k, v in case["body"].items()}
    adapter = SendingAdapter()
    async with Scheduler(feed=mock_grid_feed(), db_path=str(db)) as s:
        _insert(db, TASK, "scheduled", deadline_hours=case["deadline_hours"])
        with contextlib.closing(sqlite3.connect(db)) as conn, conn:
            conn.execute("UPDATE tasks SET body_json = ? WHERE task_id = ?", (json.dumps(body), TASK))
        await s.tick({"anthropic": adapter})
    assert len(adapter.sent) == 1
    if "sent" in case:
        opts = adapter.sent[0]
        assert {
            "max_tokens": opts.max_tokens,
            "system": opts.system,
            "temperature": opts.extra.get("temperature"),
        } == case["sent"]
    if "receipt_prompt" in case:
        row = _row_columns(db)
        assert json.loads(row["receipt_json"])["prompt"] == case["receipt_prompt"]
        assert json.loads(row["body_json"])["prompt"] == case["receipt_prompt"]
    if case.get("output_file"):
        assert json.loads(out.read_text())["taskId"] == TASK
