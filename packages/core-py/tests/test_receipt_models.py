"""The signed ``models`` list of a multi-model receipt (KTD5, KTD6, KTD10),
and the signed ``token_counts`` marker (batch 27, KTD1-KTD3).

The signed vector lives in the shared fixture
``packages/core-ts/test/fixtures/cross-lang-receipt-vectors.json``, which
``test_sign_vectors.py`` and the TS suites also read.
"""

from __future__ import annotations

import base64
import contextlib
import copy
import json
import sqlite3
from dataclasses import fields
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from tidegap import CarbonBudgetConfig, DeferOptions, ProviderCallSpec, Scheduler
from tidegap.energy import bill_model_usage
from tidegap.grid import GridFeed
from tidegap.providers.base import (
    BatchHandle,
    BatchResultItem,
    BatchRetrieveResult,
    DispatchOptions,
    DispatchResult,
    ModelUsage,
    ProviderAdapter,
)
from tidegap.scheduler import _TaskStore
from tidegap.sign import (
    canonical_receipt_payload,
    is_signing_available,
    load_or_create_signing_key,
    sign_receipt,
    verify_receipt,
)
from tidegap.types import CarbonReceipt, GridForecast, GridForecastEntry

pytestmark = pytest.mark.skipif(
    not is_signing_available(),
    reason="tidegap[signing] extras not installed",
)

FIXTURE_PATH = (
    Path(__file__).resolve().parents[2]
    / "core-ts"
    / "test"
    / "fixtures"
    / "cross-lang-receipt-vectors.json"
)
FIXTURE = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
MODELS_VECTOR: dict[str, Any] = next(
    v for v in FIXTURE["vectors"] if isinstance(v["signedReceipt"].get("models"), list)
)


def _signed() -> dict[str, Any]:
    return copy.deepcopy(MODELS_VECTOR["signedReceipt"])


def _sign_with_fixture_key(canonical: str) -> str:
    from cryptography.hazmat.primitives import serialization

    key = serialization.load_pem_private_key(
        MODELS_VECTOR["privateKeyPem"].encode("ascii"), password=None
    )
    return base64.b64encode(key.sign(canonical.encode("utf-8"))).decode("ascii")


def _python_receipt() -> CarbonReceipt:
    """The shared vector's claims as a Python receipt: ``tools`` and
    ``session`` are keys the Python core does not model."""
    r = MODELS_VECTOR["receipt"]
    return CarbonReceipt(
        task_id=r["taskId"],
        ran_at=r["ranAt"],
        region=r["region"],
        estimated_carbon_g_co2=r["estimatedCarbonGCo2"],
        actual_carbon_g_co2=r["actualCarbonGCo2"],
        delta_pct=r["deltaPct"],
        provider=r["provider"],
        model=r["model"],
        duration_ms=r["durationMs"],
        total_tokens=r["totalTokens"],
        intensity_g_co2_per_kwh=r["intensityGCo2PerKwh"],
        energy_source=r["energySource"],
        energy_resolution=r["energyResolution"],
        models=copy.deepcopy(r["models"]),
        extra_fields={"tools": list(r["tools"]), "session": dict(r["session"])},
    )


# --------------------------------------------------------------------- #
# The shared vector (U6)


def test_the_shared_multi_model_vector_verifies() -> None:
    assert verify_receipt(MODELS_VECTOR["signedReceipt"]).outcome == "valid"


def test_changing_one_entrys_grams_is_tampering() -> None:
    signed = _signed()
    signed["models"][1]["carbonGCo2"] = 0.08
    assert verify_receipt(signed).outcome == "tampered"


def test_changing_one_entrys_tokens_is_tampering() -> None:
    signed = _signed()
    signed["models"][1]["inputTokens"] += 1
    assert verify_receipt(signed).outcome == "tampered"


def test_a_second_rendering_of_a_field_is_tampering() -> None:
    # Normalization keeps the last of two renderings, so without the check
    # the receipt shows the edited value and verifies against the other.
    top = _signed()
    top["actual_carbon_gCo2"] = top["actualCarbonGCo2"]
    top["actualCarbonGCo2"] = 0.5
    entry = _signed()
    entry["models"][0]["carbon_gCo2"] = entry["models"][0]["carbonGCo2"]
    entry["models"][0]["carbonGCo2"] = 0.01
    for receipt in (top, entry):
        result = verify_receipt(receipt)
        assert result.outcome == "tampered"
        assert "two renderings" in result.reason


