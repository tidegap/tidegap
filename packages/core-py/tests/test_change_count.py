"""The ledger change counter, Python side: the same schema as the TS core.

The Python store creates the TS core's nine triggers and the
``(status, enqueued_at)`` index with the same names and text. A ledger
created by 0.29.1 or 0.30.0 (``scripts/perf/fixtures/``) migrates to exactly
the schema the TS core's ``storage-change-count.test.ts`` expects (the same
text is written out in both tests); a fresh Python ledger has it too, less
the TS-only ``channels`` and ``jobs`` tables and their objects. Python writes
move the counter, meta writes and reads do not. With a built TS core and a
Node that has ``node:sqlite``, a ledger migrated by one core opens, reads and
writes in the other.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

from tidegap.scheduler import _TaskStore
from tidegap.types import TaskRecord

# parents[3] == the repository root.
ROOT = Path(__file__).resolve().parents[3]
FIXTURES = ROOT / "scripts" / "perf" / "fixtures"
TS_DIST = ROOT / "packages" / "core-ts" / "dist" / "index.js"

KEY = "ledger_change_count"
TABLES = ("tasks", "task_events", "jobs")
OPS = ("INSERT", "UPDATE", "DELETE")
TS_ONLY = ("channels", "jobs")


def _normalize(sql: str) -> str:
    """Whitespace collapsed and dropped around punctuation (the TS test's rule)."""
    return re.sub(r"\s*([(),;])\s*", r"\1", re.sub(r"\s+", " ", sql)).strip()


def _fixture_statements(version: str, if_not_exists: bool = False) -> list[str]:
    """A fixture's statements in an order that applies: tables, indexes, triggers."""
    text = (FIXTURES / f"schema-{version}.sql").read_text(encoding="utf-8")
    kinds = ("TABLE", "INDEX", "TRIGGER")
    stmts = [re.sub(r"^(--[^\n]*\n)+", "", s).strip() for s in re.split(r";\n(?=CREATE |$)", text)]
    stmts = [s for s in stmts if s.startswith("CREATE ")]
    stmts.sort(key=lambda s: next(i for i, k in enumerate(kinds) if s.startswith(f"CREATE {k} ")))
    if if_not_exists:
        stmts = [
            re.sub(r"^CREATE (TABLE|INDEX|TRIGGER) ", r"CREATE \1 IF NOT EXISTS ", s) for s in stmts
        ]
    return stmts


def _expected_schema() -> list[str]:
    """A 0.30.0 ledger plus the ``title_source`` columns of ``tasks`` and ``jobs``, the two
    indexes and the nine triggers, as the TS test writes it."""
    bump = (
        f"UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = '{KEY}'; "
        f"INSERT INTO meta (key, value) SELECT '{KEY}', 1 "
        f"WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key = '{KEY}');"
    )
    lines = [
        "index tasks_status_enqueued_idx: "
        "CREATE INDEX tasks_status_enqueued_idx ON tasks(status, enqueued_at)",
        "index tasks_job_completed_idx: "
        "CREATE INDEX tasks_job_completed_idx ON tasks(job_id, completed_at, task_id)",
    ]
    for t in TABLES:
        for op in OPS:
            name = f"ledger_change_count_{t}_{op.lower()}"
            lines.append(
                f"trigger {name}: CREATE TRIGGER {name} AFTER {op} ON {t} BEGIN {bump} END"
            )
    for stmt in _fixture_statements("0.30.0"):
        kind, name = re.match(r"CREATE (TABLE|INDEX|TRIGGER) (\w+)", stmt).groups()  # type: ignore[union-attr]
        if name in ("tasks", "jobs"):
            # ``ALTER TABLE ... ADD COLUMN`` appends the column to the stored DDL.
            stmt = re.sub(r"\)\s*$", ", title_source TEXT)", stmt)
        lines.append(f"{kind.lower()} {name}: {stmt}")
    out = []
    for line in lines:
        head, sql = line.split(": ", 1)
        out.append(f"{head}: {_normalize(sql)}")
    return sorted(out)


def _without_ts_only(schema: list[str]) -> list[str]:
    """``schema`` less the TS-only tables and every object on them."""
    out = []
    for line in schema:
        on = re.search(r"\bON (\w+)\b", line.split(": ", 1)[1])
        name = line.split(": ", 1)[0].split(" ", 1)[1]
        if name in TS_ONLY or (on and on.group(1) in TS_ONLY):
            continue
        out.append(line)
    return out


def _schema_of(path: Path) -> list[str]:
    with contextlib.closing(sqlite3.connect(path)) as conn:
        rows = conn.execute(
            "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL"
        ).fetchall()
    return sorted(f"{t} {n}: {_normalize(s)}" for t, n, s in rows)


def _data_of(path: Path) -> dict[str, list[object]]:
    with contextlib.closing(sqlite3.connect(path)) as conn:
        conn.row_factory = sqlite3.Row

        def rows(sql: str) -> list[object]:
            # A NULL ``title_source`` (the column a migration adds) reads as a row without it.
            return [
                {k: v for k, v in dict(row).items() if k != "title_source" or v is not None}
                for row in conn.execute(sql)
            ]

        return {
            "tasks": rows("SELECT * FROM tasks ORDER BY task_id"),
            "events": [tuple(r) for r in conn.execute("SELECT * FROM task_events ORDER BY id")],
            "jobs": rows("SELECT * FROM jobs ORDER BY job_id"),
            "meta": [
                tuple(r) for r in conn.execute("SELECT * FROM meta WHERE key <> ? ORDER BY key", (KEY,))
            ],
        }


def _counter(path: Path) -> int | None:
    with contextlib.closing(sqlite3.connect(path)) as conn:
        row = conn.execute("SELECT value FROM meta WHERE key = ?", (KEY,)).fetchone()
    return None if row is None else int(row[0])


def _seed(path: Path, version: str) -> None:
    """A ``version`` ledger with 20 tasks, an event each, a job and a meta row."""
    with contextlib.closing(sqlite3.connect(path)) as conn, conn:
        conn.executescript(";\n".join(_fixture_statements(version)) + ";")
        for i in range(20):
            status = ("scheduled", "completed", "failed", "cancelled")[i % 4]
            at = f"2026-11-01T00:{i:02d}:00.000Z"
            conn.execute(
                "INSERT INTO tasks (task_id, status, enqueued_at, completed_at, region) "
                "VALUES (?, ?, ?, ?, 'FR')",
                (f"t{i:03d}", status, at, None if status == "scheduled" else at),
            )
            conn.execute(
                "INSERT INTO task_events (task_id, at, kind, actor, details) "
                "VALUES (?, ?, 'created', 'cli', '{}')",
                (f"t{i:03d}", at),
            )
        conn.execute(
            "INSERT INTO jobs (job_id, title, status, cadence, time_zone, runner, template_json, "
            "caps_json, created_at, updated_at) VALUES ('job-0000000a', 'Digest', 'active', "
            "'daily', 'UTC', 'prompt', '{}', '{}', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')"
        )
        conn.execute(
            "INSERT INTO meta (key, value) VALUES ('last_tick_at', '2026-11-01T01:00:00Z')"
        )


async def _open(path: Path) -> None:
    store = _TaskStore(str(path))
    await store.connect()
    await store.close()


def _record(task_id: str, status: str = "scheduled", **extra: object) -> TaskRecord:
    return TaskRecord(
        task_id=task_id,
        status=status,  # type: ignore[arg-type]
        enqueued_at="2026-11-02T00:00:00.000Z",
        region="FR",
        **extra,  # type: ignore[arg-type]
    )


async def test_a_fresh_python_ledger_has_the_shared_schema_less_the_ts_only_tables(
    tmp_path: Path,
) -> None:
    db = tmp_path / "queue.db"
    await _open(db)
    assert _schema_of(db) == _without_ts_only(_expected_schema())


@pytest.mark.parametrize("version", ["0.29.1", "0.30.0"])
async def test_an_older_ledger_migrates_to_the_ts_schema_keeps_rows_and_reopens_unchanged(
    tmp_path: Path, version: str
) -> None:
    db = tmp_path / "queue.db"
    _seed(db, version)
    before = _data_of(db)

    await _open(db)
    schema = _schema_of(db)
    assert schema == _expected_schema()
    assert _data_of(db) == before
    assert _counter(db) is None  # the migration writes no row

    await _open(db)
    assert _schema_of(db) == schema
    assert _data_of(db) == before
    assert _counter(db) is None

    # That version's own open (IF NOT EXISTS) still applies to the migrated file.
    with contextlib.closing(sqlite3.connect(db)) as conn, conn:
        for stmt in _fixture_statements(version, if_not_exists=True):
            conn.execute(stmt)
    assert _schema_of(db) == schema
    assert _data_of(db) == before


async def test_python_writes_move_the_counter_once_per_row_and_reads_do_not(
    tmp_path: Path,
) -> None:
    db = tmp_path / "queue.db"
    store = _TaskStore(str(db))
    await store.connect()
    try:
        await store.upsert(_record("a"))
        assert _counter(db) == 1
        assert await store.insert_if_absent(_record("b"))
        assert _counter(db) == 2
        assert not await store.insert_if_absent(_record("b"))
        assert _counter(db) == 2
        # An update of an existing row (ON CONFLICT DO UPDATE), then a move into a
        # terminal status: the row and its event.
        await store.upsert(_record("a", "queued"))
        assert _counter(db) == 3
        await store.upsert(_record("a", "completed", completed_at="2026-11-02T01:00:00.000Z"))
        assert _counter(db) == 5
        assert await store.mark_read("a")
        assert _counter(db) == 6
        assert not await store.mark_read("a")
        assert _counter(db) == 6
        await store.load("a")
        await store.list_all()
        await store.list_by_status("completed")
        await store.get_meta(KEY)
        await store.events_of("a")
        assert _counter(db) == 6
    finally:
        await store.close()


async def test_the_store_keeps_temp_files_in_memory(tmp_path: Path) -> None:
    # A triggered write's statement journal then never reaches disk (the TS store too).
    store = _TaskStore(str(tmp_path / "queue.db"))
    await store.connect()
    try:
        assert store._conn is not None
        async with store._conn.execute("PRAGMA temp_store") as cur:
            assert await cur.fetchone() == (2,)
    finally:
        await store.close()


async def test_meta_and_other_tables_do_not_move_it(tmp_path: Path) -> None:
    db = tmp_path / "queue.db"
    _seed(db, "0.30.0")
    await _open(db)
    with contextlib.closing(sqlite3.connect(db)) as conn, conn:
        conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_tick_at', 'x')")
        conn.execute("UPDATE meta SET value = 'y' WHERE key = 'last_tick_at'")
        conn.execute("DELETE FROM meta WHERE key = 'last_tick_at'")
        conn.execute(
            "INSERT INTO carbon_budget_alerts (window_kind, window_start, threshold_g, actual_g, "
            "alerted_at) VALUES ('daily', 'x', 1, 2, 'x')"
        )
        conn.execute("UPDATE tasks SET title = 'x' WHERE 0")
    assert _counter(db) is None


def _node() -> str | None:
    """``node`` when it can load the built TS core with a SQLite backend."""
    node = shutil.which("node")
    if node is None or not TS_DIST.exists():
        return None
    probe = subprocess.run(
        [node, "--input-type=module", "-e", f"await import({json.dumps(TS_DIST.as_uri())})"],
        capture_output=True,
        text=True,
        check=False,
    )
    return node if probe.returncode == 0 else None


def _ts(node: str, path: Path, script: str) -> str:
    """Run ``script`` with ``store`` open on ``path`` in the TS core; its stdout."""
    code = (
        f"const {{ TaskStore }} = await import({json.dumps(TS_DIST.as_uri())});\n"
        f"const store = new TaskStore({{ dbPath: {json.dumps(str(path))} }});\n"
        f"try {{ {script} }} finally {{ store.close(); }}\n"
    )
    run = subprocess.run(
        [node, "--input-type=module", "-e", code], capture_output=True, text=True, check=False
    )
    assert run.returncode == 0, run.stderr
    return run.stdout


# CI's Node leg sets TIDEGAP_REQUIRE_TS_CORE=1, so there a missing TS core fails instead of skipping.
needs_node = pytest.mark.skipif(
    _node() is None and os.environ.get("TIDEGAP_REQUIRE_TS_CORE") != "1",
    reason="no built TS core (packages/core-ts/dist) or no Node that loads it",
)


@needs_node
async def test_a_ledger_the_ts_core_created_opens_in_python_unchanged_and_both_write(
    tmp_path: Path,
) -> None:
    node = _node()
    assert node is not None
    db = tmp_path / "queue.db"
    _ts(node, db, "")
    ts_schema = _schema_of(db)
    assert ts_schema == _expected_schema()

    store = _TaskStore(str(db))
    await store.connect()
    try:
        assert _schema_of(db) == ts_schema
        await store.upsert(_record("py-1"))
    finally:
        await store.close()
    assert _counter(db) == 1
    out = _ts(
        node,
        db,
        'store.upsert({ taskId: "ts-1", status: "queued", enqueuedAt: "2026-11-03T00:00:00.000Z", '
        'region: "FR" }); console.log(JSON.stringify([store.list().map((r) => r.taskId), '
        "store.ledgerChangeCount()]));",
    )
    assert json.loads(out) == [["py-1", "ts-1"], 2]


@needs_node
@pytest.mark.parametrize("version", ["fresh", "0.29.1", "0.30.0"])
async def test_a_ledger_python_migrated_opens_in_the_ts_core_with_the_ts_schema(
    tmp_path: Path, version: str
) -> None:
    node = _node()
    assert node is not None
    db = tmp_path / "queue.db"
    if version != "fresh":
        _seed(db, version)
    await _open(db)
    py_schema = _schema_of(db)
    out = _ts(
        node,
        db,
        'store.upsert({ taskId: "ts-1", status: "queued", enqueuedAt: "2026-11-03T00:00:00.000Z", '
        'region: "FR" }); console.log(store.ledgerChangeCount());',
    )
    assert out.strip() == "1"
    schema = _schema_of(db)
    assert schema == _expected_schema()
    # The TS core adds nothing to a ledger that already has its tables, and to a
    # fresh Python ledger only those tables and their objects.
    assert (_without_ts_only(schema) if version == "fresh" else schema) == py_schema
    store = _TaskStore(str(db))
    await store.connect()
    try:
        assert any(r.task_id == "ts-1" for r in await store.list_all())
    finally:
        await store.close()


def _opener(core: str, node: str | None, db: Path, task_id: str) -> subprocess.Popen[str]:
    """A process that opens ``db`` in ``core`` and writes one task."""
    if core == "ts":
        assert node is not None
        code = (
            f"const {{ TaskStore }} = await import({json.dumps(TS_DIST.as_uri())});\n"
            f"const s = new TaskStore({{ dbPath: {json.dumps(str(db))} }});\n"
            f's.upsert({{ taskId: "{task_id}", status: "queued", '
            'enqueuedAt: "2026-11-03T00:00:00.000Z", region: "FR" }); s.close();\n'
        )
        argv = [node, "--input-type=module", "-e", code]
    else:
        code = (
            "import asyncio, sys\n"
            "from tidegap.scheduler import _TaskStore\n"
            "from tidegap.types import TaskRecord\n"
            "async def main():\n"
            "    s = _TaskStore(sys.argv[1])\n"
            "    await s.connect()\n"
            f"    await s.upsert(TaskRecord(task_id='{task_id}', status='queued', "
            "enqueued_at='2026-11-03T00:00:00.000Z', region='FR'))\n"
            "    await s.close()\n"
            "asyncio.run(main())\n"
        )
        argv = [sys.executable, "-c", code, str(db)]
    return subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)


@pytest.mark.parametrize(
    "cores",
    [
        ("py", "py"),
        pytest.param(("ts", "ts"), marks=needs_node),
        pytest.param(("ts", "py"), marks=needs_node),
    ],
)
@pytest.mark.parametrize("version", ["fresh", "0.30.0"])
def test_two_processes_opening_one_ledger_at_once_both_write(
    tmp_path: Path, cores: tuple[str, str], version: str
) -> None:
    # The tick and a hook open the ledger every 5 minutes: on a new file, or one
    # that still needs the triggers, neither may fail with "database is locked".
    node = _node() if "ts" in cores else None
    for rep in range(8):
        db = tmp_path / f"queue-{rep}.db"
        if version != "fresh":
            _seed(db, version)
        procs = [_opener(core, node, db, f"{core}-{i}") for i, core in enumerate(cores)]
        for p in procs:
            _, err = p.communicate(timeout=60)
            assert p.returncode == 0, err
        with contextlib.closing(sqlite3.connect(db)) as conn:
            assert (
                conn.execute("SELECT COUNT(*) FROM tasks WHERE task_id LIKE '%-_'").fetchone()[0]
                == 2
            )
        assert (_counter(db) or 0) >= 2
