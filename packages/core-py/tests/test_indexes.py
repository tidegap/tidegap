"""The batch 46 read indexes: same names and columns as the TS core.

A ledger created by 0.29.1 (``scripts/perf/fixtures/schema-0.29.1.sql``, the
file the TS migration test and the perf harness load) gets the five indexes
when the Python store opens it, keeps every row and event, and stays usable
by the other core: the TS core's index statements are read from its source,
so a rename on one side fails here.
"""

from __future__ import annotations

import contextlib
import re
import sqlite3
from pathlib import Path

from tidegap.scheduler import _TaskStore
from tidegap.types import TaskRecord

# parents[3] == the repository root.
ROOT = Path(__file__).resolve().parents[3]
SCHEMA_0_29_1 = (ROOT / "scripts" / "perf" / "fixtures" / "schema-0.29.1.sql").read_text(
    encoding="utf-8"
)
TS_STORE = (ROOT / "packages" / "core-ts" / "src" / "storage" / "sqlite.ts").read_text(
    encoding="utf-8"
)

NEW_INDEXES = {
    "tasks_status_enqueued_idx": ["status", "enqueued_at"],
    "tasks_status_read_idx": ["status", "read_at"],
    "tasks_status_completed_idx": ["status", "completed_at"],
    "tasks_job_status_idx": ["job_id", "status"],
    "tasks_job_completed_idx": ["job_id", "completed_at", "task_id"],
}
STATUSES = ("queued", "scheduled", "running", "submitted", "completed", "failed", "cancelled")


def _ddl_0291() -> str:
    """The fixture's statements in an order that applies: tables, indexes, trigger."""
    kinds = ("TABLE", "INDEX", "TRIGGER")
    stmts = [
        re.sub(r"^(--[^\n]*\n)+", "", s).strip()
        for s in re.split(r";\n(?=CREATE |$)", SCHEMA_0_29_1)
    ]
    stmts = [s for s in stmts if s.startswith("CREATE ")]
    stmts.sort(key=lambda s: next(i for i, k in enumerate(kinds) if s.startswith(f"CREATE {k} ")))
    return "\n".join(f"{s};" for s in stmts)


def _seed_0291(path: Path) -> None:
    with contextlib.closing(sqlite3.connect(path)) as conn, conn:
        conn.executescript(_ddl_0291())
        for i in range(50):
            status = STATUSES[i % len(STATUSES)]
            finished = status in ("completed", "failed", "cancelled")
            at = f"2026-11-01T00:{i:02d}:00.000Z"
            conn.execute(
                "INSERT INTO tasks (task_id, status, enqueued_at, completed_at, region, "
                "read_at, job_id) VALUES (?, ?, ?, ?, 'FR', ?, ?)",
                (
                    f"t{i:03d}",
                    status,
                    at,
                    at if finished else None,
                    at if finished and i % 3 == 0 else None,
                    "job-0000000a" if i % 5 == 0 else None,
                ),
            )
            conn.execute(
                "INSERT INTO task_events (task_id, at, kind, actor, details) "
                "VALUES (?, ?, 'queued', 'tick', '{}')",
                (f"t{i:03d}", at),
            )


def _snapshot(path: Path) -> tuple[list[dict[str, object]], list[tuple[object, ...]]]:
    with contextlib.closing(sqlite3.connect(path)) as conn:
        conn.row_factory = sqlite3.Row
        # A NULL ``title_source`` (the column a migration adds) reads as a row without it.
        tasks = [
            {k: v for k, v in dict(row).items() if k != "title_source" or v is not None}
            for row in conn.execute("SELECT * FROM tasks ORDER BY task_id")
        ]
        events = [tuple(row) for row in conn.execute("SELECT * FROM task_events ORDER BY id")]
    return tasks, events


def _index_columns(path: Path, name: str) -> list[str]:
    with contextlib.closing(sqlite3.connect(path)) as conn:
        rows = conn.execute(
            "SELECT name FROM pragma_index_info(?) ORDER BY seqno", (name,)
        ).fetchall()
    return [r[0] for r in rows]