def test_swapping_two_entries_is_tampering() -> None:
    signed = _signed()
    signed["models"] = [signed["models"][1], signed["models"][0]]
    assert verify_receipt(signed).outcome == "tampered"


def test_deleting_the_list_is_tampering() -> None:
    signed = _signed()
    del signed["models"]
    assert verify_receipt(signed).outcome == "tampered"


def test_a_python_receipt_with_models_and_unmapped_keys_signs_like_the_shared_vector() -> None:
    """Python's snake rendering, with ``models`` and the keys it does not
    model, has the shared vector's canonical bytes, so the fixture key
    signs it to the vector's signature, which the TS suite verifies."""
    receipt = _python_receipt()
    snake = receipt.to_dict()
    assert snake["tools"] == ["WebSearch", "WebFetch"]
    assert "extra_fields" not in snake
    canonical = canonical_receipt_payload({**snake, "signedAt": MODELS_VECTOR["signedAt"]})
    assert canonical == MODELS_VECTOR["expectedCanonical"]
    signature = _sign_with_fixture_key(canonical)
    assert signature == MODELS_VECTOR["signedReceipt"]["signature"]
    signed_snake = {
        **snake,
        "signature": signature,
        "signer_public_key": FIXTURE["signerPublicKeyBase64"],
        "signed_at": MODELS_VECTOR["signedAt"],
    }
    assert verify_receipt(signed_snake).outcome == "valid"
    signed_camel = {
        **receipt.to_camel_dict(),
        "signature": signature,
        "signerPublicKey": FIXTURE["signerPublicKeyBase64"],
        "signedAt": MODELS_VECTOR["signedAt"],
    }
    assert verify_receipt(signed_camel).outcome == "valid"


def test_a_tie_outside_the_bmp_orders_and_signs_like_the_node_vector() -> None:
    """Equal output tokens: the tie compares UTF-16 code units, as Node does,
    so U+1F600 (high surrogate U+D83D) sorts before U+FF5E, and the receipt
    built from the bill has the shared vector's bytes and signature."""
    vector = next(v for v in FIXTURE["vectors"] if v["receipt"].get("taskId") == "vec-models-non-bmp")
    bill = bill_model_usage(
        None,
        [
            ModelUsage(model="\uff5e-b", input_tokens=100, output_tokens=50),
            ModelUsage(model="\U0001f600-a", input_tokens=100, output_tokens=50),
        ],
    )
    assert bill is not None
    assert [m["model"] for m in bill.models] == ["\U0001f600-a", "\uff5e-b"]
    r = vector["receipt"]
    assert bill.models == r["models"]
    receipt = CarbonReceipt(
        task_id=r["taskId"],
        ran_at=r["ranAt"],
        region=r["region"],
        estimated_carbon_g_co2=r["estimatedCarbonGCo2"],
        actual_carbon_g_co2=r["actualCarbonGCo2"],
        delta_pct=r["deltaPct"],
        provider=r["provider"],
        model=bill.model,
        duration_ms=r["durationMs"],
        total_tokens=bill.total_tokens,
        energy_source=bill.energy_source,
        energy_resolution=bill.energy_resolution,
        models=bill.models,
    )
    canonical = canonical_receipt_payload({**receipt.to_dict(), "signedAt": vector["signedAt"]})
    assert canonical == vector["expectedCanonical"]
    assert _sign_with_fixture_key(canonical) == vector["signedReceipt"]["signature"]


def test_a_model_id_with_a_lone_surrogate_signs_like_the_node_vector() -> None:
    """A lone surrogate (from a JSON ``\\ud800`` escape) is escaped as
    ``JSON.stringify`` escapes it, so Python signs the bytes Node signs and
    verifies the Node receipt (P26). A surrogate pair held as two code points
    signs as its one character."""
    vector = next(
        v for v in FIXTURE["vectors"] if v["receipt"].get("taskId") == "vec-model-lone-surrogate"
    )
    r = vector["receipt"]
    assert r["model"] == "claude-\ud800-\udfff-\U0001f600"
    receipt = CarbonReceipt(
        task_id=r["taskId"],
        ran_at=r["ranAt"],
        region=r["region"],
        estimated_carbon_g_co2=r["estimatedCarbonGCo2"],
        actual_carbon_g_co2=r["actualCarbonGCo2"],
        delta_pct=r["deltaPct"],
        provider=r["provider"],
        model=r["model"],
        duration_ms=r["durationMs"],
        total_tokens=r["totalTokens"],
    )
    canonical = canonical_receipt_payload({**receipt.to_dict(), "signedAt": vector["signedAt"]})
    assert canonical == vector["expectedCanonical"]
    assert _sign_with_fixture_key(canonical) == vector["signedReceipt"]["signature"]
    assert verify_receipt(vector["signedReceipt"]).outcome == "valid"
    split = {**r, "model": "claude-\ud800-\udfff-\ud83d\ude00", "signedAt": vector["signedAt"]}
    assert canonical_receipt_payload(split) == vector["expectedCanonical"]


