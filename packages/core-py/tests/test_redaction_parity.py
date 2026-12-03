"""The default redaction patterns give the same output as the Node core.

The vectors are shared with the TS suite
(``packages/core-ts/test/fixtures/redaction-vectors.json``, read by
``packages/core-ts/test/redact.test.ts``). Each row holds a case where a
Unicode ``re`` class and the ASCII JS class disagree: a key glued to a
non-ASCII letter, a Unicode space, a Kelvin sign in a Bearer token.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from tidegap.scheduler import _redact_prompt

ROWS: list[dict[str, Any]] = json.loads(
    (
        Path(__file__).resolve().parents[2]
        / "core-ts"
        / "test"
        / "fixtures"
        / "redaction-vectors.json"
    ).read_text(encoding="utf-8")
)["rows"]


@pytest.mark.parametrize("row", ROWS, ids=[row["name"] for row in ROWS])
def test_default_patterns_match_the_node_core(row: dict[str, Any]) -> None:
    assert _redact_prompt(row["input"], None) == row["output"]