def _ts_index_statements() -> list[str]:
    """The TS core's CREATE INDEX statements for the five read indexes."""
    found = re.findall(
        r"CREATE INDEX IF NOT EXISTS (tasks_\w+_idx) ON tasks\(([^)]*)\)", TS_STORE
    )
    return [
        f"CREATE INDEX IF NOT EXISTS {name} ON tasks({cols})"
        for name, cols in found
        if name in NEW_INDEXES
    ]


async def _open(path: Path) -> None:
    store = _TaskStore(str(path))
    await store.connect()
    await store.close()


async def test_python_open_adds_the_five_indexes_and_keeps_rows(tmp_path: Path) -> None:
    db = tmp_path / "queue.db"
    _seed_0291(db)
    before = _snapshot(db)
    for name in NEW_INDEXES:
        assert _index_columns(db, name) == []

    await _open(db)
    for name, cols in NEW_INDEXES.items():
        assert _index_columns(db, name) == cols
    assert _snapshot(db) == before

    await _open(db)  # a second open is a no-op
    assert _snapshot(db) == before


def test_the_ts_core_creates_the_same_names_and_columns() -> None:
    statements = _ts_index_statements()
    assert len(statements) == len(NEW_INDEXES)
    for stmt in statements:
        name, cols = re.findall(r"(tasks_\w+_idx) ON tasks\(([^)]*)\)", stmt)[0]
        assert [c.strip() for c in cols.split(",")] == NEW_INDEXES[name]


async def test_a_ledger_the_ts_core_migrated_opens_and_writes_in_python(tmp_path: Path) -> None:
    db = tmp_path / "queue.db"
    _seed_0291(db)
    with contextlib.closing(sqlite3.connect(db)) as conn, conn:
        for stmt in _ts_index_statements():
            conn.execute(stmt)
    store = _TaskStore(str(db))
    await store.connect()
    try:
        await store.upsert(
            TaskRecord(
                task_id="py-1",
                status="completed",
                enqueued_at="2026-11-02T00:00:00.000Z",
                completed_at="2026-11-02T00:01:00.000Z",
                region="FR",
            )
        )
        rows = await store.list_all()
    finally:
        await store.close()
    assert len(rows) == 51
    assert any(r.task_id == "py-1" and r.status == "completed" for r in rows)
    for name, cols in NEW_INDEXES.items():
        assert _index_columns(db, name) == cols


def _index_names(path: Path) -> set[str]:
    with contextlib.closing(sqlite3.connect(path)) as conn:
        return {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'index'")}


async def test_a_new_python_ledger_has_the_ts_names_of_the_status_and_enqueue_indexes(
    tmp_path: Path,
) -> None:
    db = tmp_path / "queue.db"
    await _open(db)
    names = _index_names(db)
    assert {"tasks_status_idx", "tasks_enqueued_idx", "tasks_status_enqueued_idx"} <= names
    assert not {"idx_tasks_status", "idx_tasks_enqueued_at"} & names
    assert _index_columns(db, "tasks_status_idx") == ["status"]
    assert _index_columns(db, "tasks_enqueued_idx") == ["enqueued_at"]


async def test_an_older_python_ledger_keeps_its_old_index_names_and_gains_the_ts_ones(
    tmp_path: Path,
) -> None:
    db = tmp_path / "queue.db"
    await _open(db)
    # A ledger an older Python core created: its own names for the status and
    # enqueue indexes. An older Python reader re-creates them, so they are
    # never dropped.
    with contextlib.closing(sqlite3.connect(db)) as conn, conn:
        conn.executescript(
            "DROP INDEX tasks_status_idx; DROP INDEX tasks_enqueued_idx; "
            "DROP INDEX tasks_status_enqueued_idx; "
            "CREATE INDEX idx_tasks_status ON tasks(status); "
            "CREATE INDEX idx_tasks_enqueued_at ON tasks(enqueued_at);"
        )
    await _open(db)
    names = _index_names(db)
    assert {"idx_tasks_status", "idx_tasks_enqueued_at"} <= names
    assert {"tasks_status_idx", "tasks_enqueued_idx", "tasks_status_enqueued_idx"} <= names