def test_a_receipt_without_models_keeps_its_dict_shape() -> None:
    """No ``models``, no ``token_counts`` and an empty map: ``to_dict``
    writes exactly the keys it wrote before those fields existed, so
    canonical bytes do not move."""
    receipt = CarbonReceipt(
        task_id="t",
        ran_at="2026-10-28T00:00:00+00:00",
        region="FR",
        estimated_carbon_g_co2=0.5,
    )
    modeled = {f.name for f in fields(CarbonReceipt)} - {"models", "token_counts", "extra_fields"}
    assert set(receipt.to_dict()) == modeled
    assert "models" not in receipt.to_camel_dict()
    assert "tokenCounts" not in receipt.to_camel_dict()


# --------------------------------------------------------------------- #
# A multi-model dispatch (U7)


class _FlatFeed(GridFeed):
    """One intensity every hour; calls after ``fail_after_calls`` raise."""

    source: str = "mock"  # type: ignore[assignment]

    def __init__(self, intensity: float, fail_after_calls: int | None = None) -> None:
        self._intensity = intensity
        self._fail_after = fail_after_calls
        self._calls = 0

    async def fetch_forecast(self, region: str, hours: int) -> GridForecast:
        self._calls += 1
        if self._fail_after is not None and self._calls > self._fail_after:
            raise RuntimeError("feed down")
        now = datetime.now(UTC)
        return GridForecast(
            region=region,
            source="mock",
            generated_at=now.isoformat(),
            entries=[
                GridForecastEntry(
                    datetime=(now + timedelta(hours=h)).isoformat(),
                    carbon_intensity_g_co2_per_kwh=self._intensity,
                    band="clean",
                )
                for h in range(6)
            ],
        )


class _Reporting(ProviderAdapter):
    """Reports fixed token counts and an optional per-model list."""

    name = "anthropic"

    def __init__(
        self,
        input_tokens: Any,
        output_tokens: Any,
        model_usage: list[ModelUsage] | None = None,
        partial_input_tokens: int | None = None,
    ) -> None:
        self._input = input_tokens
        self._output = output_tokens
        self._model_usage = model_usage
        self._partial = partial_input_tokens

    async def dispatch(
        self, model: str, prompt: str, options: DispatchOptions | None = None
    ) -> DispatchResult:
        return DispatchResult(
            text="ok",
            model=model,
            provider=self.name,
            input_tokens=self._input,
            output_tokens=self._output,
            model_usage=self._model_usage,
            partial_input_tokens=self._partial,
        )


_OPUS_AND_HAIKU = [
    ModelUsage(model="claude-haiku-5-5", input_tokens=500, output_tokens=120),
    ModelUsage(model="claude-opus-5-5", input_tokens=4030, output_tokens=900),
]


async def _dispatch_one(s: Scheduler, adapter: ProviderAdapter, task_id: str) -> CarbonReceipt:
    """Enqueue a provider call (no job), make it due, tick once, return the receipt."""
    rec = await s.enqueue_provider_call(
        ProviderCallSpec(provider="anthropic", model="claude-opus-5-5", prompt="hi"),
        DeferOptions(
            deadline=(datetime.now(UTC) + timedelta(hours=1)).isoformat(),
            region="FR",
            task_id=task_id,
        ),
    )
    rec.scheduled_for = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
    await s.tick({"anthropic": adapter})
    done = s.get_task(task_id)
    assert done is not None and done.status == "completed" and done.receipt is not None
    return done.receipt


