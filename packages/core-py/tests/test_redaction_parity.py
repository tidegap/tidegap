"""Redaction gives the same output as the Node core.

The vectors are shared with the TS suite
(``packages/core-ts/test/fixtures/redaction-vectors.json``, read by
``packages/core-ts/test/redact.test.ts``). ``rows`` hold the default
patterns, ``custom`` the ``redact_in_receipt`` patterns: cases where a
Unicode ``re`` class and the ASCII JS class disagree, and the groups Node
rejects.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from tidegap.scheduler import _redact_prompt

VECTORS: dict[str, Any] = json.loads(
    (
        Path(__file__).resolve().parents[2]
        / "core-ts"
        / "test"
        / "fixtures"
        / "redaction-vectors.json"
    ).read_text(encoding="utf-8")
)
ROWS: list[dict[str, Any]] = VECTORS["rows"]
CUSTOM: list[dict[str, Any]] = VECTORS["custom"]


@pytest.mark.parametrize("row", ROWS, ids=[row["name"] for row in ROWS])
def test_default_patterns_match_the_node_core(row: dict[str, Any]) -> None:
    assert _redact_prompt(row["input"], None) == row["output"]


@pytest.mark.parametrize("row", CUSTOM, ids=[row["name"] for row in CUSTOM])
def test_custom_patterns_match_the_node_core(row: dict[str, Any]) -> None:
    assert _redact_prompt(row["input"], row["patterns"]) == row["output"]