@pytest.mark.asyncio
async def test_a_multi_model_dispatch_bills_every_model_and_signs_the_list() -> None:
    async with Scheduler(feed=_FlatFeed(180)) as s:
        receipt = await _dispatch_one(s, _Reporting(4530, 1020, _OPUS_AND_HAIKU), "mm:two")
    # opus 4030 x 0.003 + 900 x 0.015 Wh, haiku (family) 500 x 0.0003 + 120 x 0.0015 Wh;
    # x 1.15 / 1000 x 180 gCO2/kWh.
    assert receipt.actual_carbon_g_co2 == 5.4
    assert receipt.total_tokens == 5550
    assert receipt.model == "claude-opus-5-5"
    assert receipt.energy_source == "estimated"
    assert receipt.energy_resolution == "family-fallback"
    assert receipt.models == [
        {
            "model": "claude-opus-5-5",
            "inputTokens": 4030,
            "outputTokens": 900,
            "carbonGCo2": 5.3,
            "energySource": "estimated",
            "energyResolution": "exact",
        },
        {
            "model": "claude-haiku-5-5",
            "inputTokens": 500,
            "outputTokens": 120,
            "carbonGCo2": 0.07,
            "energySource": "estimated",
            "energyResolution": "family-fallback",
        },
    ]
    assert receipt.signature is not None
    assert verify_receipt(receipt.to_dict()).outcome == "valid"
    assert verify_receipt(receipt.to_camel_dict()).outcome == "valid"


@pytest.mark.asyncio
async def test_one_billed_model_in_the_list_gives_the_single_model_receipt() -> None:
    one = [
        ModelUsage(model="claude-opus-5-5", input_tokens=4030, output_tokens=900),
        ModelUsage(model="claude-haiku-5-5", input_tokens=0, output_tokens=0),
    ]
    async with Scheduler(feed=_FlatFeed(180), signing=False) as s:
        listed = await _dispatch_one(s, _Reporting(4030, 900, one), "mm:listed")
        plain = await _dispatch_one(s, _Reporting(4030, 900), "mm:plain")

    def billed(r: CarbonReceipt) -> tuple[Any, ...]:
        return (
            r.actual_carbon_g_co2,
            r.total_tokens,
            r.model,
            r.energy_source,
            r.energy_resolution,
        )

    assert listed.models is None
    assert billed(listed) == billed(plain) == (5.3, 4930, "claude-opus-5-5", "estimated", "exact")


@pytest.mark.asyncio
async def test_without_the_receipt_side_intensity_entries_carry_no_grams() -> None:
    async with Scheduler(feed=_FlatFeed(180, fail_after_calls=1)) as s:
        receipt = await _dispatch_one(s, _Reporting(4530, 1020, _OPUS_AND_HAIKU), "mm:nofeed")
    assert receipt.intensity_g_co2_per_kwh is None
    assert receipt.actual_carbon_g_co2 == receipt.estimated_carbon_g_co2
    assert receipt.models is not None
    assert [m["model"] for m in receipt.models] == ["claude-opus-5-5", "claude-haiku-5-5"]
    assert all("carbonGCo2" not in m for m in receipt.models)
    assert verify_receipt(receipt.to_dict()).outcome == "valid"


# --------------------------------------------------------------------- #
# The Python ledger reads both renderings (U8)


def _vector(task_id: str) -> dict[str, Any]:
    vector = next(v for v in FIXTURE["vectors"] if v["receipt"].get("taskId") == task_id)
    return copy.deepcopy(vector["signedReceipt"])


async def _ledger(path: Path, receipts: list[dict[str, Any]]) -> None:
    """A Python-created ledger holding one completed row per receipt dict,
    stored as given (camelCase for a Node row, snake_case for a Python one)."""
    store = _TaskStore(str(path))
    await store.connect()
    await store.close()
    with contextlib.closing(sqlite3.connect(path)) as conn, conn:
        for receipt in receipts:
            task_id = receipt.get("taskId", receipt.get("task_id"))
            ran_at = receipt.get("ranAt", receipt.get("ran_at"))
            conn.execute(
                "INSERT INTO tasks (task_id, status, enqueued_at, completed_at, region, "
                "receipt_json) VALUES (?, 'completed', ?, ?, ?, ?)",
                (task_id, ran_at, ran_at, receipt["region"], json.dumps(receipt)),
            )


async def _load(path: Path, task_id: str) -> CarbonReceipt:
    store = _TaskStore(str(path))
    await store.connect()
    try:
        record = await store.load(task_id)
    finally:
        await store.close()
    assert record is not None and record.receipt is not None
    return record.receipt


@pytest.mark.asyncio
async def test_an_old_node_receipt_reads_with_every_field(tmp_path: Path) -> None:
    node = _vector("vec-1-v012-camel")
    await _ledger(tmp_path / "queue.db", [node])
    receipt = await _load(tmp_path / "queue.db", "vec-1-v012-camel")
    assert (receipt.task_id, receipt.ran_at, receipt.region) == (
        "vec-1-v012-camel",
        "2026-07-01T04:00:00.000Z",
        "US-CAL-CISO",
    )
    assert receipt.estimated_carbon_g_co2 == 0.6
    assert receipt.actual_carbon_g_co2 == 2.0
    assert receipt.delta_pct == -12.5
    assert (receipt.provider, receipt.model) == ("anthropic", "claude-sonnet-4-5")
    assert (receipt.duration_ms, receipt.total_tokens) == (1234, 4096)
    assert receipt.signature == node["signature"]
    assert receipt.signer_public_key == node["signerPublicKey"]
    assert receipt.signed_at == node["signedAt"]
    assert receipt.models is None
    assert receipt.extra_fields == {}
    assert verify_receipt(receipt.to_camel_dict()).outcome == "valid"


@pytest.mark.asyncio
async def test_a_node_multi_model_receipt_keeps_models_tools_and_session(tmp_path: Path) -> None:
    node = _vector("vec-models-v1")
    await _ledger(tmp_path / "queue.db", [node])
    receipt = await _load(tmp_path / "queue.db", "vec-models-v1")
    assert receipt.models == node["models"]
    assert receipt.extra_fields == {"tools": node["tools"], "session": node["session"]}
    assert verify_receipt(receipt.to_camel_dict()).outcome == "valid"
    assert verify_receipt(receipt.to_dict()).outcome == "valid"


@pytest.mark.asyncio
async def test_a_key_no_core_models_yet_survives_the_read(tmp_path: Path) -> None:
    """A later Node release may sign a field Python does not know."""
    key = load_or_create_signing_key(tmp_path / "keys" / "signing.key")
    proof = {"signature", "signerPublicKey", "signedAt"}
    claims = {k: v for k, v in _vector("vec-1-v012-camel").items() if k not in proof}
    claims["taskId"] = "vec-future-field"
    claims["waterLitres"] = 0.42
    signed = sign_receipt(claims, key)
    node = {
        **claims,
        "signature": signed["signature"],
        "signerPublicKey": signed["signer_public_key"],
        "signedAt": signed["signed_at"],
    }
    await _ledger(tmp_path / "queue.db", [node])
    receipt = await _load(tmp_path / "queue.db", "vec-future-field")
    assert receipt.extra_fields == {"waterLitres": 0.42}
    assert verify_receipt(receipt.to_camel_dict()).outcome == "valid"


@pytest.mark.asyncio
async def test_a_second_rendering_of_a_field_still_reads_as_tampered(tmp_path: Path) -> None:
    """A row edited to show one value while a second rendering keeps the
    signed one: the read keeps both, so verification catches the edit."""
    shadow = _vector("vec-models-v1")
    shadow["actual_carbon_gCo2"] = shadow["actualCarbonGCo2"]
    shadow["actualCarbonGCo2"] = 0.5
    both = _vector("vec-models-v1")
    both["actual_carbon_g_co2"] = both["actualCarbonGCo2"]
    both["actualCarbonGCo2"] = 0.5
    for name, row in (("shadow", shadow), ("both", both)):
        await _ledger(tmp_path / f"{name}.db", [row])
        receipt = await _load(tmp_path / f"{name}.db", "vec-models-v1")
        assert verify_receipt(receipt.to_dict()).outcome == "tampered"
        assert verify_receipt(receipt.to_camel_dict()).outcome == "tampered"


@pytest.mark.asyncio
async def test_a_python_written_receipt_with_models_round_trips(tmp_path: Path) -> None:
    db = tmp_path / "queue.db"
    async with Scheduler(feed=_FlatFeed(180), db_path=str(db)) as s:
        written = await _dispatch_one(s, _Reporting(4530, 1020, _OPUS_AND_HAIKU), "mm:ledger")
    with contextlib.closing(sqlite3.connect(db)) as conn:
        stored = json.loads(
            conn.execute("SELECT receipt_json FROM tasks WHERE task_id = 'mm:ledger'").fetchone()[0]
        )
    assert "task_id" in stored and "models" in stored
    loaded = await _load(db, "mm:ledger")
    assert loaded == written
    assert verify_receipt(loaded.to_dict()).outcome == "valid"


@pytest.mark.asyncio
async def test_budget_status_and_list_all_read_a_mixed_ledger(tmp_path: Path) -> None:
    db = tmp_path / "queue.db"
    node = {
        "taskId": "node-1",
        "ranAt": "2026-10-28T11:00:00.000Z",
        "region": "FR",
        "estimatedCarbonGCo2": 1.5,
        "actualCarbonGCo2": 2.5,
    }
    python = CarbonReceipt(
        task_id="py-1",
        ran_at="2026-10-28T11:30:00+00:00",
        region="FR",
        estimated_carbon_g_co2=1.0,
        actual_carbon_g_co2=1.25,
    ).to_dict()
    await _ledger(db, [node, python])
    async with Scheduler(
        feed=_FlatFeed(180),
        db_path=str(db),
        signing=False,
        carbon_budget=CarbonBudgetConfig("daily", 1_000_000),
    ) as s:
        status = await s.get_carbon_budget_status(datetime(2026, 10, 28, 12, tzinfo=UTC))
        records = await s.list_persisted_tasks()
    assert status is not None
    assert status.task_count == 2
    assert status.used_g == pytest.approx(3.75)
    assert sorted(r.task_id for r in records) == ["node-1", "py-1"]
    assert all(r.receipt is not None for r in records)


# --------------------------------------------------------------------- #
# The signed ``token_counts`` marker (batch 27, KTD1)


def _signed_vector(task_id: str) -> dict[str, Any]:
    """A shared signing vector's signed receipt, by task id in either rendering."""
    vector = next(
        v
        for v in FIXTURE["vectors"]
        if v["signedReceipt"].get("taskId", v["signedReceipt"].get("task_id")) == task_id
    )
    return copy.deepcopy(vector["signedReceipt"])


def test_the_shared_token_counts_vectors_verify() -> None:
    assert _signed_vector("vec-tokens-typical")["tokenCounts"] == "typical"
    assert _signed_vector("vec-tokens-partial-models")["tokenCounts"] == "partial"
    assert _signed_vector("vec-tokens-partial-py")["token_counts"] == "partial"
    for task_id in ("vec-tokens-typical", "vec-tokens-partial-models", "vec-tokens-partial-py"):
        assert verify_receipt(_signed_vector(task_id)).outcome == "valid", task_id


def test_changing_the_token_counts_marker_is_tampering() -> None:
    camel = _signed_vector("vec-tokens-typical")
    camel["tokenCounts"] = "partial"
    assert verify_receipt(camel).outcome == "tampered"
    snake = _signed_vector("vec-tokens-partial-py")
    snake["token_counts"] = "typical"
    assert verify_receipt(snake).outcome == "tampered"


def test_deleting_the_token_counts_marker_is_tampering() -> None:
    r = _signed_vector("vec-tokens-partial-models")
    del r["tokenCounts"]
    assert verify_receipt(r).outcome == "tampered"
    snake = _signed_vector("vec-tokens-partial-py")
    del snake["token_counts"]
    assert verify_receipt(snake).outcome == "tampered"


@pytest.mark.parametrize(
    ("task_id", "key"),
    [
        ("vec-models-v2", "tokenCounts"),
        ("vec-models-v2", "token_counts"),
        ("vec-3-py-snake", "token_counts"),
        ("vec-3-py-snake", "tokenCounts"),
    ],
)
def test_adding_a_marker_to_a_fully_reported_receipt_is_tampering(task_id: str, key: str) -> None:
    r = _signed_vector(task_id)
    assert "tokenCounts" not in r and "token_counts" not in r
    assert verify_receipt(r).outcome == "valid"
    r[key] = "partial"
    assert verify_receipt(r).outcome == "tampered"


def test_a_second_rendering_of_the_marker_is_tampering() -> None:
    r = _signed_vector("vec-tokens-partial-py")
    r["tokenCounts"] = "partial"
    assert verify_receipt(r).outcome == "tampered"
    camel = _signed_vector("vec-tokens-typical")
    camel["token_counts"] = "typical"
    assert verify_receipt(camel).outcome == "tampered"


def test_the_python_marker_vector_round_trips_through_carbon_receipt() -> None:
    """``from_dict`` reads ``token_counts``; ``to_dict`` and ``to_camel_dict``
    write it back, and both renderings verify."""
    receipt = CarbonReceipt.from_dict(_signed_vector("vec-tokens-partial-py"))
    assert receipt.token_counts == "partial"
    assert receipt.extra_fields == {}
    assert receipt.to_dict()["token_counts"] == "partial"
    assert receipt.to_camel_dict()["tokenCounts"] == "partial"
    assert verify_receipt(receipt.to_dict()).outcome == "valid"
    assert verify_receipt(receipt.to_camel_dict()).outcome == "valid"


@pytest.mark.asyncio
async def test_a_node_receipt_with_token_counts_reads_and_verifies(tmp_path: Path) -> None:
    node = _signed_vector("vec-tokens-partial-models")
    await _ledger(tmp_path / "queue.db", [node])
    receipt = await _load(tmp_path / "queue.db", "vec-tokens-partial-models")
    assert receipt.token_counts == "partial"
    assert "tokenCounts" not in receipt.extra_fields
    assert verify_receipt(receipt.to_camel_dict()).outcome == "valid"
    assert verify_receipt(receipt.to_dict()).outcome == "valid"


@pytest.mark.asyncio
async def test_an_absent_input_is_billed_at_500_and_says_partial() -> None:
    """AE1: output 120 and no input."""
    async with Scheduler(feed=_FlatFeed(180)) as s:
        receipt = await _dispatch_one(s, _Reporting(None, 120), "tc:ae1")
    # opus 500 (typical input) x 0.003 + 120 x 0.015 Wh; x 1.15 / 1000 x 180.
    assert receipt.actual_carbon_g_co2 == 0.7
    assert receipt.token_counts == "partial"
    assert receipt.total_tokens is None
    assert verify_receipt(receipt.to_dict()).outcome == "valid"


@pytest.mark.asyncio
async def test_a_fully_reported_run_writes_no_marker(tmp_path: Path) -> None:
    async with Scheduler(feed=_FlatFeed(180), db_path=str(tmp_path / "queue.db")) as s:
        receipt = await _dispatch_one(s, _Reporting(4030, 900), "tc:full")
    assert receipt.token_counts is None
    assert "token_counts" not in receipt.to_dict()
    assert "tokenCounts" not in receipt.to_camel_dict()
    with contextlib.closing(sqlite3.connect(tmp_path / "queue.db")) as conn:
        (stored,) = conn.execute(
            "SELECT receipt_json FROM tasks WHERE task_id = 'tc:full'"
        ).fetchone()
    assert "token_counts" not in json.loads(stored)


@pytest.mark.asyncio
async def test_a_negative_input_is_billed_at_500_and_a_receipt_is_written() -> None:
    """AE3: input -3000, output 50."""
    async with Scheduler(feed=_FlatFeed(180)) as s:
        receipt = await _dispatch_one(s, _Reporting(-3000, 50), "tc:ae3")
    # opus 500 x 0.003 + 50 x 0.015 Wh; x 1.15 / 1000 x 180 = 0.46575.
    assert receipt.actual_carbon_g_co2 == 0.5
    assert receipt.token_counts == "partial"
    assert receipt.total_tokens is None
    assert verify_receipt(receipt.to_dict()).outcome == "valid"


@pytest.mark.asyncio
async def test_non_finite_and_out_of_range_counts_still_write_a_receipt() -> None:
    async with Scheduler(feed=_FlatFeed(180)) as s:
        nan = await _dispatch_one(s, _Reporting(float("nan"), float("inf")), "tc:nan")
        big = await _dispatch_one(s, _Reporting(10**400, 50), "tc:big")
    # opus 500 x 0.003 + 500 x 0.015 Wh; x 1.15 / 1000 x 180 = 1.863.
    assert nan.actual_carbon_g_co2 == 1.9
    assert nan.token_counts == "typical"
    assert big.actual_carbon_g_co2 == 0.5
    assert big.token_counts == "partial"
    assert verify_receipt(nan.to_dict()).outcome == "valid"
    assert verify_receipt(big.to_dict()).outcome == "valid"


@pytest.mark.asyncio
async def test_an_input_reported_in_part_is_billed_at_its_parts_or_the_typical_count() -> None:
    async with Scheduler(feed=_FlatFeed(180), signing=False) as s:
        above = await _dispatch_one(s, _Reporting(None, 400, partial_input_tokens=90000), "tc:above")
        below = await _dispatch_one(s, _Reporting(None, 50, partial_input_tokens=4), "tc:below")
    # opus 90000 x 0.003 + 400 x 0.015 Wh; x 1.15 / 1000 x 180 = 57.132.
    assert above.actual_carbon_g_co2 == 57.1
    assert above.token_counts == "partial"
    assert below.actual_carbon_g_co2 == 0.5
    assert below.token_counts == "partial"


@pytest.mark.asyncio
async def test_a_multi_model_input_reported_in_part_is_billed_and_marked() -> None:
    """AE2: sonnet fresh input 90000 with a null cache-write part."""
    usage = [
        ModelUsage(model="claude-sonnet-5", output_tokens=400, partial_input_tokens=90000),
        ModelUsage(model="claude-haiku-5-5", input_tokens=300, output_tokens=60),
    ]
    async with Scheduler(feed=_FlatFeed(300)) as s:
        receipt = await _dispatch_one(s, _Reporting(300, 460, usage), "tc:ae2")
    assert receipt.actual_carbon_g_co2 == 31.8
    assert receipt.total_tokens == 760
    assert receipt.token_counts == "partial"
    assert receipt.models is not None
    assert receipt.models[0] == {
        "model": "claude-sonnet-5",
        "outputTokens": 400,
        "carbonGCo2": 31.74,
        "energySource": "estimated",
        "energyResolution": "exact",
    }
    assert verify_receipt(receipt.to_dict()).outcome == "valid"


class _BatchReporting(ProviderAdapter):
    """A Batch-capable adapter whose one completed result reports fixed counts."""

    name = "anthropic"

    def __init__(self, input_tokens: Any, output_tokens: Any, total_tokens: Any = None) -> None:
        self._counts = (input_tokens, output_tokens, total_tokens)

    async def dispatch(
        self, model: str, prompt: str, options: DispatchOptions | None = None
    ) -> DispatchResult:
        return DispatchResult(text="sync", model=model, provider=self.name)

    async def dispatch_batch(
        self, model: str, prompts: list[str], options: DispatchOptions | None = None
    ) -> BatchHandle:
        return BatchHandle(
            batch_id="batch-tokens", provider=self.name, model=model, prompt_count=len(prompts)
        )

    async def retrieve_batch(self, batch_id: str) -> BatchRetrieveResult:
        inp, out, total = self._counts
        return BatchRetrieveResult(
            status="completed",
            results=[
                BatchResultItem(
                    text="batch-result",
                    model="claude-sonnet-5",
                    input_tokens=inp,
                    output_tokens=out,
                    total_tokens=total,
                )
            ],
        )


async def _batch_one(adapter: ProviderAdapter, task_id: str) -> CarbonReceipt:
    async with Scheduler(feed=_FlatFeed(180)) as s:
        await s.enqueue_provider_call(
            ProviderCallSpec(provider="anthropic", model="claude-sonnet-5", prompt="hello"),
            DeferOptions(
                deadline=(datetime.now(UTC) + timedelta(hours=60)).isoformat(),
                region="FR",
                task_id=task_id,
            ),
        )
        assert (await s.tick({"anthropic": adapter})).batch_submitted == 1
        await s.tick({"anthropic": adapter})
        done = s.get_task(task_id)
    assert done is not None and done.status == "completed" and done.receipt is not None
    return done.receipt


@pytest.mark.asyncio
async def test_a_batch_receipt_without_an_output_count_says_partial() -> None:
    receipt = await _batch_one(_BatchReporting(300, None), "tc:batch")
    # sonnet 300 x 0.001 + 500 (typical output) x 0.005 Wh; x 1.15 / 1000 x 180 = 0.5796.
    assert receipt.actual_carbon_g_co2 == 0.6
    assert receipt.token_counts == "partial"
    assert receipt.total_tokens is None
    assert verify_receipt(receipt.to_dict()).outcome == "valid"


@pytest.mark.asyncio
async def test_an_adapter_total_beside_an_unreported_count_is_left_out() -> None:
    """The Anthropic Batch adapter adds input and output after checking only
    ``is not None``: -3000 + 5000 gives 2000, a total that includes a
    rejected count. The sync path takes no adapter total."""
    receipt = await _batch_one(_BatchReporting(-3000, 5000, 2000), "tc:batch-total")
    assert receipt.token_counts == "partial"
    assert receipt.total_tokens is None
    async with Scheduler(feed=_FlatFeed(180), signing=False) as s:
        sync = await _dispatch_one(s, _Reporting(-3000, 5000), "tc:sync-total")
    assert sync.token_counts == "partial"
    assert sync.total_tokens is None


@pytest.mark.asyncio
async def test_a_fully_reported_batch_receipt_writes_no_marker() -> None:
    receipt = await _batch_one(_BatchReporting(300, 40, 340), "tc:batch-full")
    assert receipt.total_tokens == 340
    assert receipt.token_counts is None


@pytest.mark.asyncio
async def test_a_closure_receipt_has_no_marker() -> None:
    async with Scheduler(feed=_FlatFeed(180), signing=False) as s:
        await s.defer(
            lambda: "ok",
            DeferOptions(deadline=(datetime.now(UTC) + timedelta(milliseconds=300)).isoformat()),
        )
        rec = s.list_tasks()[0]
    assert rec.receipt is not None
    assert rec.receipt.token_counts is None
    assert "token_counts" not in rec.receipt.to_dict()
