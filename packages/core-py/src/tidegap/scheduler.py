"""Scheduler — the in-process orchestrator for Tidegap.

Responsibilities
----------------
- Hold a queue of deferrable tasks (closure-based :meth:`Scheduler.defer`
  / :meth:`Scheduler.enqueue` and JSON-persistable provider-call tasks).
- Score candidate execution windows for each task using a grid feed.
- Sleep until the chosen window (closure tasks) or mark the window for a
  later :meth:`Scheduler.tick` (provider-call tasks), then dispatch.
- Record a signed carbon receipt on the resulting :class:`TaskRecord`.
- Optionally write every state transition through to a SQLite audit
  ledger (``db_path``), shared safely across processes via WAL plus a
  row-level dispatch claim. Both ports persist to the same schema, so a
  ``queue.db`` written by ``@tidegap/core`` is readable here and vice
  versa.

This module ports the design from
``packages/core-ts/src/scheduler.ts`` to ``asyncio``.

The scheduler runs cooperatively: each closure task's schedule is an
``asyncio.Task`` that sleeps until its window. There is no separate
in-process tick loop — the scheduling decision is made at enqueue time
and re-evaluated hourly while the task waits.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import json
import logging
import math
import os
import random
import re
import socket
import sqlite3
import subprocess
import sys
import time
import uuid
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, fields, replace
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any, Final, Generic, TypeVar

import aiosqlite
import httpx

from .budget import (
    CarbonAlert,
    CarbonBudgetConfig,
    CarbonBudgetStatus,
    carbon_budget_usage,
    receipt_carbon_g,
    window_bounds,
)
from .energy import (
    bill_model_usage,
    grams_for_intensity,
    resolve_model_energy,
    single_model_counts,
)
from .errors import (
    CarbonBudgetExceededError,
    InvalidDeadlineError,
    SchedulerShutdownError,
    TaskCancelledError,
)
from .grid import GridFeed, mock_grid_feed
from .output_path import output_path_error, write_output_file
from .routing import candidate_id, parse_candidates, score_candidates
from .run_limits import (
    DurationValue,
    RunLimitSettings,
    attempt_number,
    classify_failure,
    final_failure_error,
    is_retryable_failure,
    load_run_limit_settings,
    plan_retry,
    resolve_task_run_limits,
    run_limits_details,
)
from .sign import SigningKeyPair, load_or_create_signing_key, sign_receipt
from .types import (
    CarbonReceipt,
    DeferOptions,
    GridForecast,
    GridForecastEntry,
    GridSignalType,
    GridSource,
    ProviderCallSpec,
    TaskRecord,
    TickResult,
    TickResultEntry,
    normalize_body,
)

if TYPE_CHECKING:
    from .providers.base import ProviderAdapter

_log = logging.getLogger(__name__)

T = TypeVar("T")

#: Default region used when DeferOptions does not name one.
DEFAULT_REGION: Final[str] = "US-CAL-CISO"

#: Hard ceiling on forecast horizon, in hours. Matches the TS port.
MAX_HORIZON_HOURS: Final[int] = 72

#: Legacy flat energy estimate per task (kWh). Retained as the
#: backwards-compatible fallback and for API stability (it is exported).
#: Since v0.10 the real per-model coefficients live in
#: :mod:`tidegap.energy`; with no model and no token counts the estimator
#: returns exactly this value, so closure-based ``defer`` tasks keep
#: their pre-v0.10 numbers.
ENERGY_KWH_PER_TASK: Final[float] = 0.0015

#: Safety cap for a single ``asyncio.sleep`` call, in seconds.
#: ``asyncio.sleep`` on CPython accepts very large floats, but if the
#: event loop is restarted (or the process suspends) we want to
#: re-evaluate the forecast rather than sleep forever. 1 hour is a
#: reasonable upper bound for a single nap.
_SLEEP_CHUNK_S: Final[float] = 3600.0

#: How much clock skew we tolerate on a deadline before treating it as
#: in the past. Matches the TS port's 5-second tolerance.
_DEADLINE_SKEW_S: Final[float] = 5.0


DeferrableTask = Callable[[], Awaitable[T] | T]
"""Function the user hands to :func:`defer`."""


# --------------------------------------------------------------------------- #
# Helpers


def _round_half_up(x: float) -> int:
    """Round halves away toward +inf, matching JavaScript ``Math.round``.

    Python's built-in :func:`round` uses banker's rounding (half-to-even),
    which diverges from the TS core's ``Math.round`` at exact ``.5``
    boundaries (e.g. ``round(2.5) == 2`` but ``Math.round(2.5) == 3``).
    Carbon/delta figures on a receipt must be reproducible across the two
    ports, so they round through this instead of the builtin.
    """
    return math.floor(x + 0.5)


def _intensity_to_grams(
    g_co2_per_kwh: float,
    *,
    model: str | None = None,
    input_tokens: int | None = None,
    output_tokens: int | None = None,
) -> float:
    """Grams CO2 for one task at a given grid intensity.

    Delegates to the per-model energy coefficients
    (:func:`tidegap.energy.grams_for_intensity`, v0.10). With no model and
    no token counts the estimator falls back to the legacy flat
    0.0015 kWh, so closure-based ``defer`` tasks are unchanged;
    provider-call tasks pass ``model`` (and, at dispatch, the real token
    counts the provider reported) for calibrated per-model math.
    """
    return grams_for_intensity(
        g_co2_per_kwh,
        model=model,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
    )


#: Default prompt-redaction patterns, applied unless a
#: :class:`ProviderCallSpec` passes its own ``redact_in_receipt`` list.
#: Mirrors the TS port's ``DEFAULT_REDACTION_PATTERNS`` exactly:
#: vendor-shaped credential patterns only. A previous generic
#: ``[A-Z]{2,3}_[A-Z0-9]{6,}`` catch-all mangled legitimate prose
#: (DB_PASSWORD, US-MIDA-PJM-style codes, ISO_8601) while missing every
#: real vendor key shape below.
#:
#: ``re`` classes are Unicode, the JS ones are not, so each pattern spells
#: out the class the TS pattern means: ``_W0`` for a leading JS ``\b``
#: (ASCII word characters), ``_JS_SPACE`` for the JS
#: ``\s``, ``[0-9]`` for ``\d``, and ``[Bb][Ee]...`` for the Bearer ``/i``
#: (``re.IGNORECASE`` folds the Kelvin sign into ``k``). The shared vectors
#: are ``packages/core-ts/test/fixtures/redaction-vectors.json``.
#: A JS ``\b`` before a word character.
_W0: Final = "(?<![A-Za-z0-9_])"
#: The non-ASCII characters of the JS ``\s``.
_JS_SPACE_NON_ASCII: Final = "\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
#: The JS ``\s``: ``re``'s ``\s`` adds U+001C-U+001F and U+0085, drops U+FEFF.
_JS_SPACE: Final = f"[\t\n\x0b\x0c\r {_JS_SPACE_NON_ASCII}]"
_DEFAULT_REDACTION_PATTERNS: Final[tuple[re.Pattern[str], ...]] = (
    re.compile(r"sk-(?:ant-)?[A-Za-z0-9_\-]{20,}"),  # Anthropic / OpenAI legacy
    re.compile(r"sk-proj-[A-Za-z0-9_\-]{20,}"),  # OpenAI project keys
    re.compile(
        _W0 + "[Bb][Ee][Aa][Rr][Ee][Rr]" + _JS_SPACE + r"+[A-Za-z0-9_\-.~+/=]{20,}"
    ),  # OAuth bearer (RFC 6750 token characters)
    re.compile(_W0 + r"AKIA[0-9A-Z]{16,}"),  # AWS access key id
    re.compile(_W0 + r"(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}"),  # GitHub tokens
    re.compile(_W0 + r"github_pat_[A-Za-z0-9_]{22,}"),  # GitHub fine-grained PAT
    re.compile(_W0 + r"AIza[0-9A-Za-z_\-]{35,}"),  # Google API key
    re.compile(_W0 + r"xox[baprs]-[A-Za-z0-9-]{10,}"),  # Slack tokens
    re.compile(
        _W0 + r"eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"
    ),  # JWT
    # Telegram bot token. No word boundary before it: a Bot API URL puts
    # "bot" right in front. ``[0-9]``, not ``\d``: in ``re`` that is any
    # Unicode digit, in the TS twin an ASCII one.
    re.compile(r"(?<![0-9])[0-9]{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])"),
    # Discord webhook token: :data:`_DISCORD_WEBHOOK_TOKEN`, applied last.
)

#: Discord webhook token; the id stays. The TS pattern finds the token with a
#: variable-width lookbehind, which ``re`` lacks. A pattern that consumed the
#: URL prefix would lose the next prefix when a token runs into another
#: webhook URL (the token body can hold ``discord``), so each prefix is found
#: with a zero-width lookahead instead and :func:`_redact_discord_tokens`
#: replaces the tokens as the JS scan does.
_DISCORD_WEBHOOK_TOKEN: Final = re.compile(
    r"(?=discord(?:app)?\.com/api(?:/v[0-9]+)?/webhooks/[0-9]+/([A-Za-z0-9_-]{30,}))"
)


def _redact_discord_tokens(text: str) -> str:
    """Replace each Discord webhook token after its URL prefix, as the TS
    lookbehind pattern does: a token that starts inside the previous match
    is skipped, one that starts after it is replaced."""
    parts: list[str] = []
    end = 0
    for m in _DISCORD_WEBHOOK_TOKEN.finditer(text):
        if m.start(1) < end:
            continue
        parts += (text[end : m.start(1)], "[REDACTED]")
        end = m.end(1)
    parts.append(text[end:])
    return "".join(parts)


#: The JS class escapes; a ``-`` next to one inside a class is a literal (Annex B).
_CLASS_ESCAPES: Final = frozenset(("\\d", "\\D", "\\w", "\\W", "\\s", "\\S"))
#: A JS named group, or a reference to one; ``re`` spells them ``(?P<name>`` and ``(?P=name)``.
_JS_NAMED_GROUP: Final = re.compile(r"\(\?<(?![=!])")
_JS_NAMED_REF: Final = re.compile(r"\\k<([A-Za-z_$][\w$]*)>")


def _compile_custom_pattern(raw: str) -> re.Pattern[str] | None:
    """Compile a ``redact_in_receipt`` pattern as the Node core reads it, or
    return ``None`` when the Node core skips it.

    A pattern that opens a ``(?`` group other than ``(?:``, ``(?=``, ``(?!``,
    a lookbehind or a named group is skipped, as in the TS
    ``opensUnsupportedGroup``: so ``(?i)``, ``(?i:...)`` and the
    Python-only groups. ``re.ASCII`` makes ``\\d``, ``\\w`` and ``\\b`` the
    JS classes; it narrows ``\\s``, so ``\\s`` gets the JS space set back and
    ``\\S`` outside a class becomes its negation. ``\\S`` inside a class
    keeps the ``re.ASCII`` meaning, which also takes the non-ASCII JS spaces:
    in a class Python redacts more than Node, in a negated class less. The
    JS forms ``re`` spells another way are rewritten: a named group and its
    ``\\k`` reference, ``[]``, ``[^]``, and a ``-`` next to a class escape
    inside a class. A pattern ``re`` still cannot compile (a lookbehind of
    variable width, a JS identity escape such as ``\\a``) is skipped here and
    applied by Node.
    """
    named = _JS_NAMED_GROUP.search(raw) is not None
    out: list[str] = []
    in_class = False
    after_class_escape = False
    i = 0
    while i < len(raw):
        c = raw[i]
        if c == "\\":
            escape = raw[i : i + 2]
            after_class_escape = in_class and escape in _CLASS_ESCAPES
            ref = _JS_NAMED_REF.match(raw, i) if named and not in_class else None
            if ref:
                out.append(f"(?P={ref.group(1)})")
                i = ref.end()
                continue
            if escape == "\\s":
                escape = (
                    f"\\s{_JS_SPACE_NON_ASCII}"
                    if in_class
                    else f"[\\s{_JS_SPACE_NON_ASCII}]"
                )
            elif escape == "\\S" and not in_class:
                escape = f"[^\\s{_JS_SPACE_NON_ASCII}]"
            out.append(escape)
            i += 2
            continue
        if in_class:
            in_class = c != "]"
            if c == "-" and (after_class_escape or raw[i + 1 : i + 3] in _CLASS_ESCAPES):
                c = "\\-"
            after_class_escape = False
        elif raw.startswith("[]", i):
            # JS: an empty class, which never matches; ``re`` reads ``]`` as a member.
            out.append("(?!)")
            i += 2
            continue
        elif raw.startswith("[^]", i):
            # JS: any character; ``re`` rejects it.
            out.append("[\\s\\S]")
            i += 3
            continue
        elif c == "[":
            in_class = True
        elif c == "(" and raw[i + 1 : i + 2] == "?":
            if raw[i + 2 : i + 3] not in ":=!<":
                return None
            if named and _JS_NAMED_GROUP.match(raw, i):
                c = "(?P"
                i += 1
        out.append(c)
        i += 1
    try:
        return re.compile("".join(out), re.ASCII)
    except re.error:
        return None


def _redact_prompt(prompt: str, patterns: list[str] | None) -> str:
    """Redact secrets from a prompt before storing it on a receipt.

    ``patterns is None`` applies the built-in default set; an empty list
    disables redaction; user patterns are read as the Node core reads them
    (:func:`_compile_custom_pattern`), and malformed ones are skipped. The live
    dispatch always uses the original prompt — only the receipt copy is
    redacted. Mirrors the TS ``redactPrompt``.
    """
    out = prompt
    # A value that is not a list of strings is not given: the defaults apply.
    if not isinstance(patterns, list) or not all(isinstance(p, str) for p in patterns):
        patterns = None
    if patterns is None:
        for pat in _DEFAULT_REDACTION_PATTERNS:
            out = pat.sub("[REDACTED]", out)
        out = _redact_discord_tokens(out)
    elif patterns:
        for raw in patterns:
            pattern = _compile_custom_pattern(raw)
            if pattern is not None:
                out = pattern.sub("[REDACTED]", out)
    return out


def _redact_body_json(body_json: str | None) -> str | None:
    """Redact secrets out of a persisted provider-call body.

    Applied when a task reaches ``completed`` or ``cancelled`` — the live
    dispatch always uses the original body, and only the final ledger
    write is rewritten. Deliberately NOT applied on ``failed``:
    :meth:`Scheduler.retry_task` re-dispatches the persisted body, so a
    failed task must retain the caller's original prompt until it either
    succeeds (redacted then) or is cancelled. Mirrors the TS
    ``redactBodyJson``.
    """
    if not body_json:
        return body_json
    try:
        spec = json.loads(body_json)
    except (TypeError, ValueError):
        # Corrupt body — leave it untouched rather than destroy evidence.
        return body_json
    if not isinstance(spec, dict) or spec.get("type") != "provider_call":
        return body_json
    patterns = (normalize_body(spec) or {}).get("redact_in_receipt")
    # Rewrite both the snake_case keys this port writes and the camelCase
    # variants a TS-written row carries (shared queue.db deployment).
    for key in ("prompt", "system_prompt", "systemPrompt"):
        value = spec.get(key)
        if isinstance(value, str):
            spec[key] = _redact_prompt(value, patterns)
    # A one-off command (``queue add --runner command``, Node only) is that
    # task's prompt and is never retried, so it follows the prompt rule. A
    # command job run keeps its text; the job holds it anyway.
    command = spec.get("command")
    if (
        spec.get("provider") == "command"
        and isinstance(command, dict)
        and command.get("origin") == "cli"
        and isinstance(command.get("run"), str)
    ):
        spec["command"] = {**command, "run": _redact_prompt(command["run"], patterns)}
    # Prior conversation turns (v0.17, written by TS hosts) carry the same
    # kind of secrets as the prompt, so they follow the same rule.
    messages = spec.get("messages")
    if isinstance(messages, list):
        spec["messages"] = [
            {**m, "content": _redact_prompt(m["content"], patterns)}
            if isinstance(m, dict) and isinstance(m.get("content"), str)
            else m
            for m in messages
        ]
    return json.dumps(spec)


#: Maximum stored task title length, in characters (mirrors TS TITLE_MAX_CHARS).
_TITLE_MAX_CHARS: Final[int] = 80
# C0 controls (newline included), DEL and C1 controls.
_CONTROL_CHARS: Final[re.Pattern[str]] = re.compile(r"[\x00-\x1f\x7f-\x9f]")


def _derive_title(prompt: str, patterns: list[str] | None) -> str | None:
    """Derive a task title from a prompt (v0.17). Mirrors the TS ``deriveTitle``.

    First non-empty line of the redacted prompt, control characters removed,
    whitespace collapsed, cut to 80 characters with an ellipsis. The title is
    never rewritten at terminal transitions, so it is redacted when stored.
    """
    redacted = _redact_prompt(prompt, patterns)
    for raw_line in re.split(r"\r?\n", redacted):
        line = _CONTROL_CHARS.sub("", raw_line.replace("\t", " "))
        line = re.sub(r"\s+", " ", line).strip()
        if line:
            if len(line) <= _TITLE_MAX_CHARS:
                return line
            return line[: _TITLE_MAX_CHARS - 1].rstrip() + "\u2026"
    return None


#: Backoff waits (seconds) between retryable dispatch attempts: 4 attempts
#: total — 1 initial + 3 retries. Module-level so tests can monkeypatch it
#: to near-zero waits.
_RETRY_WAITS_S: tuple[float, ...] = (1.0, 4.0, 16.0)


def _pre_connect_errors() -> tuple[type[BaseException], ...]:
    errors: list[type[BaseException]] = [
        httpx.ConnectError,
        httpx.ConnectTimeout,
        socket.gaierror,
    ]
    try:  # the transport of anthropic>=1.17; optional
        import httpx2  # type: ignore[import-not-found]
    except ImportError:
        pass
    else:
        errors += [httpx2.ConnectError, httpx2.ConnectTimeout]
    return tuple(errors)


_PRE_CONNECT_ERRORS: Final[tuple[type[BaseException], ...]] = _pre_connect_errors()


def _is_retryable(err: BaseException) -> bool:
    """Whether a dispatch error is safe to re-send.

    Retryable: HTTP 429 rate-limits and 5xx (via ``err.status`` /
    ``err.status_code``), plus transport errors raised *before* the
    request could reach the provider (:class:`httpx.ConnectError`,
    :class:`httpx.ConnectTimeout`, :class:`socket.gaierror`, or the same
    as the ``__cause__`` of an SDK wrapper such as anthropic's
    ``APIConnectionError``). Ambiguous
    mid-flight errors (read timeouts, connection resets) are NOT retried
    — the provider may already have accepted and billed the call. Other
    4xx bubble up immediately; a 408 or 425 then gets the task retry
    (``is_permanent_status``).
    """
    status = getattr(err, "status", None)
    if not isinstance(status, int):
        status = getattr(err, "status_code", None)
    if isinstance(status, int):
        if status == 429:
            return True
        return 500 <= status < 600
    # Pre-connect failures only: the request never reached the provider,
    # so re-sending cannot double-bill. httpx.ReadTimeout / ReadError /
    # ConnectionResetError happen mid-flight and are deliberately absent.
    # SDKs wrap transport errors (anthropic: APIConnectionError, raised
    # ``from`` the httpx / httpx2 error), so the cause chain is checked too.
    seen: set[int] = set()
    cur: BaseException | None = err
    while cur is not None and id(cur) not in seen:
        if isinstance(cur, _PRE_CONNECT_ERRORS):
            return True
        seen.add(id(cur))
        cur = cur.__cause__
    return False


class LlmTimeoutError(Exception):
    """A provider call stopped at its LLM time limit (the TS ``stopped_by:
    "llm_timeout"`` error). Not retried: the limit is spent."""


async def _within_llm_limit(provider: str, limit: DurationValue | None, call: Awaitable[T]) -> T:
    """Await ``call`` within the LLM time limit ``limit`` (ms; ``"none"`` or
    ``None``: no limit). At the limit the call is cancelled and
    :class:`LlmTimeoutError` names it, as the TS ``withLlmTimeout`` does.
    """
    if limit is None or limit == "none":
        return await call
    seconds = limit / 1000
    try:
        return await asyncio.wait_for(call, timeout=seconds)
    except TimeoutError as err:
        raise LlmTimeoutError(f"{provider}: timed out after {seconds:g}s") from err


async def _retry_with_backoff(
    fn: Callable[[], Awaitable[T]],
    *,
    waits: Sequence[float] | None = None,
) -> T:
    """Retry ``fn`` with exponential backoff. Port of the TS
    ``retryWithBackoff``.

    Up to ``len(waits) + 1`` attempts (default 4: 1 initial + retries at
    1s, 4s, 16s). Only errors :func:`_is_retryable` approves are retried.
    This is the single retry policy for Tidegap: provider adapters
    construct their SDK clients with ``max_retries=0`` so vendor-side
    retries cannot multiply with this one.
    """
    effective_waits = _RETRY_WAITS_S if waits is None else waits
    last_err: BaseException | None = None
    for attempt in range(len(effective_waits) + 1):
        try:
            return await fn()
        except asyncio.CancelledError:
            raise
        except Exception as err:
            last_err = err
            if not _is_retryable(err) or attempt == len(effective_waits):
                raise
            _log.warning(
                "[tidegap/scheduler] dispatch attempt %d failed (%s); retrying in %gs",
                attempt + 1,
                err,
                effective_waits[attempt],
            )
            await asyncio.sleep(effective_waits[attempt])
    raise last_err if last_err is not None else RuntimeError("unreachable")


async def _write_output_file(
    path: Any,
    task_id: str,
    result: Any,
    receipt: CarbonReceipt,
    record: TaskRecord,
) -> None:
    """Write ``{taskId, result, receipt}`` as JSON to the spec's
    ``output_path``, after the location rules pass again
    (:func:`tidegap.output_path.write_output_file`). The receipt is emitted
    with camelCase keys so the file is byte-compatible with the TS port's
    ``writeOutputFile``. Failures are logged but never fail the task — the
    SQLite ledger is the source of truth, the file is a convenience.
    """
    try:
        payload = {
            "taskId": task_id,
            "result": result,
            "receipt": receipt.to_camel_dict(),
        }
        write_output_file(
            path,
            json.dumps(payload, indent=2, default=repr),
            cwd=_handoff_cwd(record.body_json),
            origin_cwd=record.origin_cwd,
        )
    except Exception as err:
        _log.warning(
            "[tidegap/scheduler] failed to write output_path=%s: %s; "
            "result is still in the SQLite ledger",
            path,
            err,
        )


def _handoff_cwd(body_json: str | None) -> Any:
    """The ``handoff.cwd`` of a stored body (a Node writer's), or ``None``:
    one of the folders a result file may go in."""
    try:
        handoff = json.loads(body_json or "null").get("handoff")
        return handoff.get("cwd") if isinstance(handoff, dict) else None
    except (ValueError, AttributeError):
        return None


def _spec_model_from_body(body_json: str | None) -> str | None:
    """Best-effort parse of ``spec.model`` from a persisted provider-call body.

    Returns ``None`` when the body is absent, corrupt, or carries no
    string model — callers then fall back to the legacy flat energy
    estimate, matching the TS port.
    """
    if not body_json:
        return None
    try:
        parsed = json.loads(body_json)
    except (TypeError, ValueError):
        return None
    if isinstance(parsed, dict):
        model = parsed.get("model")
        if isinstance(model, str) and model:
            return model
    return None


def _now_utc() -> datetime:
    """Wall clock in UTC. Exposed for monkey-patching in tests."""
    return datetime.now(UTC)


def _default_rng() -> float:
    """Default PRNG returning ``[0, 1)`` for the tie-break. Mirrors the TS
    ``Math.random`` default; tests inject a seeded generator instead.
    """
    return random.random()


def _iso_utc(dt: datetime) -> str:
    """Render a datetime as a TS-compatible ISO-8601 string in UTC.

    Matches ``Date.prototype.toISOString``: millisecond precision,
    trailing ``Z``.
    """
    aware = dt.astimezone(UTC) if dt.tzinfo else dt.replace(tzinfo=UTC)
    ms = aware.microsecond // 1000
    return aware.strftime("%Y-%m-%dT%H:%M:%S") + f".{ms:03d}Z"


def _parse_iso(s: str) -> datetime | None:
    """Parse an ISO-8601 string; return ``None`` if unparseable.

    Accepts the JS-style trailing ``Z`` (which ``datetime.fromisoformat``
    only learned in 3.11) and naive strings (interpreted as UTC).
    """
    try:
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        dt = datetime.fromisoformat(s)
    except (ValueError, TypeError):
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt


def normalize_deadline(d: str | datetime | None) -> datetime:
    """Validate and normalize a user-supplied deadline.

    Raises
    ------
    InvalidDeadlineError
        If ``d`` cannot be parsed or is already in the past.
    """
    if d is None:
        return _now_utc() + timedelta(hours=24)
    if isinstance(d, datetime):
        parsed = d if d.tzinfo else d.replace(tzinfo=UTC)
    elif isinstance(d, str):
        maybe = _parse_iso(d)
        if maybe is None:
            raise InvalidDeadlineError(d)
        parsed = maybe
    else:
        raise InvalidDeadlineError(d)
    if parsed < _now_utc() - timedelta(seconds=_DEADLINE_SKEW_S):
        raise InvalidDeadlineError(d)
    return parsed


#: Tolerance band floor, in gCO2e/kWh. See :func:`select_window`.
TOLERANCE_FLOOR_G: Final[float] = 30.0
#: Tolerance band as a fraction of the cheapest survivor's intensity.
TOLERANCE_FRACTION: Final[float] = 0.15


def _in_deadline_entries(
    entries: list[GridForecastEntry],
    deadline: datetime,
    now: datetime,
) -> list[GridForecastEntry]:
    """Filter ``entries`` to the ones inside ``[now - 1h, deadline]``.

    Forecast entries mark the *start* of an hour, so the entry covering
    "now" started up to an hour ago — it is still a valid (dispatch-now)
    candidate (§1.7). Mirrors the TS ``inDeadlineEntries``.
    """
    lo = now - timedelta(hours=1)
    usable: list[GridForecastEntry] = []
    for e in entries:
        t = _parse_iso(e.datetime)
        if t is None:
            continue
        if lo <= t <= deadline:
            usable.append(e)
    return usable


class SelectWindowResult:
    """Output of :func:`select_window`.

    Mirrors the TS ``SelectWindowResult``: the chosen entry (a random pick
    from the cleanest-tolerance band), the sorted in-deadline survivors,
    the tolerance-band subset, and the tolerance width applied.
    """

    __slots__ = ("band", "chosen", "sorted", "tolerance")

    def __init__(
        self,
        chosen: GridForecastEntry,
        sorted_entries: list[GridForecastEntry],
        band: list[GridForecastEntry],
        tolerance: float,
    ) -> None:
        self.chosen = chosen
        self.sorted = sorted_entries
        self.band = band
        self.tolerance = tolerance


def select_window(
    entries: list[GridForecastEntry],
    deadline: datetime,
    *,
    now: Callable[[], datetime] | None = None,
    rng: Callable[[], float] | None = None,
) -> SelectWindowResult | None:
    """The single carbon-window selection policy, shared by the planning
    path (:func:`recommend_window`) and every committing scheduler path
    (:meth:`Scheduler._schedule`, :meth:`Scheduler._schedule_provider_call`).

    The randomized cleanest-tolerance-band tie-break used to live only in
    the TS ``recommendWindow``; the Python ``recommend_window`` took the
    strict minimum, and both cores' committing paths used strict-minimum
    ``pick_best_window``. So every task in a region collapsed onto one
    trough hour. Routing all callers through this closes that gap (§2.1).

    Policy (identical to the TS ``selectWindow``):
      1. In-deadline filter INCLUDING the current hour (``>= now - 1h``).
      2. Tolerance band: entries within ``max(cheapest * 0.15, 30 g)`` of
         the cheapest survivor are "equally clean".
      3. Random pick within the band (injectable ``rng``); a single-entry
         band returns the strict minimum.

    Budget filtering is the caller's responsibility — this ranks only the
    entries it is handed. Returns ``None`` when nothing fits the window.
    Pure function — no I/O — so it's safe to call directly from tests.
    """
    now_dt = now() if now is not None else _now_utc()
    usable = _in_deadline_entries(entries, deadline, now_dt)
    if not usable:
        return None
    sorted_entries = sorted(
        usable, key=lambda e: e.carbon_intensity_g_co2_per_kwh
    )
    cheapest = sorted_entries[0].carbon_intensity_g_co2_per_kwh
    tolerance = max(cheapest * TOLERANCE_FRACTION, TOLERANCE_FLOOR_G)
    band = [
        e
        for e in sorted_entries
        if e.carbon_intensity_g_co2_per_kwh <= cheapest + tolerance
    ]
    rng_fn = rng if rng is not None else _default_rng
    if len(band) > 1:
        idx = math.floor(rng_fn() * len(band))
        # Guard against rng() == 1.0 landing out of range.
        idx = min(idx, len(band) - 1)
        chosen = band[idx]
    else:
        chosen = sorted_entries[0]
    return SelectWindowResult(chosen, sorted_entries, band, tolerance)


def pick_best_window(
    entries: list[GridForecastEntry],
    deadline: datetime,
) -> GridForecastEntry | None:
    """Strict-minimum window pick, retained for API compat.

    .. deprecated::
        Every committing scheduler path now uses the shared
        :func:`select_window` (randomized cleanest-tolerance-band
        tie-break) so committed tasks spread across the clean band
        instead of all colliding on the single trough hour (§2.1). This
        helper still returns the strict minimum: it delegates to
        :func:`select_window` with an ``rng`` pinned to ``0.0``, which
        always picks the first (cheapest) entry in the sorted band.

    Returns ``None`` if no entry fits the window.
    """
    result = select_window(entries, deadline, rng=lambda: 0.0)
    return result.chosen if result is not None else None


# --------------------------------------------------------------------------- #
# Persistence


_SCHEMA = """
CREATE TABLE IF NOT EXISTS tasks (
    task_id           TEXT PRIMARY KEY,
    status            TEXT NOT NULL,
    enqueued_at       TEXT NOT NULL,
    scheduled_for     TEXT,
    completed_at      TEXT,
    region            TEXT NOT NULL,
    carbon_budget_g   REAL,
    result_json       TEXT,
    error             TEXT,
    receipt_json      TEXT,
    intensity_source  TEXT,
    body_json         TEXT,
    estimated_carbon_g REAL,
    deadline          TEXT,
    batch_id          TEXT,
    routing_decision  TEXT,
    title             TEXT,
    origin_host       TEXT,
    origin_cwd        TEXT,
    read_at           TEXT,
    parent_task_id    TEXT,
    deadline_kind     TEXT,
    quota_provider    TEXT
);
CREATE INDEX IF NOT EXISTS tasks_status_idx ON tasks(status);
CREATE INDEX IF NOT EXISTS tasks_enqueued_idx ON tasks(enqueued_at);
CREATE INDEX IF NOT EXISTS tasks_status_enqueued_idx ON tasks(status, enqueued_at);

-- Carbon-budget alert markers (ROADMAP item 4). One row per
-- (window_kind, window_start, threshold_g) records that the aggregate
-- carbon budget for that rolling window has already fired an alert. The
-- composite PRIMARY KEY makes an alert idempotent across restarts and safe
-- under a multi-process double-fire: a second INSERT with the same key is a
-- no-op (0 rows changed), so only the first crosser fires. Derived state —
-- never signed, never part of the receipt ledger proper. Column names match
-- the TS port exactly; the DB file is shared cross-language.
CREATE TABLE IF NOT EXISTS carbon_budget_alerts (
    window_kind   TEXT NOT NULL,
    window_start  TEXT NOT NULL,
    threshold_g   REAL NOT NULL,
    actual_g      REAL NOT NULL,
    task_id       TEXT,
    alerted_at    TEXT NOT NULL,
    PRIMARY KEY (window_kind, window_start, threshold_g)
);

-- Ledger-wide key/value facts that are not tasks (v0.17), e.g. last_tick_at
-- written by the TS tickers. Same table as the TS port.
CREATE TABLE IF NOT EXISTS meta (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL
);
-- Task events (audit trail): one row per change of a task, written in the
-- same transaction as the task write. Shared with the TS core (same
-- DDL). The trigger keeps events exactly as long as their task row.
CREATE TABLE IF NOT EXISTS task_events (
  id       INTEGER PRIMARY KEY,
  task_id  TEXT NOT NULL,
  at       TEXT NOT NULL,
  kind     TEXT NOT NULL,
  actor    TEXT NOT NULL,
  details  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS task_events_task_idx ON task_events(task_id, at);
CREATE TRIGGER IF NOT EXISTS task_events_retention AFTER DELETE ON tasks
BEGIN
  DELETE FROM task_events WHERE task_id = OLD.task_id;
END;
"""

#: The meta key that counts row writes to ``tasks``, ``task_events`` and
#: ``jobs`` (the TS ``LEDGER_CHANGE_COUNT_META_KEY``); meta writes never move it.
_LEDGER_CHANGE_COUNT_META_KEY: Final = "ledger_change_count"


def _change_count_trigger(table: str, op: str) -> str:
    """One trigger of the ledger change counter: the TS core's text, byte for byte
    (see ``changeCountTriggers`` there for why the body cannot conflict)."""
    key = f"'{_LEDGER_CHANGE_COUNT_META_KEY}'"
    return (
        f"CREATE TRIGGER IF NOT EXISTS ledger_change_count_{table}_{op.lower()} "
        f"AFTER {op} ON {table}\nBEGIN\n"
        f"  UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = {key};\n"
        f"  INSERT INTO meta (key, value) SELECT {key}, 1 "
        f"WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key = {key});\nEND;\n"
    )


async def _ensure_change_count_triggers(conn: aiosqlite.Connection) -> None:
    """Idempotent migration: the change counter's nine triggers.

    The ``jobs`` triggers only when the TS core created that table: this port
    never creates it, and the TS core adds them with the table.
    """
    async with conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'jobs'"
    ) as cur:
        has_jobs = await cur.fetchone() is not None
    tables = ("tasks", "task_events", "jobs") if has_jobs else ("tasks", "task_events")
    await conn.executescript(
        "".join(
            _change_count_trigger(t, op) for t in tables for op in ("INSERT", "UPDATE", "DELETE")
        )
    )
    await conn.commit()


# Who the task events written in the current context are recorded as:
# ``tick`` inside :meth:`Scheduler.tick`, else ``system``. Same actor
# vocabulary as the TS core (``packages/core-ts/src/task-events.ts``).
_EVENT_ACTOR: contextvars.ContextVar[str] = contextvars.ContextVar(
    "tidegap_event_actor", default="system"
)

_TERMINAL_EVENT_KINDS: Final = frozenset({"completed", "failed", "cancelled"})

#: ``transition_if(not_before=...)`` left out: the stored ``not_before`` stays.
_KEEP: Final = object()

# The statuses a compare-and-set write accepts (batch 27 KTD7): the TS core's
# ``PENDING_STATUSES`` and ``UNFINISHED_STATUSES``. The shared fixture
# ``packages/core-ts/test/fixtures/task-transition-guards.json`` holds them.
_PENDING_STATUSES: Final = ("queued", "scheduled")
_UNFINISHED_STATUSES: Final = ("queued", "scheduled", "submitted", "running")

# A plain Batch row that a killed tick left ``running`` goes back to
# ``submitted`` once its deadline plus this grace has passed (batch 27 KTD9),
# the job sweep's limit for a job's Batch row. Wall-clock time: a provider
# ends a batch whether or not this machine slept. The TS
# ``STRANDED_POLL_GRACE_MS``;
# ``packages/core-ts/test/fixtures/stranded-batch-polls.json`` holds it.
_STRANDED_POLL_GRACE: Final = timedelta(minutes=5)

# A provider-call row still ``queued`` this long after its enqueue is
# stranded: its own process waits at most one busy timeout per write and one
# forecast fetch (10 s per source). The TS ``STRANDED_QUEUED_GRACE_MS``.
_STRANDED_QUEUED_GRACE: Final = timedelta(minutes=2)

# A closure task's fail that a busy ledger refused is tried again after this
# many seconds (the TS ``REFUSED_FAIL_RETRY_MS``).
_REFUSED_FAIL_RETRY_S: Final = 30.0

# The timing columns a write computed after an await also compares with the
# read taken before it (TS ``TIMING_GUARD_COLUMNS``): during a forecast fetch
# another process can run the task now or pin it while the status stays.
_TIMING_GUARD_COLUMNS: Final = ("scheduled_for", "not_before", "deadline", "intensity_source")


#: Event kinds whose details name the task's provider and model (the TS
#: core's ``SPEC_KINDS``).
_SPEC_KINDS = frozenset({"created", "dispatched", "completed", "failed", "attempt_failed"})


def _event_details(kind: str, body_json: str | None, error: str | None) -> dict[str, Any]:
    """Event details with the TS core's keys: provider/model, first error line."""
    out: dict[str, Any] = {}
    if body_json and kind in _SPEC_KINDS:
        try:
            spec = json.loads(body_json)
        except ValueError:
            spec = None
        if isinstance(spec, dict):
            for key in ("provider", "model"):
                if isinstance(spec.get(key), str):
                    out[key] = spec[key]
    if kind == "failed" and error:
        out["error"] = error.split("\n")[0][:300]
    return out


_LSTART_MONTHS: Final = ("Jan", "Feb", "Mar", "Apr", "May", "Jun",
                         "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")


def _process_started_at(pid: int) -> str | None:
    """The start time of process ``pid`` as ``ps -o lstart=`` gives it in UTC
    and the C locale, in the TS core's form (ISO-8601, whole seconds, ``Z``).
    ``None`` when ``ps`` cannot tell (no ``ps``, no ``lstart``, no such
    process). Read-only: the answer never goes into a signal."""
    try:
        out = subprocess.run(
            ["ps", "-o", "lstart=", "-p", str(pid)],
            env={**os.environ, "TZ": "UTC", "LC_ALL": "C"},
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    parts = out.stdout.split() if out.returncode == 0 else []
    # "Wed Dec 23 10:00:00 2026", parsed by hand: strptime follows the
    # process locale, which the host application may have set.
    if len(parts) != 5 or parts[1] not in _LSTART_MONTHS:
        return None
    try:
        hour, minute, second = (int(x) for x in parts[3].split(":"))
        at = datetime(int(parts[4]), _LSTART_MONTHS.index(parts[1]) + 1, int(parts[2]),
                      hour, minute, second, tzinfo=UTC)
    except ValueError:
        return None
    return at.strftime("%Y-%m-%dT%H:%M:%S.000Z")


# This process's start time, read once per pid (a forked child reads its own).
_OWN_STARTED_AT: dict[int, str | None] = {}


def _own_process() -> dict[str, Any] | None:
    """This process as the owner of the closure rows it queues: ``{pid,
    started_at}`` (the TS ``ownProcess``), or ``None`` when its start time
    cannot be read. The time comes from ``ps``, once per process: Python
    keeps no process start time, and the import time would be later than
    the start, so a reader would take this live process for a dead one."""
    pid = os.getpid()
    if pid not in _OWN_STARTED_AT:
        _OWN_STARTED_AT[pid] = _process_started_at(pid)
    started_at = _OWN_STARTED_AT[pid]
    return {"pid": pid, "started_at": started_at} if started_at else None


def _closure_created(record: TaskRecord) -> dict[str, Any]:
    """The ``created`` event details of a closure row (the TS core's
    ``created`` of ``enqueue``): its deadline and, when this process's start
    time is known, ``owner``. The row has no body, so only this process can
    run it; a later tick reads ``owner`` to tell whether it still runs."""
    out: dict[str, Any] = {"deadline": record.deadline} if record.deadline else {}
    owner = _own_process()
    if owner is not None:
        out["owner"] = owner
    return out


# How far apart two readings of one process's start time may be (the TS
# ``START_TIME_TOLERANCE_MS``; the fixture ``closure-owner.json`` holds it).
_START_TIME_TOLERANCE: Final = timedelta(milliseconds=5_000)

# Platforms whose ``ps`` reads a start time the kernel stored at fork: a
# later one proves a reused pid (the fixture's ``stored_start_time_platforms``).
_STORED_START_TIME_PLATFORMS: Final = frozenset({"darwin"})

# The ``ps`` time one tick spends on closure owners (the TS
# ``OWNER_PS_BUDGET_MS``); past it, an owner's start time reads as unknown
# and its row stays. Each read has its own 5 s timeout.
_OWNER_PS_BUDGET_S: Final = 10.0

# The error of a closure task whose owner process ended before the task
# finished (the TS ``CLOSURE_OWNER_GONE_ERROR``).
_CLOSURE_OWNER_GONE_ERROR: Final = (
    "interrupted: the process that held this task ended before the task finished. "
    "A task queued with defer or enqueue (or schedule_task with dispatch=false) "
    "runs only in that process; queue it again to run it."
)


def _platform() -> str:
    """The reader's platform (``sys.platform``)."""
    return sys.platform


def _read_owner(details: Mapping[str, Any] | None) -> dict[str, Any] | None:
    """The ``owner`` of a ``created`` event's details when it is well formed
    (the TS ``readOwner``): a pid that is an integer above 0 and a
    ``started_at`` that parses. Else ``None``: the row is kept."""
    owner = details.get("owner") if details else None
    if not isinstance(owner, dict):
        return None
    pid, started_at = owner.get("pid"), owner.get("started_at")
    # JSON 4242.0 is the integer 4242 in Node; a bool is no pid.
    if isinstance(pid, float) and pid.is_integer():
        pid = int(pid)
    if isinstance(pid, bool) or not isinstance(pid, int) or pid < 1:
        return None
    if not isinstance(started_at, str) or _parse_iso(started_at) is None:
        return None
    return {"pid": pid, "started_at": started_at}


def _process_exists(pid: int) -> bool:
    """Signal 0 to ``pid`` (the TS ``processExists``): ``False`` only when no
    process has it (ESRCH); another user's process (EPERM) exists. A pid
    that is not above 0 is never signalled (0 and -1 address process
    groups), nor any pid on Windows, where ``os.kill`` ends the process:
    both count as existing, so nothing is failed for them."""
    if pid < 1 or _platform() == "win32":
        return True
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except (OSError, OverflowError):
        # EPERM: another user's process. OverflowError: a pid no process
        # can have, which Node's probe also counts as existing.
        return True
    return True


@dataclass
class _OwnerProbe:
    """What a reader sees of an owner pid (the TS ``OwnerProbe``): its own
    pid and start time, whether a process has the pid, its ``ps`` start."""

    pid: int
    platform: str
    own_started_at: Callable[[], str | None]
    exists: Callable[[int], bool]
    started_at: Callable[[int], str | None]


def _owner_probe() -> _OwnerProbe:
    """The probe of one tick: each pid is signalled (signal 0) and read by
    ``ps`` at most once, and ``ps`` runs only for a pid that exists and is
    not this process. Each ``ps`` read blocks (up to its own timeout): once
    the reads of this tick took ``_OWNER_PS_BUDGET_S``, the rest read as
    unknown and their rows stay, so a slow ``ps`` cannot hold the tick."""
    exists: dict[int, bool] = {}
    started: dict[int, str | None] = {}
    spent = [0.0]

    def own_started_at() -> str | None:
        own = _own_process()
        return own["started_at"] if own else None

    def probe_exists(pid: int) -> bool:
        if pid not in exists:
            exists[pid] = _process_exists(pid)
        return exists[pid]

    def probe_started_at(pid: int) -> str | None:
        if pid not in started:
            if spent[0] >= _OWNER_PS_BUDGET_S:
                return None
            began = time.monotonic()
            started[pid] = _process_started_at(pid)
            spent[0] += time.monotonic() - began
        return started[pid]

    return _OwnerProbe(os.getpid(), _platform(), own_started_at, probe_exists, probe_started_at)


def _owner_gone(owner: Mapping[str, Any], probe: _OwnerProbe) -> bool:
    """Whether the process that owns a closure row is gone, by the rules of
    the fixture ``closure-owner.json``, in order (the TS ``ownerGone``).
    ``True`` only on proof: no process has the pid, or the reader's own pid
    or (where ``ps`` reads a stored start time) another pid started later
    than the owner did. A live owner, another user's process and a start
    time that cannot be read keep the row. Reads only: no process gets a
    signal other than the probe's signal 0."""
    recorded = _parse_iso(owner["started_at"])
    if recorded is None:
        return False
    if owner["pid"] == probe.pid:
        own_raw = probe.own_started_at()
        own = _parse_iso(own_raw) if own_raw else None
        return own is not None and recorded < own - _START_TIME_TOLERANCE
    if not probe.exists(owner["pid"]):
        return True
    raw = probe.started_at(owner["pid"])
    started = _parse_iso(raw) if raw else None
    if started is None or started <= recorded + _START_TIME_TOLERANCE:
        return False
    return probe.platform in _STORED_START_TIME_PLATFORMS


async def _begin_immediate(conn: aiosqlite.Connection) -> None:
    """Open a write transaction. A transaction left open by an earlier
    write that failed (legacy implicit BEGIN, then SQLITE_BUSY) holds no
    change of ours: roll it back first instead of failing this write."""
    if conn.in_transaction:
        await conn.rollback()
    await conn.execute("BEGIN IMMEDIATE")


async def _insert_event(
    conn: aiosqlite.Connection, task_id: str, kind: str, details: dict[str, Any]
) -> None:
    """Append one task event inside the caller's open transaction."""
    await conn.execute(
        "INSERT INTO task_events (task_id, at, kind, actor, details) VALUES (?, ?, ?, ?, ?)",
        (task_id, _iso_utc(datetime.now(UTC)), kind, _EVENT_ACTOR.get(), json.dumps(details)),
    )


async def _ensure_body_json_column(conn: aiosqlite.Connection) -> None:
    """Idempotent migration: add ``body_json`` to a pre-v0.5 ``tasks`` table.

    SQLite permits ``ALTER TABLE ... ADD COLUMN`` on a non-empty table
    because the new column is nullable. ``pragma_table_info`` lets us
    skip the ALTER when the column already exists, so this runs cleanly
    on a freshly created v0.5 DB as well.
    """
    async with conn.execute("SELECT name FROM pragma_table_info('tasks')") as cur:
        rows = await cur.fetchall()
    names = {row[0] for row in rows}
    if "body_json" not in names:
        await conn.execute("ALTER TABLE tasks ADD COLUMN body_json TEXT")
        await conn.commit()


async def _ensure_estimated_carbon_column(conn: aiosqlite.Connection) -> None:
    """Idempotent migration: add ``estimated_carbon_g`` (v0.11) to a
    pre-v0.11 ``tasks`` table.

    The column records the schedule-time carbon projection for a
    provider-call task so the later :meth:`Scheduler.tick` dispatcher can
    compute the actual-vs-estimated delta on the receipt. Runs cleanly on
    a freshly created v0.11 DB (the column already exists) and backfills
    older DBs (the new nullable column ALTERs in on a non-empty table).
    """
    async with conn.execute("SELECT name FROM pragma_table_info('tasks')") as cur:
        rows = await cur.fetchall()
    names = {row[0] for row in rows}
    if "estimated_carbon_g" not in names:
        await conn.execute("ALTER TABLE tasks ADD COLUMN estimated_carbon_g REAL")
        await conn.commit()


async def _ensure_deadline_column(conn: aiosqlite.Connection) -> None:
    """Idempotent migration: add ``deadline`` (v0.12) to a pre-v0.12
    ``tasks`` table.

    Records the normalized ISO deadline captured at enqueue so
    dispatch-time decisions (Batch API eligibility) can be made against
    the real deadline instead of the ``scheduled_for`` proxy. The column
    name matches the TS port's SQLite schema exactly — the DB file is
    shared cross-language.
    """
    async with conn.execute("SELECT name FROM pragma_table_info('tasks')") as cur:
        rows = await cur.fetchall()
    names = {row[0] for row in rows}
    if "deadline" not in names:
        try:
            await conn.execute("ALTER TABLE tasks ADD COLUMN deadline TEXT")
        except aiosqlite.OperationalError as err:
            # Another process migrated between our pragma check and the
            # ALTER (check-then-ALTER is TOCTOU-racy on a shared DB). The
            # column exists either way.
            if "duplicate column name" not in str(err).lower():
                raise
        await conn.commit()


async def _ensure_batch_id_column(conn: aiosqlite.Connection) -> None:
    """Idempotent migration: add ``batch_id`` (v0.12) to a pre-v0.12
    ``tasks`` table.

    Records the provider batch id when a task is routed through the Batch
    API (status ``submitted``). The column name matches the TS port's
    SQLite schema exactly — the DB file is shared cross-language.
    """
    async with conn.execute("SELECT name FROM pragma_table_info('tasks')") as cur:
        rows = await cur.fetchall()
    names = {row[0] for row in rows}
    if "batch_id" not in names:
        try:
            await conn.execute("ALTER TABLE tasks ADD COLUMN batch_id TEXT")
        except aiosqlite.OperationalError as err:
            if "duplicate column name" not in str(err).lower():
                raise
        await conn.commit()


async def _ensure_routing_decision_column(conn: aiosqlite.Connection) -> None:
    """Idempotent migration: add ``routing_decision`` (ROADMAP item 1) to a
    pre-routing ``tasks`` table.

    Stores the scored cross-provider routing decision (camelCase JSON,
    byte-identical to the TS port) persisted at schedule time and folded
    into the receipt at completion. The column name matches the TS port's
    SQLite schema exactly — the DB file is shared cross-language.
    """
    async with conn.execute("SELECT name FROM pragma_table_info('tasks')") as cur:
        rows = await cur.fetchall()
    names = {row[0] for row in rows}
    if "routing_decision" not in names:
        try:
            await conn.execute("ALTER TABLE tasks ADD COLUMN routing_decision TEXT")
        except aiosqlite.OperationalError as err:
            if "duplicate column name" not in str(err).lower():
                raise
        await conn.commit()


#: v0.17 task-visibility columns, added in this order. Names match the TS
#: port's schema exactly — the DB file is shared cross-language.
_VISIBILITY_COLUMNS: Final[tuple[str, ...]] = (
    "title",
    "origin_host",
    "origin_cwd",
    "parent_task_id",
    "deadline_kind",
    "quota_provider",
    # ui v2: series membership, repeat rule, Claude Code session, pinned
    # earliest start. Stored only: this port neither rolls a series nor
    # sends reply history, and its upsert never writes these columns, so
    # values a TS host wrote survive a Python status change.
    "series_id",
    "repeat",
    "origin_session_id",
    "not_before",
    # Floating recurring jobs: the job a row is a run of. This port never
    # materializes, sweeps or runs jobs and never writes the TS-only
    # ``jobs`` table; its upsert leaves the column alone. Its tick holds
    # every pending row that has one for the Node daemon and reports it.
    "job_id",
)


async def _add_text_column(conn: aiosqlite.Connection, table: str, name: str) -> bool:
    """Add a ``TEXT`` column; ``False`` when another process added it first."""
    try:
        await conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} TEXT")
    except aiosqlite.OperationalError as err:
        if "duplicate column name" not in str(err).lower():
            raise
        return False
    return True


async def _ensure_task_visibility_columns(conn: aiosqlite.Connection) -> None:
    """Idempotent migration: add the v0.17 task-visibility and ui v2 columns.

    Adds ``title``, ``origin_host``, ``origin_cwd``, ``parent_task_id``,
    ``deadline_kind``, ``quota_provider``, the ui v2 ``series_id``,
    ``repeat``, ``origin_session_id``, ``not_before`` and ``job_id``, ``read_at``
    and ``title_source`` (no index, no backfill: a row an older core wrote
    keeps NULL), and ``jobs.title_source`` when the TS core created ``jobs``
    (this port never writes that table; the column keeps both schemas equal),
    then the ``tasks_parent_idx``, ``tasks_series_idx``, ``tasks_job_idx``,
    ``tasks_session_notice_idx``, ``tasks_status_read_idx``,
    ``tasks_status_completed_idx``, ``tasks_job_status_idx`` and
    ``tasks_job_completed_idx`` indexes.
    When THIS call adds ``read_at`` it also
    backfills ``read_at = completed_at`` on finished rows, so tasks that
    finished before read markers existed do not flood the inbox. Mirrors
    the TS ``ensureColumns``; whichever process migrates first backfills.
    """
    async with conn.execute("SELECT name FROM pragma_table_info('tasks')") as cur:
        rows = await cur.fetchall()
    names = {row[0] for row in rows}

    async def add(name: str) -> bool:
        return name not in names and await _add_text_column(conn, "tasks", name)

    for name in _VISIBILITY_COLUMNS:
        await add(name)
    if await add("read_at"):
        await conn.execute(
            "UPDATE tasks SET read_at = COALESCE(completed_at, enqueued_at) "
            "WHERE status IN ('completed', 'failed') AND read_at IS NULL"
        )
    # Last, as in the TS ``ensureColumns`` (after ``job_id``).
    await add("title_source")
    async with conn.execute("SELECT name FROM pragma_table_info('jobs')") as cur:
        job_columns = {row[0] for row in await cur.fetchall()}
    if job_columns and "title_source" not in job_columns:
        await _add_text_column(conn, "jobs", "title_source")
    await conn.execute(
        "CREATE INDEX IF NOT EXISTS tasks_parent_idx ON tasks(parent_task_id)"
    )
    await conn.execute("CREATE INDEX IF NOT EXISTS tasks_series_idx ON tasks(series_id)")
    await conn.execute("CREATE INDEX IF NOT EXISTS tasks_job_idx ON tasks(job_id)")
    # The index of the TS session-notice query (``listSessionNotices``); this
    # port has no such query, the index keeps the two schemas equal.
    await conn.execute(
        "CREATE INDEX IF NOT EXISTS tasks_session_notice_idx "
        "ON tasks(origin_session_id, completed_at)"
    )
    await conn.execute(
        "CREATE INDEX IF NOT EXISTS tasks_status_read_idx ON tasks(status, read_at)"
    )
    await conn.execute(
        "CREATE INDEX IF NOT EXISTS tasks_status_completed_idx ON tasks(status, completed_at)"
    )
    await conn.execute(
        "CREATE INDEX IF NOT EXISTS tasks_job_status_idx ON tasks(job_id, status)"
    )
    # The index of the TS job pane's pages of finished runs (``listJobRuns``);
    # this port has no such query, the index keeps the two schemas equal.
    await conn.execute(
        "CREATE INDEX IF NOT EXISTS tasks_job_completed_idx "
        "ON tasks(job_id, completed_at, task_id)"
    )
    await conn.commit()


class _TaskStore:
    """Optional SQLite-backed durable queue.

    Stores task lifecycle and carbon receipts. Uses the same schema as
    the TS port's ``TaskStore`` (``packages/core-ts/src/storage/
    sqlite.ts``), so both language cores can share one ``queue.db``.

    Concurrency: writes are serialized through an :class:`asyncio.Lock`
    so a single connection is enough; for cross-process concurrency the
    store enables SQLite's WAL journal on first connect (v0.11) so a
    second TaskStore (e.g. ``tidegap tick`` daemon + interactive ``tidegap-mcp``)
    can hold a separate handle, and sets ``busy_timeout = 5000`` so a
    colliding writer queues for up to 5s instead of throwing
    ``SQLITE_BUSY`` immediately.
    """

    def __init__(self, db_path: str) -> None:
        self._db_path = db_path
        self._conn: aiosqlite.Connection | None = None
        self._opened_by_with = False
        self._lock = asyncio.Lock()

    async def connect(self) -> None:
        if self._conn is not None:
            return
        # A fresh home has no ~/.tidegap until `tidegap install`: create the
        # ledger's directory (0700) so the first open works. exist_ok leaves
        # an existing directory as it is. Mirrors the TS store.
        if self._db_path != ":memory:":
            parent = os.path.dirname(self._db_path)
            if parent:
                os.makedirs(parent, mode=0o700, exist_ok=True)
        conn = await aiosqlite.connect(self._db_path)
        try:
            # v0.11: WAL on disk-backed stores so cross-process writers
            # don't trip SQLITE_BUSY. The pragma is persistent; running on
            # every open is cheap (~µs) and idempotent. In-memory stores
            # (``:memory:``) intentionally skip — WAL on ephemeral DBs adds
            # no value.
            if self._db_path != ":memory:":
                try:
                    # busy_timeout makes a colliding writer queue for up to
                    # 5s instead of raising SQLITE_BUSY immediately —
                    # essential when a cron `tidegap tick` and an interactive
                    # process write the same file. Per-connection, so it is
                    # set on every open (v0.12, mirrors the TS store), and
                    # first, so the switch of a new file to WAL waits too.
                    await conn.execute("PRAGMA busy_timeout = 5000")
                    await conn.execute("PRAGMA journal_mode = WAL")
                    await conn.execute("PRAGMA synchronous = NORMAL")
                except Exception:
                    # Some FS-level configurations refuse WAL; the store
                    # still works, just back to default DELETE journaling.
                    pass
            # A write to a table with triggers keeps a statement journal inside
            # a transaction; on disk it costs a temp file per statement.
            await conn.execute("PRAGMA temp_store = MEMORY")
            await conn.executescript(_SCHEMA)
            await conn.commit()
            await _ensure_body_json_column(conn)
            await _ensure_estimated_carbon_column(conn)
            await _ensure_deadline_column(conn)
            await _ensure_batch_id_column(conn)
            await _ensure_routing_decision_column(conn)
            await _ensure_task_visibility_columns(conn)
            await _ensure_change_count_triggers(conn)
        except BaseException:
            # A failed setup step (corrupt or locked file, bad migration,
            # cancellation) must not leave the handle and its worker thread
            # open. A close error must not hide the original one.
            with contextlib.suppress(Exception):
                await conn.close()
            raise
        self._conn = conn
        # The ledger stores prompts (redacted only at terminal
        # transitions) next to a 0600 signing key — keep the DB and its
        # WAL side-files out of reach of other local users. Best-effort:
        # never fail open over a chmod error (exotic FS, Windows).
        if self._db_path != ":memory:":
            parent = os.path.dirname(self._db_path)
            if parent:
                with contextlib.suppress(OSError):
                    os.chmod(parent, 0o700)
            for suffix in ("", "-wal", "-shm"):
                p = self._db_path + suffix
                with contextlib.suppress(OSError):
                    if os.path.exists(p):
                        os.chmod(p, 0o600)

    async def close(self) -> None:
        if self._conn is not None:
            await self._conn.close()
            self._conn = None

    async def __aenter__(self) -> _TaskStore:
        # Close on exit only a handle this block opened, never one the
        # caller connected before.
        self._opened_by_with = self._conn is None
        await self.connect()
        return self

    async def __aexit__(self, *_exc: object) -> None:
        if self._opened_by_with:
            await self.close()

    def _require(self) -> aiosqlite.Connection:
        if self._conn is None:
            raise RuntimeError("TaskStore is not connected; call connect() first")
        return self._conn

    async def mark_read(self, task_id: str, at: datetime | None = None) -> bool:
        """Mark a finished task read. Mirrors the TS ``TaskStore.markRead``.

        Returns ``True`` iff this call set the marker. Unfinished tasks and
        tasks that are already read are left alone.
        """
        conn = self._require()
        iso = _iso_utc(at or datetime.now(UTC))
        async with self._lock:
            cur = await conn.execute(
                "UPDATE tasks SET read_at = ? "
                "WHERE task_id = ? AND read_at IS NULL "
                "AND status IN ('completed', 'failed')",
                (iso, task_id),
            )
            rowcount = cur.rowcount
            await cur.close()
            await conn.commit()
        return rowcount == 1

    async def upsert(self, record: TaskRecord) -> None:
        """Insert or update a row. A move into a terminal status also writes
        its task event (``completed`` / ``failed`` / ``cancelled``) in the
        same transaction, so another process cannot write in between.

        The scheduler does not call it: a new row goes in through
        :meth:`insert_if_absent`, and every write to an existing row through
        :meth:`transition_if`. Tests and tools seed rows with it."""
        conn = self._require()
        async with self._lock:
            await _begin_immediate(conn)
            try:
                await self._upsert_in_tx(conn, record)
                await conn.commit()
            except BaseException:
                await conn.rollback()
                raise

    async def _upsert_in_tx(self, conn: aiosqlite.Connection, record: TaskRecord) -> None:
        prev_status = await self._status_in_tx(conn, record.task_id)
        await conn.execute(
            """
            INSERT INTO tasks (
                task_id, status, enqueued_at, scheduled_for, completed_at,
                region, carbon_budget_g, result_json, error, receipt_json,
                intensity_source, body_json, estimated_carbon_g, deadline,
                batch_id, routing_decision, title, origin_host, origin_cwd,
                parent_task_id, deadline_kind, quota_provider, title_source
            ) VALUES (
                :task_id, :status, :enqueued_at, :scheduled_for, :completed_at,
                :region, :carbon_budget_g, :result_json, :error, :receipt_json,
                :intensity_source, :body_json, :estimated_carbon_g, :deadline,
                :batch_id, :routing_decision, :title, :origin_host, :origin_cwd,
                :parent_task_id, :deadline_kind, :quota_provider, :title_source
            )
            ON CONFLICT(task_id) DO UPDATE SET
                status            = excluded.status,
                scheduled_for     = excluded.scheduled_for,
                completed_at      = excluded.completed_at,
                region            = excluded.region,
                carbon_budget_g   = excluded.carbon_budget_g,
                result_json       = excluded.result_json,
                error             = excluded.error,
                receipt_json      = excluded.receipt_json,
                intensity_source  = excluded.intensity_source,
                body_json         = excluded.body_json,
                estimated_carbon_g = excluded.estimated_carbon_g,
                deadline          = excluded.deadline,
                batch_id          = excluded.batch_id,
                routing_decision  = excluded.routing_decision,
                deadline_kind     = COALESCE(excluded.deadline_kind, tasks.deadline_kind),
                quota_provider    = CASE
                    WHEN excluded.deadline_kind = 'absolute' THEN NULL
                    ELSE COALESCE(excluded.quota_provider, tasks.quota_provider)
                END
            """,
            _column_values(record),
        )
        await self._terminal_event_in_tx(conn, record, prev_status)

    @staticmethod
    async def _status_in_tx(conn: aiosqlite.Connection, task_id: str) -> str | None:
        async with conn.execute("SELECT status FROM tasks WHERE task_id = ?", (task_id,)) as cur:
            row = await cur.fetchone()
        return row[0] if row else None

    @staticmethod
    async def _terminal_event_in_tx(
        conn: aiosqlite.Connection, record: TaskRecord, prev_status: str | None
    ) -> None:
        """A move into a terminal status writes its task event in the same transaction."""
        if record.status in _TERMINAL_EVENT_KINDS and prev_status != record.status:
            await _insert_event(
                conn,
                record.task_id,
                record.status,
                _event_details(record.status, record.body_json, record.error),
            )

    async def transition_if(
        self,
        record: TaskRecord,
        expected: Sequence[str],
        unchanged_since: Mapping[str, Any] | None = None,
        *,
        insert_if_absent: bool = False,
        created: Mapping[str, Any] | None = None,
        not_before: str | object | None = _KEEP,
        event: tuple[str, Mapping[str, Any]] | None = None,
    ) -> bool:
        """Compare-and-set write (batch 27 KTD6): store the columns
        :meth:`upsert` updates, but only while the row's status is one of
        ``expected``. Returns ``False``, writing nothing, when another
        process moved the row on meanwhile. Mirrors the TS
        ``TaskStore.transitionIf``.

        ``unchanged_since`` (from :meth:`timing_of`, read before an await)
        also requires the timing columns to equal that read (``IS``, so NULL
        matches NULL). A hit that moves the row into a terminal status
        writes its task event in the same transaction.

        ``insert_if_absent`` inserts the row when the ledger has none. Only
        a closure task asks for it: its row belongs to this process, and the
        insert that :meth:`Scheduler.enqueue` starts in the background may
        not have landed yet. ``created``: the details of the ``created``
        event such an insert writes, as :meth:`insert_if_absent` does.

        ``not_before`` also writes that column (the record holds none); left
        out, the stored value stays. ``event`` (a kind and its details) is
        the task event a hit writes instead of the implied terminal one.
        """
        if not expected:
            return False
        conn = self._require()
        params = _column_values(record)
        not_before_sql = ""
        if not_before is not _KEEP:
            not_before_sql = ", not_before = :not_before"
            params["not_before"] = not_before
        statuses = ", ".join(f":expected_{i}" for i in range(len(expected)))
        params.update({f"expected_{i}": status for i, status in enumerate(expected)})
        guard = ""
        if unchanged_since is not None:
            guard = "".join(f" AND {col} IS :was_{col}" for col in _TIMING_GUARD_COLUMNS)
            params.update({f"was_{col}": unchanged_since.get(col) for col in _TIMING_GUARD_COLUMNS})
        async with self._lock:
            await _begin_immediate(conn)
            try:
                prev_status = await self._status_in_tx(conn, record.task_id)
                if prev_status is None:
                    hit = insert_if_absent
                    if hit:
                        await self._upsert_in_tx(conn, record)
                        if created is not None:
                            await _insert_event(conn, record.task_id, "created", dict(created))
                else:
                    cur = await conn.execute(
                        f"""
                        UPDATE tasks SET
                            status             = :status,
                            scheduled_for      = :scheduled_for,
                            completed_at       = :completed_at,
                            region             = :region,
                            carbon_budget_g    = :carbon_budget_g,
                            result_json        = :result_json,
                            error              = :error,
                            receipt_json       = :receipt_json,
                            intensity_source   = :intensity_source,
                            body_json          = :body_json,
                            estimated_carbon_g = :estimated_carbon_g,
                            deadline           = :deadline,
                            batch_id           = :batch_id,
                            routing_decision   = :routing_decision,
                            deadline_kind      = COALESCE(:deadline_kind, deadline_kind),
                            quota_provider     = CASE
                                -- A quota_reset series keeps its label on a
                                -- moved (absolute) occurrence, as in the TS
                                -- transitionIf. This core never writes repeat.
                                WHEN :deadline_kind = 'absolute'
                                    AND COALESCE(repeat, 'none') <> 'quota_reset'
                                    THEN NULL
                                ELSE COALESCE(:quota_provider, quota_provider)
                            END{not_before_sql}
                        WHERE task_id = :task_id AND status IN ({statuses}){guard}
                        """,
                        params,
                    )
                    hit = cur.rowcount == 1
                    await cur.close()
                    if hit and event is not None:
                        await _insert_event(conn, record.task_id, event[0], dict(event[1]))
                    elif hit:
                        await self._terminal_event_in_tx(conn, record, prev_status)
                await conn.commit()
            except BaseException:
                await conn.rollback()
                raise
        return hit

    async def events_of(self, task_id: str) -> list[dict[str, Any]]:
        """The task's events, oldest first, as ``{"kind", "details"}``."""
        conn = self._require()
        async with conn.execute(
            "SELECT kind, details FROM task_events WHERE task_id = ? ORDER BY id", (task_id,)
        ) as cur:
            rows = await cur.fetchall()
        out: list[dict[str, Any]] = []
        for kind, raw in rows:
            try:
                details = json.loads(raw) if raw else {}
            except ValueError:
                details = {}
            out.append({"kind": kind, "details": details if isinstance(details, dict) else {}})
        return out

    async def set_dispatched_limits(self, task_id: str, limits: Mapping[str, Any]) -> None:
        """Replace the ``limits`` of the task's newest ``dispatched`` event:
        a routing fallback runs another provider than the one the claim
        recorded."""
        conn = self._require()
        async with self._lock:
            await _begin_immediate(conn)
            try:
                async with conn.execute(
                    "SELECT id, details FROM task_events WHERE task_id = ? AND kind = 'dispatched' "
                    "ORDER BY id DESC LIMIT 1",
                    (task_id,),
                ) as cur:
                    row = await cur.fetchone()
                if row is not None:
                    details = json.loads(row[1]) if row[1] else {}
                    details["limits"] = dict(limits)
                    await conn.execute(
                        "UPDATE task_events SET details = ? WHERE id = ?", (json.dumps(details), row[0])
                    )
                await conn.commit()
            except BaseException:
                await conn.rollback()
                raise

    async def insert_if_absent(
        self, record: TaskRecord, created: Mapping[str, Any] | None = None
    ) -> bool:
        """Insert ``record`` unless the ledger already has the row; ``True``
        only for the inserter (the TS ``insertIfAbsent``). ``created``: the
        details of a ``created`` event the insert writes in its transaction."""
        conn = self._require()
        async with self._lock:
            await _begin_immediate(conn)
            try:
                inserted = await self._status_in_tx(conn, record.task_id) is None
                if inserted:
                    await self._upsert_in_tx(conn, record)
                    if created is not None:
                        await _insert_event(conn, record.task_id, "created", dict(created))
                await conn.commit()
            except BaseException:
                await conn.rollback()
                raise
        return inserted

    async def timing_of(self, task_id: str) -> dict[str, Any] | None:
        """The row's timing columns, for ``transition_if(..., unchanged_since)``."""
        conn = self._require()
        async with conn.execute(
            f"SELECT {', '.join(_TIMING_GUARD_COLUMNS)} FROM tasks WHERE task_id = ?",
            (task_id,),
        ) as cur:
            row = await cur.fetchone()
        return dict(zip(_TIMING_GUARD_COLUMNS, row, strict=True)) if row else None

    async def load(self, task_id: str) -> TaskRecord | None:
        conn = self._require()
        async with conn.execute(
            "SELECT * FROM tasks WHERE task_id = ?", (task_id,)
        ) as cur:
            cur.row_factory = aiosqlite.Row  # type: ignore[assignment]
            row = await cur.fetchone()
        if row is None:
            return None
        return _row_to_record(row)

    async def list_all(self) -> list[TaskRecord]:
        conn = self._require()
        async with conn.execute(
            "SELECT * FROM tasks ORDER BY enqueued_at ASC"
        ) as cur:
            cur.row_factory = aiosqlite.Row  # type: ignore[assignment]
            rows = await cur.fetchall()
        return [_row_to_record(row) for row in rows]

    async def pending_rows(self) -> tuple[list[TaskRecord], dict[str, dict[str, Any]]]:
        """The ``queued`` and ``scheduled`` rows and the ``running`` rows with
        no body (a closure row whose owner may be gone), in one read on the
        status index. With them, for each row with no body: its ``job_id``
        and its timing columns as read (the guard of a fail)."""
        conn = self._require()
        async with conn.execute(
            "SELECT * FROM tasks WHERE status IN ('queued', 'scheduled', 'running') "
            "AND (status <> 'running' OR body_json IS NULL) ORDER BY enqueued_at ASC"
        ) as cur:
            cur.row_factory = aiosqlite.Row  # type: ignore[assignment]
            rows = await cur.fetchall()
        closures = {
            row["task_id"]: {col: row[col] for col in ("job_id", *_TIMING_GUARD_COLUMNS)}
            for row in rows
            if row["body_json"] is None
        }
        return [_row_to_record(row) for row in rows], closures

    async def list_by_status(self, status: str) -> list[TaskRecord]:
        """Return all records whose ``status`` matches the argument."""
        conn = self._require()
        async with conn.execute(
            "SELECT * FROM tasks WHERE status = ? ORDER BY enqueued_at ASC", (status,)
        ) as cur:
            cur.row_factory = aiosqlite.Row  # type: ignore[assignment]
            rows = await cur.fetchall()
        return [_row_to_record(row) for row in rows]

    async def future_not_before_ids(self, now: datetime) -> set[str]:
        """Ids of ``scheduled`` rows whose stored ``not_before`` is after ``now``.

        The TS port writes ``not_before`` ("Later", a usage-limit deferral,
        a pinned day). This port does not plan around it; the tick only
        refuses to run such a row early (coherence KTD7). A ledger without
        the column yields none.
        """
        conn = self._require()
        try:
            async with conn.execute(
                "SELECT task_id, not_before FROM tasks "
                "WHERE status = 'scheduled' AND not_before IS NOT NULL"
            ) as cur:
                rows = await cur.fetchall()
        except aiosqlite.OperationalError as err:
            # Only a ledger without the column holds nothing back; a locked
            # or busy read is raised so the tick skips every scheduled row.
            if "no such column" in str(err):
                return set()
            raise
        return {task_id for task_id, raw in rows if isinstance(raw, str) and _pinned_after(raw, now)}

    async def running_batch_rows(self) -> list[TaskRecord]:
        """Plain ``running`` rows that have a batch id: the rows the stranded
        Batch poll step may free. A job run (``job_id`` set) is never listed:
        the Node job sweep frees those."""
        conn = self._require()
        async with conn.execute(
            "SELECT * FROM tasks WHERE status = 'running' AND batch_id IS NOT NULL "
            "AND job_id IS NULL ORDER BY enqueued_at ASC"
        ) as cur:
            cur.row_factory = aiosqlite.Row  # type: ignore[assignment]
            rows = await cur.fetchall()
        return [_row_to_record(row) for row in rows]

    async def pending_job_row_ids(self) -> set[str]:
        """Ids of job runs not started yet: rows with a ``job_id`` and status
        ``queued``, ``scheduled`` or ``submitted``.

        Only the Node daemon runs jobs (it applies their caps and tools), so
        the tick holds these rows. A ``running`` row is a Node ticker's.
        """
        conn = self._require()
        async with conn.execute(
            "SELECT task_id FROM tasks WHERE job_id IS NOT NULL "
            "AND status IN ('queued', 'scheduled', 'submitted')"
        ) as cur:
            rows = await cur.fetchall()
        return {row[0] for row in rows}

    async def active_job_count(self) -> int:
        """``active`` rows in the TS-only ``jobs`` table, 0 without the table.

        Read only: this port never creates the table.
        """
        conn = self._require()
        try:
            async with conn.execute(
                "SELECT COUNT(*) FROM jobs WHERE status = 'active'"
            ) as cur:
                row = await cur.fetchone()
        except aiosqlite.OperationalError as err:
            if "no such table" in str(err):
                return 0
            raise
        return int(row[0]) if row else 0

    async def get_meta(self, key: str) -> str | None:
        """One ledger-wide ``meta`` value (e.g. ``last_tick_at``), or None."""
        conn = self._require()
        async with conn.execute("SELECT value FROM meta WHERE key = ?", (key,)) as cur:
            row = await cur.fetchone()
        return row[0] if row else None

    async def job_id_of(self, task_id: str) -> str | None:
        """The ``job_id`` of a row, or None (no such row, or not a job run)."""
        conn = self._require()
        async with conn.execute(
            "SELECT job_id FROM tasks WHERE task_id = ?", (task_id,)
        ) as cur:
            row = await cur.fetchone()
        return row[0] if row else None

    async def claim_scheduled(
        self,
        task_id: str,
        *,
        limits: Callable[[str | None], dict[str, Any]] | None = None,
        ready: Callable[[TaskRecord, str | None], bool] | None = None,
        into: TaskRecord | None = None,
    ) -> bool:
        """Atomically claim a scheduled task for dispatch.

        Returns ``True`` iff this caller is the one that transitioned the
        row from ``scheduled`` to ``running``. Concurrent callers all see
        ``False`` after one wins. This is the concurrency-safe primitive
        backing :meth:`Scheduler.tick`. A job run (``job_id`` set) is never
        claimed: only the Node daemon runs jobs, and a Node sweep can insert
        one after the tick read its held set. ``limits`` maps the claimed
        row's body to the ``limits`` details of its ``dispatched`` event (a
        synchronous run; a Batch submit records none).

        The row is read inside the claim's write transaction (the TS tick's
        ``reloadClaimed``). ``ready`` gets that row and its stored
        ``not_before``; when it says no (the row was postponed or moved since
        the caller read it), nothing is written. The row read is copied into
        ``into`` (on a win as ``running``), so the cache holds what the
        ledger holds and no later write puts the caller's stale timing back.
        """
        conn = self._require()
        async with self._lock:
            await _begin_immediate(conn)
            try:
                async with conn.execute("SELECT * FROM tasks WHERE task_id = ?", (task_id,)) as sel:
                    sel.row_factory = aiosqlite.Row  # type: ignore[assignment]
                    row = await sel.fetchone()
                fresh = _row_to_record(row) if row is not None else None
                rowcount = 0
                if fresh is not None and (ready is None or ready(fresh, row["not_before"])):
                    cur = await conn.execute(
                        "UPDATE tasks SET status = 'running' "
                        "WHERE task_id = ? AND status = 'scheduled' AND job_id IS NULL",
                        (task_id,),
                    )
                    rowcount = cur.rowcount
                    await cur.close()
                if fresh is not None and rowcount == 1:
                    # The claim is the dispatch: record it in the same commit.
                    body_json = fresh.body_json
                    details = _event_details("dispatched", body_json, None)
                    if limits is not None:
                        details["limits"] = limits(body_json)
                    await _insert_event(conn, task_id, "dispatched", details)
                await conn.commit()
            except BaseException:
                await conn.rollback()
                raise
        won = fresh is not None and rowcount == 1
        if into is not None and fresh is not None:
            if won:
                fresh.status = "running"
            _copy_fields(into, fresh)
        return won

    async def claim_submitted(self, task_id: str) -> bool:
        """Atomically claim a submitted task for batch polling.

        Returns ``True`` iff this caller transitioned the row from
        ``submitted`` to ``running``. Two ticks racing on the same DB
        cannot both complete the same batch. Mirrors
        :meth:`claim_scheduled` for the polling side of the Batch API
        path (v0.12), and like it never claims a job run.
        """
        conn = self._require()
        async with self._lock:
            cur = await conn.execute(
                "UPDATE tasks SET status = 'running' "
                "WHERE task_id = ? AND status = 'submitted' AND job_id IS NULL",
                (task_id,),
            )
            rowcount = cur.rowcount
            await cur.close()
            await conn.commit()
        return rowcount == 1

    async def record_budget_alert(
        self,
        window_kind: str,
        window_start: str,
        threshold_g: float,
        actual_g: float,
        task_id: str | None,
        alerted_at: str,
    ) -> bool:
        """Record a carbon-budget alert marker (ROADMAP item 4).

        Returns ``True`` iff THIS call inserted the row. The composite
        PRIMARY KEY makes the write idempotent: a second call for the same
        window+threshold conflicts and changes 0 rows, so exactly one caller
        — the first crosser, in this process or any other pointed at the same
        DB file — gets ``True`` and fires the alert. This is the
        multi-process double-fire guard (mirrors the row-level dispatch
        claim).
        """
        conn = self._require()
        async with self._lock:
            cur = await conn.execute(
                "INSERT INTO carbon_budget_alerts ("
                "  window_kind, window_start, threshold_g, actual_g, "
                "  task_id, alerted_at"
                ") VALUES (?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(window_kind, window_start, threshold_g) "
                "DO NOTHING",
                (window_kind, window_start, threshold_g, actual_g, task_id, alerted_at),
            )
            rowcount = cur.rowcount
            await cur.close()
            await conn.commit()
        return rowcount == 1

    async def has_budget_alert(
        self, window_kind: str, window_start: str, threshold_g: float,
    ) -> bool:
        """True if an alert has already fired for this (window, threshold)."""
        conn = self._require()
        async with conn.execute(
            "SELECT 1 FROM carbon_budget_alerts "
            "WHERE window_kind = ? AND window_start = ? AND threshold_g = ? "
            "LIMIT 1",
            (window_kind, window_start, threshold_g),
        ) as cur:
            row = await cur.fetchone()
        return row is not None

    def exists_sync(self, task_id: str) -> bool:
        """Synchronous existence probe for the duplicate-id guard.

        :meth:`Scheduler.enqueue` is a synchronous API, so it cannot
        ``await`` the aiosqlite connection; a short-lived stdlib
        :mod:`sqlite3` connection answers "does this ledger row exist?"
        with a point read instead. Returns ``False`` for in-memory
        stores (a ``:memory:`` DB is private to its connection — the
        in-memory map already covers same-process id reuse, and there is
        no cross-process ledger to protect). Best-effort: an unreadable
        file also returns ``False`` rather than failing the enqueue.
        """
        if self._conn is None or self._db_path == ":memory:":
            return False
        try:
            with contextlib.closing(
                sqlite3.connect(self._db_path, timeout=5.0)
            ) as conn:
                cur = conn.execute(
                    "SELECT 1 FROM tasks WHERE task_id = ? LIMIT 1", (task_id,)
                )
                return cur.fetchone() is not None
        except sqlite3.Error:
            return False


def _is_ledger_busy(err: BaseException) -> bool:
    """True when SQLite refused a write because another process held the
    ledger's write lock past the busy timeout (the TS ``isLedgerBusy``)."""
    if not isinstance(err, sqlite3.OperationalError):
        return False
    code = getattr(err, "sqlite_errorcode", None)
    if isinstance(code, int):
        return code & 0xFF == sqlite3.SQLITE_BUSY
    return "database is locked" in str(err)


def _copy_fields(target: TaskRecord, source: TaskRecord) -> None:
    """Overwrite ``target`` in place with ``source``'s fields, so every
    holder of the cached object sees the change."""
    for field in fields(source):
        setattr(target, field.name, getattr(source, field.name))


def _column_values(record: TaskRecord) -> dict[str, Any]:
    """The ``tasks`` columns a write stores for ``record``, by column name.

    The identity columns (``enqueued_at``, ``title``, ``title_source``,
    ``origin_*``, ``parent_task_id``) are written by the insert only; no update names
    them. ``read_at`` is never written here, so a mark set by another process
    survives. Mirrors the TS store.
    """
    return {
        "task_id": record.task_id,
        "status": record.status,
        "enqueued_at": record.enqueued_at,
        "scheduled_for": record.scheduled_for,
        "completed_at": record.completed_at,
        "region": record.region,
        "carbon_budget_g": record.carbon_budget_g,
        "result_json": _json_dump_safe(record.result),
        "error": record.error,
        "receipt_json": json.dumps(record.receipt.to_dict()) if record.receipt else None,
        "intensity_source": record.intensity_source,
        "body_json": record.body_json,
        "estimated_carbon_g": record.estimated_carbon_g_co2,
        "deadline": record.deadline,
        "batch_id": record.batch_id,
        "routing_decision": json.dumps(record.routing_decision)
        if record.routing_decision is not None
        else None,
        "title": record.title,
        "origin_host": record.origin_host,
        "origin_cwd": record.origin_cwd,
        "parent_task_id": record.parent_task_id,
        "deadline_kind": record.deadline_kind,
        "quota_provider": record.quota_provider,
        "title_source": record.title_source,
    }


def _row_to_record(row: Any) -> TaskRecord:
    """Convert a SQLite row into a :class:`TaskRecord`.

    Handles the receipt JSON blob and tolerates ``body_json`` being
    absent on pre-v0.5 DBs (the migration backfills the column but a
    very early row could still be ``NULL``).
    """
    receipt_json = row["receipt_json"]
    # Either rendering: Python rows are snake_case, Node rows camelCase.
    receipt = CarbonReceipt.from_dict(json.loads(receipt_json)) if receipt_json else None
    result = json.loads(row["result_json"]) if row["result_json"] else None
    # `body_json` is read defensively: SQLite columns added by a pre-v0.5
    # migration default to NULL, and a freshly-written row may not have
    # touched the column either.
    try:
        body_json = row["body_json"]
    except (IndexError, KeyError):
        body_json = None
    # `estimated_carbon_g` is read defensively too — a row written before
    # the v0.11 migration backfilled the column may still be NULL.
    try:
        estimated_carbon_g = row["estimated_carbon_g"]
    except (IndexError, KeyError):
        estimated_carbon_g = None
    # `deadline` (v0.12) is read defensively for the same reason.
    try:
        deadline = row["deadline"]
    except (IndexError, KeyError):
        deadline = None
    # `batch_id` (v0.12) is read defensively too — the column may be
    # absent on a pre-v0.12 DB row, or written by the TS port's schema
    # (same column name, shared queue.db).
    try:
        batch_id = row["batch_id"]
    except (IndexError, KeyError):
        batch_id = None
    # `routing_decision` (ROADMAP item 1) is read defensively too — the
    # column may be absent on a pre-routing DB row.
    try:
        routing_raw = row["routing_decision"]
    except (IndexError, KeyError):
        routing_raw = None
    routing_decision = json.loads(routing_raw) if routing_raw else None
    # v0.17 task-visibility columns, read defensively (absent before the
    # migration ran on this connection's schema).
    visibility: dict[str, Any] = {}
    for column in (*_VISIBILITY_COLUMNS, "read_at", "title_source"):
        try:
            visibility[column] = row[column]
        except (IndexError, KeyError):
            visibility[column] = None
    deadline_kind = (
        "quota_reset" if visibility["deadline_kind"] == "quota_reset" else "absolute"
    )
    return TaskRecord(
        task_id=row["task_id"],
        status=row["status"],
        enqueued_at=row["enqueued_at"],
        region=row["region"],
        scheduled_for=row["scheduled_for"],
        completed_at=row["completed_at"],
        carbon_budget_g=row["carbon_budget_g"],
        result=result,
        error=row["error"],
        receipt=receipt,
        intensity_source=row["intensity_source"],
        body_json=body_json,
        estimated_carbon_g_co2=estimated_carbon_g,
        deadline=deadline,
        batch_id=batch_id,
        routing_decision=routing_decision,
        title=visibility["title"],
        origin_host=visibility["origin_host"],
        origin_cwd=visibility["origin_cwd"],
        read_at=visibility["read_at"],
        parent_task_id=visibility["parent_task_id"],
        deadline_kind=deadline_kind,
        quota_provider=visibility["quota_provider"],
        title_source=visibility["title_source"],
    )


# Providers only the TS dispatchers run: the shell step of a command job
# (``tidegap tick``) and the Claude Code CLI (the TS ``claude-code`` adapter).
_TS_ONLY_PROVIDERS = frozenset({"command", "claude-code"})

# The error the Node daemon writes when a forced stop interrupts a row's
# Batch submit (TS ``BATCH_SUBMIT_INTERRUPTED_ERROR``). The provider may hold
# a batch for the row, so :meth:`Scheduler.retry_task` refuses it. This port
# only reads it; ``packages/core-ts/test/fixtures/interrupted-batch-submit.json``
# holds the shared text.
_BATCH_SUBMIT_INTERRUPTED_ERROR = (
    "interrupted: the tick stopped during the Batch submit; the provider may "
    "have accepted the batch, so check the provider's batch list before you "
    "enqueue the task again"
)


#: How long after its deadline a Batch row whose poll still fails counts as
#: lost (TS ``BATCH_LOST_AFTER_MS``, batch 44 KTD2). A row goes to a Batch API
#: only with a deadline over a day ahead, and the providers end every batch
#: within 24 hours, so by then no live batch answers the poll.
_BATCH_LOST_AFTER = timedelta(hours=24)
_BATCH_LOST_PREFIX = "batch lost: "


def _batch_lost_error(batch_id: str) -> str:
    """The error of a lost Batch row (TS ``batchLostError``). The batch may
    have completed and been billed, so :meth:`Scheduler.retry_task` refuses
    the row. ``packages/core-ts/test/fixtures/lost-batch-polls.json`` holds
    the shared text."""
    return (
        f"{_BATCH_LOST_PREFIX}the provider did not answer for {batch_id}; "
        "check the provider's batch list"
    )


def _is_batch_lost_error(error: str | None) -> bool:
    """True for the error :func:`_batch_lost_error` writes, an ``(after N
    attempts)`` suffix included (TS ``isBatchLostError``)."""
    return error is not None and error.startswith(_BATCH_LOST_PREFIX)


def _body_dict(body_json: str | None) -> dict[str, Any]:
    """A persisted provider-call body as a dict, or ``{}``."""
    try:
        raw = json.loads(body_json) if body_json else None
    except ValueError:
        return {}
    return raw if isinstance(raw, dict) else {}


def _ms(dt: datetime) -> int:
    """Milliseconds since the epoch."""
    return int(dt.timestamp() * 1000)


def _failure_facts(err: BaseException) -> dict[str, Any]:
    """The facts of a failed call for :func:`classify_failure` (the TS
    ``failureFactsOf``): its HTTP status, the adapter's ``permanent`` mark,
    and ``stopped_by: llm_timeout`` for a call stopped at its time limit."""
    facts: dict[str, Any] = {}
    status = getattr(err, "status", None)
    if not isinstance(status, int):
        status = getattr(err, "status_code", None)
    if isinstance(status, int) and not isinstance(status, bool):
        facts["status"] = status
    if getattr(err, "permanent", False) is True:
        facts["permanent"] = True
    if isinstance(err, LlmTimeoutError):
        facts["stopped_by"] = "llm_timeout"
    return facts


def _facts_details(facts: Mapping[str, Any]) -> dict[str, Any]:
    """The run keys of a failure's facts that its event records (``steps``, ``stopped_by``)."""
    return {key: facts[key] for key in ("steps", "stopped_by") if key in facts}


def _body_provider(body_json: str | None) -> str | None:
    """The ``provider`` of a persisted provider-call body, or None."""
    if not body_json:
        return None
    try:
        raw = json.loads(body_json)
    except ValueError:
        return None
    provider = raw.get("provider") if isinstance(raw, dict) else None
    return provider if isinstance(provider, str) else None


def _is_command_body(body_json: str | None) -> bool:
    """True when a persisted body is a TS command-job step (``provider == "command"``)."""
    return _body_provider(body_json) == "command"


def _ts_only_ids(rows: list[TaskRecord], adapters: Mapping[str, Any]) -> set[str]:
    """Ids of ``command`` and ``claude-code`` rows that no adapter here serves."""
    return {
        r.task_id
        for r in rows
        if (provider := _body_provider(r.body_json)) in _TS_ONLY_PROVIDERS
        and adapters.get(provider) is None
    }


def _json_dump_safe(value: Any) -> str | None:
    """Serialize a value to JSON, falling back to ``repr`` for un-JSON-able
    objects (e.g., model responses with non-serializable fields).
    """
    if value is None:
        return None
    try:
        return json.dumps(value)
    except (TypeError, ValueError):
        return json.dumps({"_repr": repr(value)})


# --------------------------------------------------------------------------- #
# Scheduler


class _Resolver(Generic[T]):
    """Holds an awaitable Future + the resolve/reject hooks for a task."""

    __slots__ = ("future",)

    def __init__(self, loop: asyncio.AbstractEventLoop) -> None:
        self.future: asyncio.Future[T] = loop.create_future()

    def resolve(self, value: T) -> None:
        if not self.future.done():
            self.future.set_result(value)

    def reject(self, err: BaseException) -> None:
        if not self.future.done():
            self.future.set_exception(err)


class Scheduler:
    """The in-process orchestrator.

    Parameters
    ----------
    feed:
        Grid feed. Defaults to :func:`mock_grid_feed`.
    default_region:
        Region used when :class:`DeferOptions` does not name one.
        Defaults to ``"US-CAL-CISO"``.
    db_path:
        Optional path to a SQLite database for durable task records.
        If omitted, tasks live only in process memory. Call
        :meth:`connect` once before any :meth:`defer` / :meth:`enqueue`
        when ``db_path`` is set.
    signing:
        Ed25519 receipt-signing config (v0.11). ``None`` (default) signs
        every receipt with ``~/.tidegap/signing.key`` (lazily created);
        ``False`` disables signing; a dict may pass ``{"key_path": "..."}``.
        If the ``cryptography`` extra is absent, signing self-disables and
        receipts ship unsigned.
    run_limits:
        Reader of the run-limit settings, called at each run start.
        Defaults to :func:`tidegap.run_limits.load_run_limit_settings`
        (``~/.tidegap/config``, the keys the Node core reads).

    Notes
    -----
    Each enqueued task spawns one ``asyncio.Task`` that owns its sleep
    window. There is no central tick loop. :meth:`shutdown` cancels all
    in-flight schedule tasks.
    """

    def __init__(
        self,
        *,
        feed: GridFeed | None = None,
        default_region: str = DEFAULT_REGION,
        db_path: str | None = None,
        signing: bool | dict[str, Any] | None = None,
        rng: Callable[[], float] | None = None,
        carbon_budget: CarbonBudgetConfig | None = None,
        on_carbon_alert: Callable[[CarbonAlert], Awaitable[None] | None]
        | None = None,
        run_limits: Callable[[], RunLimitSettings] | None = None,
    ) -> None:
        self._feed: GridFeed = feed if feed is not None else mock_grid_feed()
        self._default_region = default_region
        # Injectable PRNG for the cleanest-tolerance-band tie-break used by
        # every committing scheduling path, so a region's committed tasks
        # spread across the clean band instead of all landing on the single
        # trough hour (§2.1). Defaults to :func:`random.random`; a seeded
        # generator makes window selection deterministic in tests.
        self._rng: Callable[[], float] = rng if rng is not None else _default_rng
        self._tasks: dict[str, TaskRecord] = {}
        self._bodies: dict[str, DeferrableTask[Any]] = {}
        self._resolvers: dict[str, _Resolver[Any]] = {}
        self._schedules: dict[str, asyncio.Task[None]] = {}
        self._background: set[asyncio.Task[Any]] = set()
        # Rows a tick of this scheduler is polling: live, never freed as
        # stranded (the TS ``held`` map, for Batch polls).
        self._polling: set[str] = set()
        #: Failed attempts per task without a ledger, where no
        #: ``attempt_failed`` event is stored to count.
        self._attempts_without_ledger: dict[str, int] = {}
        self._store: _TaskStore | None = _TaskStore(db_path) if db_path else None
        self._connected = False
        # Set by shutdown() on a ledger-backed scheduler, cleared by
        # connect(). While set, tick(), expedite_task() and retry_task()
        # refuse: without the ledger they would run stale in-memory rows.
        self._closed = False
        # Ed25519 receipt-signing config (v0.11). ``None`` → sign every
        # receipt with the default ``~/.tidegap/signing.key`` (lazily
        # created on first dispatch); ``False`` → never sign; a dict may
        # carry ``{"key_path": "..."}``. If the ``cryptography`` extra is
        # absent (or the key can't be loaded), signing self-disables on
        # the first attempt and receipts ship unsigned — the default
        # ``pip install tidegap`` path stays v0.10-compatible.
        self._signing_config: bool | dict[str, Any] = (
            False if signing is False else (signing or {})
        )
        self._signing_key: SigningKeyPair | None = None
        # Aggregate carbon-budget alerts (ROADMAP item 4). When set, every
        # ``tick()`` that completes a receipt checks the configured rolling
        # window's total consumption (actual, falling back to estimated)
        # against ``threshold_g`` and, on the first crossing per (window,
        # threshold), records a DB marker and invokes ``on_carbon_alert``.
        # Distinct from the per-task ``carbon_budget_g`` hard cap. Requires a
        # store (``db_path``) — the marker lives in the ledger.
        self._carbon_budget: CarbonBudgetConfig | None = carbon_budget
        self._on_carbon_alert: (
            Callable[[CarbonAlert], Awaitable[None] | None] | None
        ) = on_carbon_alert
        # The run-limit settings of ``~/.tidegap/config``, read at each run
        # start (the same keys as the Node core), so a change applies to the
        # next run without a restart. A host passes its own reader to read
        # another path.
        self._run_limits: Callable[[], RunLimitSettings] = (
            run_limits if run_limits is not None else load_run_limit_settings
        )

    # ----- lifecycle --------------------------------------------------- #

    async def connect(self) -> None:
        """Open the SQLite connection if ``db_path`` was supplied.

        Safe to call multiple times. No-op when ``db_path`` is unset.
        """
        if self._store is not None and not self._connected:
            await self._store.connect()
            self._connected = True
        self._closed = False

    def _refuse_closed(self, op: str) -> None:
        """Raise when ``shutdown()`` closed this scheduler's ledger.

        The rows in memory may be stale: the ledger can hold a job run or
        a row another process already ran. Only the ledger tells.
        """
        if self._closed:
            raise RuntimeError(
                f"{op}: this scheduler was closed by shutdown(); call connect() "
                "to reopen its ledger first"
            )

    async def __aenter__(self) -> Scheduler:
        await self.connect()
        return self

    async def __aexit__(self, *_exc: object) -> None:
        await self.shutdown()

    async def shutdown(self) -> None:
        """Cancel all in-flight schedule tasks, settle pending awaiters,
        and close the DB.

        Every still-unresolved :meth:`defer` awaiter is rejected with
        :class:`SchedulerShutdownError` so ``async with Scheduler(...)``
        can never deadlock a pending ``defer()`` (P11). Idempotent.

        ``asyncio.gather(..., return_exceptions=True)`` absorbs the
        child tasks' own ``CancelledError`` without swallowing a
        cancellation of *this* coroutine — if shutdown itself is
        cancelled, the outer await re-raises as usual.

        A scheduler with a ledger then refuses :meth:`tick`,
        :meth:`expedite_task` and :meth:`retry_task` until :meth:`connect`
        reopens it.
        """
        if self._store is not None:
            self._closed = True
        pending = list(self._schedules.values())
        for t in pending:
            t.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        self._schedules.clear()
        # Drain any in-flight DB writes before closing the connection;
        # otherwise a queued upsert can fire against a closed conn.
        background = list(self._background)
        if background:
            await asyncio.gather(*background, return_exceptions=True)
        self._background.clear()
        # Settle every remaining awaiter: a defer() whose schedule task
        # was just cancelled would otherwise wait forever. Bodies are
        # dropped with the resolvers — nothing will dispatch them now.
        for task_id, resolver in list(self._resolvers.items()):
            resolver.reject(SchedulerShutdownError(task_id))
            self._bodies.pop(task_id, None)
        self._resolvers.clear()
        if self._store is not None and self._connected:
            await self._store.close()
            self._connected = False

    # ----- receipt signing (v0.11) ------------------------------------- #

    def _load_signing_key(self) -> SigningKeyPair | None:
        """Lazily load the signing keypair the first time a receipt needs it.

        Returns ``None`` when signing is disabled or a load error (most
        commonly the ``cryptography`` extra being absent) occurs — in
        which case signing is permanently disabled for this scheduler and
        subsequent receipts ship unsigned. Mirrors the TS ``maybeSign``
        lazy-load + fail-open behaviour.
        """
        if self._signing_config is False:
            return None
        if self._signing_key is not None:
            return self._signing_key
        key_path = (
            self._signing_config.get("key_path")
            if isinstance(self._signing_config, dict)
            else None
        )
        try:
            self._signing_key = load_or_create_signing_key(key_path)
            return self._signing_key
        except Exception as err:  # SigningNotInstalled, FS errors, …
            _log.warning(
                "[tidegap/scheduler] failed to load signing key, "
                "receipts will go out unsigned: %s",
                err,
            )
            self._signing_config = False
            return None

    def _maybe_sign(self, receipt: CarbonReceipt) -> CarbonReceipt:
        """Return a signed copy of ``receipt`` if signing is enabled.

        The original receipt is not mutated. A signing failure logs and
        returns the receipt unsigned rather than failing the dispatch —
        the SQLite ledger entry is what matters; the signature is an
        add-on.
        """
        key = self._load_signing_key()
        if key is None:
            return receipt
        try:
            signed = sign_receipt(receipt.to_dict(), key)
        except Exception as err:
            _log.warning(
                "[tidegap/scheduler] receipt signing failed, shipping unsigned: %s",
                err,
            )
            return receipt
        return replace(
            receipt,
            signature=signed.get("signature"),
            signer_public_key=signed.get("signer_public_key"),
            signed_at=signed.get("signed_at"),
        )

    # ----- public API -------------------------------------------------- #

    async def defer(
        self,
        task: DeferrableTask[T],
        opts: DeferOptions | None = None,
    ) -> T:
        """Defer a task; wait for its eventual result.

        Returns the value the task body returns (or raises whatever it
        raised). Internally calls :meth:`enqueue` and then awaits the
        resolver future.

        Raises
        ------
        TaskCancelledError
            If the task is cancelled via :meth:`cancel_task` before (or
            while) it runs. A plain :class:`Exception` — deliberately
            not :class:`asyncio.CancelledError`, which would mark the
            *awaiting* task as cancelled and unwind ``TaskGroup``\\ s.
        SchedulerShutdownError
            If :meth:`shutdown` runs before the task dispatched.
        """
        record = self.enqueue(task, opts)
        resolver = self._resolvers[record.task_id]
        return await resolver.future

    def enqueue(
        self,
        task: DeferrableTask[T],
        opts: DeferOptions | None = None,
    ) -> TaskRecord:
        """Enqueue a task without awaiting it.

        Returns the :class:`TaskRecord` immediately with ``status =
        "queued"``. Useful for fire-and-forget workflows or when an
        external system (e.g. an MCP client) wants to poll status.
        """
        opts = opts or DeferOptions()
        # Resolve the event loop BEFORE any state mutation: calling this
        # from a synchronous context must raise cleanly instead of
        # leaving a phantom "queued" record behind (P12).
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError as err:
            raise RuntimeError(
                "Scheduler.enqueue must be called from within a running event loop"
            ) from err
        deadline = normalize_deadline(opts.deadline)

        if opts.task_id is not None:
            if not isinstance(opts.task_id, str) or len(opts.task_id) == 0:
                raise ValueError("Invalid task_id: must be a non-empty string")
            # Check both the in-memory map and the durable store: a fresh
            # process re-using an old id must not silently overwrite a
            # persisted (possibly completed + signed) ledger row.
            if opts.task_id in self._tasks or (
                self._store is not None
                and self._connected
                and self._store.exists_sync(opts.task_id)
            ):
                raise ValueError(f"Task id {opts.task_id!r} is already in the queue")
        task_id = opts.task_id if opts.task_id is not None else f"t-{uuid.uuid4()}"
        region = opts.region if opts.region is not None else self._default_region

        record = TaskRecord(
            task_id=task_id,
            status="queued",
            enqueued_at=_iso_utc(_now_utc()),
            region=region,
            carbon_budget_g=opts.carbon_budget_g,
            deadline=_iso_utc(deadline),
        )
        self._tasks[task_id] = record
        self._bodies[task_id] = task
        self._resolvers[task_id] = _Resolver(loop)

        # Persist queued state up front so an external observer (or a
        # crash-recovery sweep) can see the task immediately. We retain
        # a strong reference to the background insert task so it isn't
        # garbage-collected before completion. It inserts a copy of the
        # queued record and never updates: the schedule loop's first
        # compare-and-set write may land first and insert the row itself.
        if self._store is not None and self._connected:
            insert_task = asyncio.create_task(
                self._store.insert_if_absent(replace(record), _closure_created(record))
            )
            self._background.add(insert_task)
            insert_task.add_done_callback(self._background.discard)

        # Schedule on the event loop. Captures `deadline` so reschedules
        # honor it. Routed through _schedule_safe so any scheduling
        # failure fails the task (rejecting the defer() awaiter) instead
        # of dying as an unobserved task exception (§1.5).
        self._spawn_schedule(loop, task_id, deadline)
        return record

    def _spawn_schedule(
        self,
        loop: asyncio.AbstractEventLoop,
        task_id: str,
        deadline: datetime,
    ) -> None:
        """Create the schedule task for a closure task and register it in
        ``_schedules`` with a done-callback that prunes the entry once the
        task finishes (P13) — mirroring the ``_background`` pattern.
        """
        sched_task = loop.create_task(
            self._schedule_safe(task_id, deadline),
            name=f"tidegap:schedule:{task_id}",
        )
        self._schedules[task_id] = sched_task

        def _prune(t: asyncio.Task[None], task_id: str = task_id) -> None:
            # Only prune our own entry: update_deadline may have replaced
            # it with a fresh schedule task in the meantime.
            if self._schedules.get(task_id) is t:
                del self._schedules[task_id]

        sched_task.add_done_callback(_prune)

    async def _schedule_safe(self, task_id: str, deadline: datetime) -> None:
        """Run :meth:`_schedule`, routing any unexpected failure to
        :meth:`_fail` so a fire-and-forget scheduling coroutine can never
        strand a permanently-"queued" record or leak an unobserved
        exception (§1.5). Cancellation passes through untouched.
        """
        try:
            await self._schedule(task_id, deadline)
        except asyncio.CancelledError:
            raise
        except Exception as err:
            await self._fail_closure(task_id, err)

    async def _fail_closure(self, task_id: str, err: Exception) -> None:
        """Fail a closure task and never raise (the TS ``failClosure``). Only
        this process holds the closure, so a fail a busy ledger refused is
        tried again after :data:`_REFUSED_FAIL_RETRY_S` until the ledger
        takes it; any other refusal rejects the awaiter."""
        warned = False
        while True:
            try:
                await self._fail(task_id, err)
                return
            except asyncio.CancelledError:
                raise
            except Exception as fail_err:
                if not _is_ledger_busy(fail_err):
                    _log.warning(
                        "[tidegap/scheduler] task %s: could not record its failure: %s",
                        task_id,
                        fail_err,
                    )
                    self._bodies.pop(task_id, None)
                    resolver = self._resolvers.pop(task_id, None)
                    if resolver is not None:
                        resolver.reject(err)
                    return
                if not warned:
                    _log.warning(
                        "[tidegap/scheduler] task %s: could not record its failure: %s; "
                        "trying again",
                        task_id,
                        fail_err,
                    )
                    warned = True
            await asyncio.sleep(_REFUSED_FAIL_RETRY_S)

    def get_task(self, task_id: str) -> TaskRecord | None:
        """Snapshot the current state of one task (in-memory only)."""
        return self._tasks.get(task_id)

    def list_tasks(self) -> list[TaskRecord]:
        """Snapshot the queue (immutable copy of the in-memory map)."""
        return list(self._tasks.values())

    async def list_persisted_tasks(self) -> list[TaskRecord]:
        """Snapshot all tasks from SQLite, including completed/historical.

        Returns an empty list when ``db_path`` is unset or not yet
        connected.
        """
        if self._store is None or not self._connected:
            return []
        return await self._store.list_all()

    async def load_persisted_task(self, task_id: str) -> TaskRecord | None:
        """Look up one task in SQLite. Falls back to in-memory map."""
        if self._store is not None and self._connected:
            persisted = await self._store.load(task_id)
            if persisted is not None:
                return persisted
        return self._tasks.get(task_id)

    # ----- v0.5: persistent provider-call tasks ----------------------- #

    async def enqueue_provider_call(
        self,
        spec: ProviderCallSpec,
        opts: DeferOptions | None = None,
    ) -> TaskRecord:
        """Enqueue a persistent provider-call task.

        The spec is JSON-serialized into the SQLite ledger so the task
        survives the enqueuing process exiting — :meth:`tick`, typically
        invoked from a cron, can rehydrate the spec and dispatch it.

        Unlike :meth:`enqueue`, no in-process closure is registered; the
        scheduler does **not** call ``dispatch`` for these tasks at the
        chosen window. They are exclusively driven by :meth:`tick` so
        that any process (this one, or a later cron) can pick them up.

        Returns the :class:`TaskRecord` with ``status == "scheduled"``
        once the carbon window has been picked.
        """
        if spec.type != "provider_call":
            raise ValueError(
                f'enqueue_provider_call: spec.type must be "provider_call", got {spec.type!r}'
            )
        if spec.provider not in ("anthropic", "openai", "gemini", "ollama"):
            raise ValueError(
                f"enqueue_provider_call: unsupported provider {spec.provider!r}"
            )
        if not isinstance(spec.model, str) or not spec.model:
            raise ValueError("enqueue_provider_call: spec.model must be a non-empty string")
        if not isinstance(spec.prompt, str) or not spec.prompt:
            raise ValueError("enqueue_provider_call: spec.prompt must be a non-empty string")
        if spec.output_path is not None:
            refused = output_path_error(spec.output_path)
            if refused:
                raise ValueError(f"enqueue_provider_call: {refused}")

        opts = opts or DeferOptions()
        deadline = normalize_deadline(opts.deadline)

        if opts.task_id is not None:
            if not isinstance(opts.task_id, str) or len(opts.task_id) == 0:
                raise ValueError("Invalid task_id: must be a non-empty string")
            # A persisted row with this id (possibly completed + signed) is
            # refused by the insert-once below, with the same error, so a
            # given id costs no extra ledger read.
            if opts.task_id in self._tasks:
                raise ValueError(f"Task id {opts.task_id!r} is already in the queue")
        task_id = opts.task_id if opts.task_id is not None else f"t-{uuid.uuid4()}"
        region = opts.region if opts.region is not None else self._default_region
        title = _derive_title(spec.prompt, spec.redact_in_receipt)

        record = TaskRecord(
            task_id=task_id,
            status="queued",
            enqueued_at=_iso_utc(_now_utc()),
            region=region,
            carbon_budget_g=opts.carbon_budget_g,
            body_json=json.dumps(spec.to_dict()),
            deadline=_iso_utc(deadline),
            title=title,
            # No title option here: a title is always cut from the prompt.
            title_source="derived" if title is not None else None,
            deadline_kind="absolute",
        )
        # Insert once (the TS ``insertIfAbsent``): a row with this id, from an
        # earlier run or another process, keeps its row. Ledger
        # first: an insert that fails (a busy ledger) leaves nothing in memory.
        if (
            self._store is not None
            and self._connected
            and not await self._store.insert_if_absent(record)
        ):
            raise ValueError(f"Task id {task_id!r} is already in the queue")
        self._tasks[task_id] = record

        # Pick a carbon window and update status to "scheduled" but do
        # NOT register an in-process timer: provider-call tasks are
        # driven exclusively by tick().
        try:
            await self._schedule_provider_call(task_id, deadline)
        except asyncio.CancelledError:
            raise
        except Exception as err:
            # A scheduling failure after the queued-row upsert must not
            # strand a permanently-"queued" row in the ledger (§1.5).
            # Queued only: a row another process ran or moved during the
            # forecast keeps that write.
            try:
                await self._fail(task_id, err, expected=("queued",))
            except Exception:
                # The ledger refused the fail too (busy): the cached copy
                # may hold a window the ledger never got.
                self._tasks.pop(task_id, None)
                raise
            raise
        return self._tasks[task_id]

    async def tick(
        self,
        adapters: dict[str, ProviderAdapter | None] | None = None,
    ) -> TickResult:
        """Drain due provider-call tasks (see :meth:`_tick`). Task events
        written during the tick are recorded with actor ``tick``."""
        self._refuse_closed("tick")
        token = _EVENT_ACTOR.set("tick")
        try:
            return await self._tick(adapters)
        finally:
            _EVENT_ACTOR.reset(token)

    async def _tick(
        self,
        adapters: dict[str, ProviderAdapter | None] | None = None,
    ) -> TickResult:
        """Drain due provider-call tasks against the supplied adapters.

        Examines every task whose status is ``scheduled`` and whose
        ``scheduled_for`` is at or before "now", takes a row-level claim
        on each (so two ``tick`` calls racing on the same DB only
        dispatch the task once), then dispatches via the matching
        provider adapter. Closure-based tasks (:meth:`enqueue` /
        :meth:`defer`) are never run here: only the process that queued one
        can. A closure row whose process ended (the ``owner`` of its
        ``created`` event is gone) fails as interrupted, once, with the TS
        tick's rule; a row whose owner may live, or with no owner, stays.

        A row whose stored ``not_before`` is in the future (a TS "Later",
        a usage-limit deferral or a pinned day) is skipped in both the
        batch-submit and the due sweep, with one warning per tick: this
        port refuses to run it early but does not plan around it.

        Jobs run only on the Node daemon, which applies their caps and
        tools. Every pending job run (a row with a ``job_id``) is held,
        whatever its provider and ``adapters``: no sweep submits, runs or
        polls it, and the claims refuse it. A row without a ``job_id``
        whose body has ``provider == "command"`` (the shell step of a TS
        command job) or ``provider == "claude-code"`` (the Claude Code CLI)
        is held too, unless ``adapters`` serves that provider. Held rows
        stay as they are. The result lists them in ``held_for_node``, with
        ``active_jobs``, ``node_last_tick_at`` and ``node_report_error``,
        and the tick logs one warning when it holds a row, the ledger has
        an active job, or it cannot read the ledger after the sweeps.

        Still TS-only: reply history (``body_json.messages`` is not sent),
        series rollover (no successor is inserted), recurring jobs (no
        occurrence is materialized), the window picker's
        ``not_before`` filter, ``postpone_task`` presets and limit-reset
        deferral. Run the TS dispatcher (``tidegap tick`` or the OpenClaw
        loop) on a ledger that holds reply children, repeating or postponed
        tasks.

        Parameters
        ----------
        adapters:
            Mapping of provider name → :class:`ProviderAdapter` instance
            (or ``None`` to mark the provider unavailable).
        """
        adapters = adapters or {}

        results: list[TickResultEntry] = []
        dispatched = 0
        failed = 0
        retrying = 0
        inspected = 0
        batch_submitted = 0
        batch_polled = 0
        submitted_this_tick: set[str] = set()
        # One read of the pending rows: the closure rows of a gone owner fail
        # first, then the stranded rows are planned, so the holds below see
        # the windows they get.
        pending, closures = await self._read_pending_rows()
        for entry in await self._fail_gone_owners(pending, closures):
            results.append(entry)
            failed += 1
        await self._plan_stranded([r for r in pending if r.status == "queued"])
        node_held = await self._held_for_node(
            adapters, [r for r in pending if r.status == "scheduled"]
        )
        held = node_held | await self._held_by_not_before(node_held)

        # ---- (1) Batch-submit sweep, BEFORE the due sweep ----
        # A batch-eligible task's deferral mechanism IS the Batch API: the
        # provider runs it within its own 24h SLA and picks the execution
        # hour. We deliberately do NOT wait for a clean local window — the
        # whole point is to submit early and let the provider place the
        # run. Carbon scoring does not apply to batch-routed tasks (the
        # provider owns the hour); cost does (50% off). See §0.1.
        def ready_for_batch(fresh: TaskRecord, not_before: str | None) -> bool:
            return _is_batch_candidate(fresh, adapters, _now_utc(), not_before)

        for record in await self._collect_batch_submit_candidates(adapters):
            if record.task_id in held:
                continue
            if self._store is not None and self._connected:
                # The claim reads the row afresh and refuses it unless it still
                # goes to the Batch API now (the TS `reloadClaimed` and
                # `isBatchCandidate`): a row moved since the list keeps that
                # write. One the sync path now takes is left to the due sweep.
                try:
                    won = await self._store.claim_scheduled(
                        record.task_id, ready=ready_for_batch, into=record
                    )
                except asyncio.CancelledError:
                    raise
                except Exception as err:
                    _log.warning(
                        "[tidegap/scheduler] tick: could not claim task %s for "
                        "batch submit: %s; skipping this round",
                        record.task_id,
                        err,
                    )
                    continue
                if not won:
                    continue
                self._tasks[record.task_id] = record
            else:
                if record.status != "scheduled":
                    continue
                record.status = "running"
                self._tasks[record.task_id] = record
            inspected += 1
            entry = await self._submit_batch(record, adapters)
            results.append(entry)
            if entry.status == "submitted":
                batch_submitted += 1
                # A task submitted THIS tick must not be polled in the
                # same tick's poll sweep — submit and poll are distinct
                # ticks (the provider needs time to start the batch).
                submitted_this_tick.add(record.task_id)
            elif entry.status == "completed":
                dispatched += 1
            elif entry.status == "retrying":
                retrying += 1
            else:
                failed += 1

        # ---- (2) Due sweep (sync provider calls) ----
        now = _now_utc()
        candidates: list[TaskRecord] = []
        seen: set[str] = set()
        for record in self._tasks.values():
            if record.status != "scheduled":
                continue
            if not record.body_json:
                continue
            if not record.scheduled_for:
                continue
            target = _parse_iso(record.scheduled_for)
            if target is None or target > now:
                continue
            candidates.append(record)
            seen.add(record.task_id)
        if self._store is not None and self._connected:
            for record in await self._store.list_by_status("scheduled"):
                if record.task_id in seen:
                    continue
                if not record.body_json:
                    continue
                if not record.scheduled_for:
                    continue
                target = _parse_iso(record.scheduled_for)
                if target is None or target > now:
                    continue
                # Hydrate so subsequent state writes stay consistent.
                self._tasks[record.task_id] = record
                candidates.append(record)

        for record in candidates:
            if record.task_id in held:
                continue
            # Concurrency-safe row-level claim. Only the caller that
            # flips status from "scheduled" -> "running" proceeds. A
            # locked / throwing row (e.g. SQLITE_BUSY under heavy
            # multi-process contention) is skipped — it stays
            # "scheduled" and a later tick retries. It must never abort
            # the whole tick.
            # The claim reads the row afresh and refuses it unless it is still
            # due (the TS `reloadClaimed` and `isDue`): a row postponed since
            # the list is not run early, and keeps that write.
            try:
                won = await self._claim_for_dispatch(record, ready=_due_now)
            except asyncio.CancelledError:
                raise
            except Exception as err:
                _log.warning(
                    "[tidegap/scheduler] tick: could not claim task %s: %s; "
                    "skipping this round",
                    record.task_id,
                    err,
                )
                continue
            if not won:
                continue
            inspected += 1
            entry = await self._dispatch_provider_call(record, adapters)
            results.append(entry)
            if entry.status == "completed":
                dispatched += 1
            elif entry.status == "retrying":
                retrying += 1
            else:
                failed += 1

        # ---- (3) Batch-poll sweep, AFTER the due sweep ----
        await self._free_stranded_polls()
        for record in await self._collect_submitted_candidates(
            submitted_this_tick | node_held
        ):
            if self._store is not None and self._connected:
                try:
                    won = await self._store.claim_submitted(record.task_id)
                except asyncio.CancelledError:
                    raise
                except Exception as err:
                    _log.warning(
                        "[tidegap/scheduler] tick: could not claim submitted "
                        "task %s: %s; skipping this round",
                        record.task_id,
                        err,
                    )
                    continue
                if not won:
                    continue
                record.status = "running"
                self._tasks[record.task_id] = record
            else:
                if record.status != "submitted":
                    continue
                record.status = "running"
                self._tasks[record.task_id] = record
            inspected += 1
            self._polling.add(record.task_id)
            try:
                entry = await self._poll_batch(record, adapters)
            finally:
                self._polling.discard(record.task_id)
            results.append(entry)
            if entry.status == "completed":
                dispatched += 1
            elif entry.status == "submitted":
                batch_polled += 1
            elif entry.status == "retrying":
                retrying += 1
            else:
                failed += 1

        # ---- (4) Aggregate carbon-budget alert (ROADMAP item 4) ----
        # After every receipt this tick wrote (sync due-sweep + batch poll),
        # check the rolling window against the configured threshold and fire
        # the alert hook once per (window, threshold). No-op unless a budget
        # is configured. Fail-soft: never let the check disturb the tick.
        if self._carbon_budget is not None:
            completed_ids = [e.task_id for e in results if e.status == "completed"]
            await self._check_carbon_budget(completed_ids)

        # ---- (5) What this tick left for the Node daemon ----
        (
            held_for_node,
            active_jobs,
            node_last_tick_at,
            node_report_error,
        ) = await self._report_held_for_node(adapters, node_held)

        return TickResult(
            inspected=inspected,
            dispatched=dispatched,
            failed=failed,
            retrying=retrying,
            results=results,
            batch_submitted=batch_submitted,
            batch_polled=batch_polled,
            held_for_node=held_for_node,
            active_jobs=active_jobs,
            node_last_tick_at=node_last_tick_at,
            node_report_error=node_report_error,
        )

    async def get_carbon_budget_status(
        self, at: datetime | None = None,
    ) -> CarbonBudgetStatus | None:
        """Current aggregate carbon-budget status (ROADMAP item 4) over this
        scheduler's ledger, or ``None`` when no budget is configured or there
        is no store to read. Read-only.
        """
        budget = self._carbon_budget
        if budget is None or self._store is None or not self._connected:
            return None
        now = at if at is not None else _now_utc()
        rows = await self._store.list_by_status("completed")
        usage = carbon_budget_usage(rows, budget.window_kind, now)
        alerted = False
        try:
            alerted = await self._store.has_budget_alert(
                budget.window_kind, usage.window_start, budget.threshold_g
            )
        except Exception:
            alerted = False
        pct = (
            round((usage.used_g / budget.threshold_g) * 100)
            if budget.threshold_g > 0
            else 0
        )
        return CarbonBudgetStatus(
            window_kind=budget.window_kind,
            window_start=usage.window_start,
            window_end=usage.window_end,
            threshold_g=budget.threshold_g,
            used_g=usage.used_g,
            pct=pct,
            task_count=usage.task_count,
            exceeded=usage.used_g >= budget.threshold_g,
            alerted=alerted,
        )

    async def _check_carbon_budget(self, completed_task_ids: list[str]) -> None:
        """Fire the carbon-budget alert hook once per (window, threshold) when
        this tick's completions push the rolling window over its threshold.

        Called only from :meth:`tick`, so expedite / retry / closure dispatch
        do NOT fire alerts — they still count toward consumption, but the
        alert is a tick-time signal. Idempotency + the multi-process
        double-fire guard live in the DB marker (:meth:`_TaskStore.
        record_budget_alert`): only the caller that inserts the row invokes
        the hook. A restart re-runs this harmlessly.
        """
        budget = self._carbon_budget
        if budget is None or self._store is None or not completed_task_ids:
            return
        now = _now_utc()
        try:
            rows = await self._store.list_by_status("completed")
        except Exception:
            return
        usage = carbon_budget_usage(rows, budget.window_kind, now)
        if usage.used_g < budget.threshold_g:
            return
        # Attribute the crossing honestly: replay this tick's completions on
        # top of the pre-tick baseline and take the first one to tip it over.
        start, end = window_bounds(budget.window_kind, now)
        completed_set = set(completed_task_ids)
        grams_by_id: dict[str, float] = {}
        baseline = 0.0
        for row in rows:
            if row.receipt is None or not row.receipt.ran_at:
                continue
            t = _parse_iso(row.receipt.ran_at)
            if t is None or t < start or t >= end:
                continue
            g = receipt_carbon_g(row.receipt)
            if row.task_id in completed_set:
                grams_by_id[row.task_id] = g
            else:
                baseline += g
        running = baseline
        crossing_id: str | None = None
        for tid in completed_task_ids:
            running += grams_by_id.get(tid, 0.0)
            if running >= budget.threshold_g:
                crossing_id = tid
                break
        if crossing_id is None:
            crossing_id = completed_task_ids[-1]
        try:
            fired = await self._store.record_budget_alert(
                budget.window_kind,
                usage.window_start,
                budget.threshold_g,
                usage.used_g,
                crossing_id,
                _iso_utc(now),
            )
        except Exception as err:
            _log.warning(
                "[tidegap/scheduler] failed to record carbon-budget alert "
                "marker: %s",
                err,
            )
            return
        if not fired:
            return
        alert = CarbonAlert(
            window_kind=budget.window_kind,
            window_start=usage.window_start,
            threshold_g=budget.threshold_g,
            actual_g=usage.used_g,
            task_id_that_crossed=crossing_id,
        )
        try:
            hook = self._on_carbon_alert
            if hook is not None:
                res = hook(alert)
                if asyncio.iscoroutine(res):
                    await res
        except Exception as err:
            _log.warning(
                "[tidegap/scheduler] on_carbon_alert hook raised (%s); ignoring",
                err,
            )

    async def _held_by_not_before(self, node_held: set[str]) -> set[str]:
        """Rows a future ``not_before`` holds back this tick (KTD7), logged once.

        The warning counts only rows not in ``node_held``: the Node-daemon
        report already names those.
        """
        if self._store is None or not self._connected:
            return set()
        try:
            held = await self._store.future_not_before_ids(_now_utc())
        except asyncio.CancelledError:
            raise
        except Exception as err:
            _log.warning(
                "[tidegap/scheduler] tick: could not read not_before: %s; "
                "skipping every scheduled row this round",
                err,
            )
            held = {r.task_id for r in self._tasks.values() if r.status == "scheduled"}
            try:
                held |= {r.task_id for r in await self._store.list_by_status("scheduled")}
            except asyncio.CancelledError:
                raise
            except Exception:
                # The ledger is unreadable: hold what memory knows.
                pass
            return held
        if counted := held - node_held:
            _log.warning(
                "[tidegap/scheduler] tick: %d task(s) have a future not_before "
                "and were not dispatched; this port does not plan around "
                "not_before, run `tidegap tick` (TS) to plan them",
                len(counted),
            )
        return held

    async def _read_pending_rows(self) -> tuple[list[TaskRecord], dict[str, dict[str, Any]]]:
        """The ledger's pending rows and running closure rows, in one read
        (:meth:`_TaskStore.pending_rows`); none when the ledger is unset or
        unreadable (the holds then use memory)."""
        if self._store is None or not self._connected:
            return [], {}
        try:
            return await self._store.pending_rows()
        except asyncio.CancelledError:
            raise
        except Exception as err:
            _log.warning(
                "[tidegap/scheduler] tick: could not read pending rows: %s; "
                "no stranded row planned and no dead owner's row failed this round",
                err,
            )
            return [], {}

    async def _fail_gone_owners(
        self, rows: list[TaskRecord], closures: Mapping[str, Mapping[str, Any]]
    ) -> list[TickResultEntry]:
        """Fail each closure row (no body) whose owner process is gone (the
        TS ``freeDeadTickRuns`` for a row with no body). Job rows stay the
        Node daemon's, and a row whose closure this process holds is live.
        Never raises: a row that cannot be checked waits for the next tick."""
        out: list[TickResultEntry] = []
        probe: _OwnerProbe | None = None
        for row in rows:
            facts = closures.get(row.task_id)
            if facts is None or facts["job_id"] or row.task_id in self._bodies:
                continue
            probe = probe or _owner_probe()
            try:
                entry = await self._fail_gone_owner(row, facts, probe)
            except asyncio.CancelledError:
                raise
            except Exception as err:
                _log.warning(
                    "[tidegap/scheduler] tick: could not check the owner of %s: %s; "
                    "skipping this round",
                    row.task_id,
                    err,
                )
                continue
            if entry is not None:
                out.append(entry)
        return out

    async def _fail_gone_owner(
        self, row: TaskRecord, timing: Mapping[str, Any], probe: _OwnerProbe
    ) -> TickResultEntry | None:
        """A closure row whose owner (the ``owner`` of its ``created`` event)
        is gone (:func:`_owner_gone`) fails as interrupted, with no retry,
        since no other process can run it (the TS ``failGoneOwner``). A row
        with no owner fact (an older runtime, a process that could not read
        its start time) and every row whose owner may live stay.
        Compare-and-set from the status as read, with the timing guard: a row
        another writer cancelled, ran or moved since is not failed and gets
        no notice, and the cached copy takes what the ledger holds."""
        assert self._store is not None
        events = await self._store.events_of(row.task_id)
        owner = _read_owner(next((e["details"] for e in events if e["kind"] == "created"), None))
        if owner is None or not _owner_gone(owner, probe):
            return None
        status_read = row.status
        record = self._tasks.setdefault(row.task_id, row)
        _copy_fields(record, row)
        unwritten = replace(record)
        record.status = "failed"
        record.completed_at = _iso_utc(_now_utc())
        record.error = _CLOSURE_OWNER_GONE_ERROR
        details = {
            **_event_details("failed", None, record.error),
            "reason": "interrupted",
            "attempts": 1,
            "failure_class": "interrupted",
        }
        try:
            written = await self._write_if(
                record,
                (status_read,),
                unchanged_since=timing,
                event=("failed", details),
                insert_if_absent=False,
            )
        except Exception:
            # A busy ledger: the cached copy keeps what the ledger holds.
            _copy_fields(record, unwritten)
            raise
        if not written:
            return None
        return TickResultEntry(task_id=row.task_id, status="failed", error=_CLOSURE_OWNER_GONE_ERROR)

    def _held_ts_only_rows(
        self, adapters: Mapping[str, Any], ledger_scheduled: list[TaskRecord]
    ) -> set[str]:
        """Scheduled rows only the TS dispatchers run, with no adapter here.

        A ``command`` row is the shell step of a TS command job; a
        ``claude-code`` row runs through the Claude Code CLI. Only the TS
        ``tidegap tick`` (or the OpenClaw loop) runs them; this port leaves
        them ``scheduled`` and records nothing, instead of failing them for a
        missing adapter.
        """
        rows = [r for r in self._tasks.values() if r.status == "scheduled"]
        return _ts_only_ids(rows + ledger_scheduled, adapters)

    async def _held_for_node(
        self, adapters: Mapping[str, Any], ledger_scheduled: list[TaskRecord]
    ) -> set[str]:
        """Rows only the Node daemon runs, held from every sweep this tick.

        Every pending job run, whatever its provider and ``adapters``, and
        every scheduled ``command`` or ``claude-code`` row with no adapter
        here. If the job rows cannot be read, the claims still refuse them.
        """
        held = self._held_ts_only_rows(adapters, ledger_scheduled)
        if self._store is not None and self._connected:
            try:
                held |= await self._store.pending_job_row_ids()
            except asyncio.CancelledError:
                raise
            except Exception as err:
                _log.warning(
                    "[tidegap/scheduler] tick: could not read job rows: %s; "
                    "the claims still refuse them",
                    err,
                )
        return held

    async def _plan_stranded(self, rows: list[TaskRecord]) -> None:
        """Plan each provider-call row the ledger holds ``queued`` (the TS
        ``replanSweep`` rule, ``planStranded``): a busy ledger refused its
        window write and its fail, and the due sweep takes no row without a
        window. A row enqueued less than :data:`_STRANDED_QUEUED_GRACE` ago
        is left alone: its own process may still be planning it. Same path
        as a fresh enqueue; a plan error other than a busy ledger fails the
        row while it is still ``queued``. Each row is read again right before
        its plan (the TS ``refreshTask``) and planned only while still
        ``queued``: the forecasts of earlier rows are awaited after the sweep
        read, and a row another process moved meanwhile keeps that write.
        Never raises."""
        cutoff = _now_utc() - _STRANDED_QUEUED_GRACE

        def stranded(row: TaskRecord) -> datetime | None:
            deadline = _parse_iso(row.deadline) if row.deadline else None
            enqueued = _parse_iso(row.enqueued_at)
            if not row.body_json or enqueued is None or enqueued > cutoff:
                return None
            return deadline

        for row in rows:
            if self._store is None or stranded(row) is None:
                continue
            try:
                fresh = await self._store.load(row.task_id)
                if fresh is None:
                    continue
                _copy_fields(self._tasks.setdefault(row.task_id, fresh), fresh)
                deadline = stranded(fresh) if fresh.status == "queued" else None
                if deadline is None:
                    continue
                try:
                    await self._schedule_provider_call(row.task_id, deadline)
                except Exception as err:
                    if _is_ledger_busy(err):
                        raise
                    await self._fail(row.task_id, err, expected=("queued",))
            except asyncio.CancelledError:
                raise
            except Exception as err:
                _log.warning(
                    "[tidegap/scheduler] tick: could not plan %s: %s; skipping this round",
                    row.task_id,
                    err,
                )

    async def _free_stranded_polls(self) -> None:
        """The head of the Batch-poll sweep (batch 27 KTD9, the TS
        ``freeStrandedPolls``): a plain row that a killed tick left
        ``running`` with its batch id goes back to ``submitted`` once its
        deadline plus :data:`_STRANDED_POLL_GRACE` has passed, and the sweep
        then polls it. A row past its deadline has a finished batch (a Batch
        row's deadline is over a day ahead at submit, and the providers end
        every batch within 24 h), so the step rarely meets a live poll in
        another process, and compare-and-set still lands one completion if
        it does. Job rows are the Node job sweep's; rows this scheduler is
        polling are live. No event. Never raises: the tick goes on."""
        if self._store is None or not self._connected:
            return
        try:
            rows = await self._store.running_batch_rows()
        except asyncio.CancelledError:
            raise
        except Exception as err:
            _log.warning(
                "[tidegap/scheduler] tick: could not read running rows: %s; "
                "no stranded Batch poll freed this round",
                err,
            )
            return
        now = _now_utc()
        for row in rows:
            if row.task_id in self._polling:
                continue
            deadline = _parse_iso(row.deadline) if row.deadline else None
            if deadline is None or now - deadline <= _STRANDED_POLL_GRACE:
                continue
            unwritten = replace(row)
            row.status = "submitted"
            row.completed_at = None
            row.error = None
            try:
                await self._write_if(row, ("running",))
            except asyncio.CancelledError:
                raise
            except Exception as err:
                # The cached copy keeps what the ledger holds.
                _copy_fields(row, unwritten)
                _log.warning(
                    "[tidegap/scheduler] tick: could not free stranded Batch poll "
                    "%s: %s; skipping this round",
                    row.task_id,
                    err,
                )

    async def _report_held_for_node(
        self, adapters: Mapping[str, Any], held_at_start: set[str]
    ) -> tuple[list[str], int, str | None, str | None]:
        """What this tick left for the Node daemon, logged once as a warning.

        Returns the held row ids (sorted), the active-job count, the last
        Node tick and the read error. With a store, all come from the ledger
        after the sweeps: an in-memory copy of a held row stays ``scheduled``
        after the Node daemon finishes it. If that read fails, the ids are
        ``held_at_start`` (the rows the sweeps skipped), the count and the
        time are unknown, and the warning names the error: a failed read
        never reports "nothing held". Without a store there are no job rows,
        and memory is the only source. The log line names counts and times
        only, never a prompt or a body.
        """
        if self._store is not None and self._connected:
            try:
                job_rows = await self._store.pending_job_row_ids()
                scheduled = await self._store.list_by_status("scheduled")
                active_jobs = await self._store.active_job_count()
                last_tick = await self._store.get_meta("last_tick_at")
            except asyncio.CancelledError:
                raise
            except Exception as err:
                error = f"{type(err).__name__}: {err}"
                _log.warning(
                    "[tidegap/scheduler] tick: could not read the ledger after the "
                    "sweeps (%s); held %d task(s) for the Node daemon at the start "
                    "of the tick; active jobs and the last Node tick are unknown. "
                    "Only the Node daemon runs jobs: run `tidegap install`, then "
                    "check `tidegap status`",
                    error,
                    len(held_at_start),
                )
                return sorted(held_at_start), 0, None, error
        else:
            job_rows, active_jobs, last_tick = set(), 0, None
            scheduled = [r for r in self._tasks.values() if r.status == "scheduled"]
        ts_only = _ts_only_ids(scheduled, adapters) - job_rows
        if job_rows or ts_only or active_jobs:
            _log.warning(
                "[tidegap/scheduler] tick: left %d job run(s) and %d "
                "command/claude-code task(s) with no adapter here for the Node "
                "daemon; %d active job(s) in the ledger; last Node tick: %s. "
                "Only the Node daemon runs them: run `tidegap install`, then "
                "check `tidegap status`",
                len(job_rows),
                len(ts_only),
                active_jobs,
                last_tick or "none recorded",
            )
        return sorted(job_rows | ts_only), active_jobs, last_tick, None

    async def _refuse_job_run(self, op: str, record: TaskRecord) -> None:
        """Raise when ``record`` is a job run: only the Node daemon runs jobs.

        The hint names only commands the Node daemon accepts for the row:
        ``tidegap queue run-now`` takes a queued or scheduled row, and
        ``tidegap jobs run`` runs the job again (a job retries a failed run
        itself).
        """
        if self._store is None or not self._connected:
            return  # no ledger to read: only the ledger row carries the job_id
        job_id = await self._store.job_id_of(record.task_id)
        if job_id is None:
            return
        hint = f"`tidegap jobs run {job_id}`"
        if record.status in ("queued", "scheduled"):
            hint = f"`tidegap queue run-now {record.task_id}` or {hint}"
        raise RuntimeError(
            f"{op}: task {record.task_id!r} is a run of job {job_id!r}, and only "
            f"the Node daemon runs jobs; use {hint}"
        )

    async def _collect_batch_submit_candidates(
        self, adapters: dict[str, ProviderAdapter | None]
    ) -> list[TaskRecord]:
        """Scheduled provider-call tasks to route through a Batch API this
        tick: ``prefer_batch`` is not False, an adapter with a real
        ``dispatch_batch`` exists, a ``deadline`` is persisted, and
        ``deadline - now > 24h``. Legacy rows with no persisted deadline
        are skipped (they fall through to the sync due-sweep), never
        errored.
        """
        now = _now_utc()
        out: list[TaskRecord] = []
        seen: set[str] = set()

        def consider(record: TaskRecord) -> None:
            # The cached row has no ``not_before``: the claim reads it.
            if record.task_id in seen or not _is_batch_candidate(record, adapters, now, None):
                return
            seen.add(record.task_id)
            out.append(record)

        for record in list(self._tasks.values()):
            consider(record)
        if self._store is not None and self._connected:
            for record in await self._store.list_by_status("scheduled"):
                if record.task_id in seen:
                    continue
                self._tasks[record.task_id] = record
                consider(record)
        return out

    async def _collect_submitted_candidates(
        self, exclude: set[str] | None = None
    ) -> list[TaskRecord]:
        """Every ``submitted`` provider-call task awaiting batch results.

        ``exclude`` skips tasks submitted earlier in the same tick (submit
        and poll are distinct ticks by design) and job runs held for the
        Node daemon.
        """
        exclude = exclude or set()
        out: list[TaskRecord] = []
        seen: set[str] = set()
        for record in list(self._tasks.values()):
            if record.task_id in exclude:
                continue
            if record.status != "submitted":
                continue
            if not record.batch_id:
                continue
            out.append(record)
            seen.add(record.task_id)
        if self._store is not None and self._connected:
            for record in await self._store.list_by_status("submitted"):
                if record.task_id in exclude or record.task_id in seen:
                    continue
                if not record.batch_id:
                    continue
                self._tasks[record.task_id] = record
                out.append(record)
        return out

    async def cancel_task(self, task_id: str) -> TaskRecord:
        """Cancel a queued or scheduled task. Idempotent.

        If the task is already ``completed`` / ``failed`` / ``cancelled``
        this is a no-op; the current record is returned. Raises
        :class:`KeyError` only if the task id doesn't exist.

        Awaiters of :meth:`defer` are rejected with
        :class:`TaskCancelledError` — a plain :class:`Exception`, never
        :class:`asyncio.CancelledError` (which would bypass ``except
        Exception`` in the caller, mark the *caller's* task as cancelled,
        and unwind ``TaskGroup``\\ s).

        Cancelling a ``running`` task is best-effort: a provider call
        already in flight may still complete on the wire. The dispatcher's
        result write is compare-and-set on ``running``, so a cancelled
        task's late result is dropped and never written over the cancelled
        ledger row.

        The write is compare-and-set on the status read (the TS
        ``cancelTask``): when another process moved the row meanwhile, the
        cancel reads it again and tries once more, then returns the row as
        the ledger holds it.
        """
        for _attempt in range(2):
            record = await self._lookup_record(task_id)
            if record is None:
                raise KeyError(f"cancel_task: task {task_id!r} not found")
            # Idempotent on terminal states.
            if record.status in _TERMINAL_EVENT_KINDS:
                return record
            if await self._cancel_once(record):
                return record
        record = await self._lookup_record(task_id)
        if record is None:
            raise KeyError(f"cancel_task: task {task_id!r} not found")
        return record

    async def _cancel_once(self, record: TaskRecord) -> bool:
        """One compare-and-set cancel of an unfinished row; ``False`` on a miss."""
        task_id = record.task_id
        read_status = record.status
        if record.status == "submitted":
            # The task is already in flight at the provider's Batch API.
            # cancel_task takes no adapters, so we cannot issue a
            # provider-side cancel — mark it cancelled locally and warn
            # that the batch may still run and bill. (Trivial provider
            # cancel is deferred: the vendor batch-cancel endpoints are
            # best-effort and racy against completion.)
            _log.warning(
                "[tidegap/scheduler] cancel_task: task %s was submitted to the "
                "provider's Batch API (batch id %s); marking cancelled locally, "
                "but the provider-side batch may still run and bill",
                task_id,
                record.batch_id or "unknown",
            )

        # Mark cancelled FIRST, so an in-flight dispatch (this process or
        # another via the shared store) sees the cancellation when it
        # re-checks before finalizing, and its late result is dropped
        # instead of overwriting the cancelled ledger row (§1.2).
        unwritten = replace(record)
        record.status = "cancelled"
        record.completed_at = _iso_utc(_now_utc())
        # Terminal transition: redact secrets out of the persisted body so
        # the ledger does not retain raw prompts forever (§0.8).
        record.body_json = _redact_body_json(record.body_json)
        try:
            if not await self._write_if(record, (read_status,)):
                return False
        except Exception:
            # The write failed (a busy ledger): the cached copy must not
            # claim a cancel the ledger does not hold, or a dispatch in
            # this process would drop its result and hang the awaiter.
            _copy_fields(record, unwritten)
            raise
        # Reject any pending resolver so awaiters get a clear error.
        # TaskCancelledError is a plain Exception (see errors.py) — never
        # asyncio.CancelledError, which would cancel the *caller*.
        resolver = self._resolvers.pop(task_id, None)
        if resolver is not None:
            resolver.reject(TaskCancelledError(task_id))
        self._bodies.pop(task_id, None)

        # Stop any pending in-process timer (best-effort for a body that
        # is already running — see the dispatcher's cancelled re-check).
        sched_task = self._schedules.pop(task_id, None)
        if sched_task is not None and not sched_task.done():
            sched_task.cancel()
            await asyncio.gather(sched_task, return_exceptions=True)
        return True

    async def expedite_task(
        self,
        task_id: str,
        adapters: dict[str, ProviderAdapter | None] | None = None,
    ) -> TaskRecord:
        """Dispatch a scheduled provider-call task immediately.

        Cancels any in-flight asyncio sleep, atomically claims the row,
        and runs the provider call with the current-hour intensity from
        a fresh forecast. The resulting receipt's ``intensity_source``
        is set to ``"expedited"``.

        Closure-based tasks (those enqueued via :meth:`defer` /
        :meth:`enqueue`) cannot be expedited because they need their
        original in-process closure; expedite is provider-call only. A job
        run is refused and left as it is: only the Node daemon runs jobs.
        """
        self._refuse_closed("expedite_task")
        adapters = adapters or {}
        record = await self._lookup_record(task_id)
        if record is None:
            raise KeyError(f"expedite_task: task {task_id!r} not found")
        if not record.body_json:
            raise RuntimeError(
                f"expedite_task: task {task_id!r} has no body_json; "
                "expedite is only valid for tasks enqueued via enqueue_provider_call"
            )
        await self._refuse_job_run("expedite_task", record)
        if _is_command_body(record.body_json):
            raise RuntimeError(
                f"expedite_task: task {task_id!r} runs a shell command, which only "
                "the tidegap tick runs; use run now instead"
            )
        if record.status == "submitted":
            raise RuntimeError(
                f"expedite_task: task {task_id!r} is already submitted to the "
                f"provider's Batch API (batch id {record.batch_id or 'unknown'}); "
                "poll with tick / check_queue_status"
            )
        if record.status in ("running", "completed", "failed", "cancelled"):
            raise RuntimeError(
                f"expedite_task: task {task_id!r} is {record.status!r}, "
                "only queued/scheduled tasks can be expedited"
            )

        # Cancel any in-process sleep timer.
        sched_task = self._schedules.pop(task_id, None)
        if sched_task is not None and not sched_task.done():
            sched_task.cancel()
            try:  # noqa: SIM105
                await sched_task
            except (asyncio.CancelledError, Exception):
                pass

        # Force the scheduled_for to "now" so the claim and subsequent
        # tick semantics line up, then atomically claim. Both writes are
        # compare-and-set: if a concurrent process (e.g. the cron tick)
        # claimed or finished the row since our read, do NOT dispatch a
        # second (double-billed) provider call. The run-now marker goes in
        # the first write, so a tick that takes the row between the two
        # runs it through the sync call, never the Batch API (TS ``runNow``).
        record.scheduled_for = _iso_utc(_now_utc())
        record.status = "scheduled"
        record.intensity_source = "expedited"
        if not await self._write_if(record, _PENDING_STATUSES) or not (
            await self._claim_for_dispatch(record)
        ):
            raise RuntimeError(
                f"task {task_id} was just claimed by another process (racing tick?)"
            )
        await self._dispatch_provider_call(
            record, adapters, intensity_source_override="expedited"
        )
        return self._tasks[task_id]

    async def update_deadline(
        self, task_id: str, new_deadline: str | datetime
    ) -> TaskRecord:
        """Reschedule a queued / scheduled task against a new deadline.

        Raises
        ------
        InvalidDeadlineError
            If ``new_deadline`` cannot be parsed or is in the past.
        KeyError
            If ``task_id`` is unknown.
        RuntimeError
            If the task is ``running`` or already in a terminal state.
        """
        deadline = normalize_deadline(new_deadline)
        record = await self._lookup_record(task_id)
        if record is None:
            raise KeyError(f"update_deadline: task {task_id!r} not found")

        def refused(status: str) -> RuntimeError:
            return RuntimeError(
                f"update_deadline: task {task_id!r} is {status!r}, "
                "only queued/scheduled tasks can be re-scheduled"
            )

        if record.status not in ("queued", "scheduled"):
            raise refused(record.status)

        # Cancel any in-flight in-process timer; we'll re-arm below.
        sched_task = self._schedules.pop(task_id, None)
        if sched_task is not None and not sched_task.done():
            sched_task.cancel()
            try:  # noqa: SIM105
                await sched_task
            except (asyncio.CancelledError, Exception):
                pass

        record.deadline = _iso_utc(deadline)
        if record.body_json:
            # Provider-call task: re-pick a window but do NOT spin up an
            # in-process timer. Driven by tick(). One compare-and-set write
            # with the window, as the TS ``updateDeadline``: an interim
            # ``queued`` row reads as stranded to another process's sweep.
            if not await self._schedule_provider_call(task_id, deadline):
                raise refused(record.status)
            return self._tasks[task_id]

        # Closure task: reset to "queued" before re-scoring so a transient
        # observer sees a coherent state transition. Compare-and-set on the
        # pending statuses: a row another process claimed or finished since
        # our read is refused, not moved back to the queue.
        record.status = "queued"
        record.scheduled_for = None
        if not await self._write_if(record, _PENDING_STATUSES):
            # The timer above is gone: a closure's awaiter is settled here.
            self._reject_missed_closure(task_id, record)
            raise refused(record.status)
        # Re-arm the in-process schedule loop.
        self._spawn_schedule(asyncio.get_running_loop(), task_id, deadline)
        return self._tasks[task_id]

    async def retry_task(
        self,
        task_id: str,
        adapters: dict[str, ProviderAdapter | None] | None = None,
    ) -> TaskRecord:
        """Re-dispatch a failed provider-call task via the expedite path.

        Only valid when ``status == "failed"``. The new receipt
        overwrites the old, and the retry starts a new attempt count (a
        ``rescheduled`` event with reason ``retry``). A job run is refused
        and stays ``failed``: only the Node daemon runs jobs. So is a row a
        Node forced stop failed during its Batch submit, and a lost Batch
        row: the provider may hold or have billed its batch. A ``command``
        or ``claude-code`` task is refused too: only the Node tick runs it,
        and ``tidegap queue retry <id>`` queues it there.
        """
        self._refuse_closed("retry_task")
        record = await self._lookup_record(task_id)
        if record is None:
            raise KeyError(f"retry_task: task {task_id!r} not found")
        if record.status != "failed":
            raise RuntimeError(
                f"retry_task: task {task_id!r} is {record.status!r}, only failed tasks can be retried"
            )
        if record.error == _BATCH_SUBMIT_INTERRUPTED_ERROR:
            # Before the job-run refusal: the job does not retry this run either.
            raise RuntimeError(
                f"retry_task: task {task_id!r} stopped during its Batch submit, and "
                "the provider may have accepted the batch; a retry could run and "
                "bill it twice, so check the provider's batch list and enqueue the "
                "task again only if no batch exists"
            )
        if _is_batch_lost_error(record.error):
            raise RuntimeError(
                f"retry_task: task {task_id!r} lost its batch: its poll still failed "
                "a day after the deadline, and the batch may have run and been "
                "billed; a retry could run and bill it twice, so check the "
                "provider's batch list and enqueue the task again only if the "
                "batch has no result"
            )
        if not record.body_json:
            raise RuntimeError(
                f"retry_task: task {task_id!r} has no body_json; "
                "only provider-call tasks can be retried"
            )
        await self._refuse_job_run("retry_task", record)
        provider = _body_provider(record.body_json)
        if provider in _TS_ONLY_PROVIDERS:
            what = "a shell command" if provider == "command" else "Claude Code"
            raise RuntimeError(
                f"retry_task: task {task_id!r} runs {what}, which only the tidegap tick "
                f"runs; queue it again there with: tidegap queue retry {task_id}"
            )
        # Clear failure metadata before re-running. Due now, as the TS
        # ``retryWrite``: a ``queued`` row reads as stranded to a sweep.
        record.status = "scheduled"
        record.scheduled_for = _iso_utc(_now_utc())
        record.error = None
        record.completed_at = None
        record.receipt = None
        record.intensity_source = None
        # A retry re-dispatches synchronously via the expedite path — clear
        # any stale batch_id from a prior batch attempt so the completed
        # row no longer points at a dead/failed batch.
        record.batch_id = None
        # Compare-and-set on ``failed``: a row another process retried or
        # claimed since our read is not run a second time.
        retried = ("rescheduled", {"reason": "retry"})
        # No earliest start: the last automatic attempt's ``retry_at`` is stale (the TS ``retryWrite``).
        if not await self._write_if(record, ("failed",), not_before=None, event=retried):
            raise RuntimeError(
                f"task {task_id} was just claimed by another process (racing tick?)"
            )
        self._attempts_without_ledger.pop(task_id, None)
        return await self.expedite_task(task_id, adapters)

    # ----- scheduling internals --------------------------------------- #

    async def _schedule(self, task_id: str, deadline: datetime) -> None:
        """Pick a window, sleep until it, then dispatch.

        Re-entrant: if ``asyncio.sleep`` is capped at ``_SLEEP_CHUNK_S``
        the method re-schedules itself, which lets long deadlines
        survive forecast updates and clock drift.
        """
        record = self._tasks.get(task_id)
        if record is None:
            return
        try:
            now = _now_utc()
            horizon_h = max(
                1,
                min(
                    MAX_HORIZON_HOURS,
                    int(((deadline - now).total_seconds() + 3599) // 3600),
                ),
            )
            forecast = await self._feed.fetch_forecast(record.region, horizon_h)
        except asyncio.CancelledError:
            raise
        except Exception as err:
            _log.warning("[tidegap/scheduler] forecast fetch failed: %s", err)
            # V20: distinguish first-schedule from hourly re-entry via the
            # committed window. On re-entry a transient feed failure must
            # NOT abandon the already-chosen clean window and dispatch
            # into an unknown (possibly dirty) hour.
            committed = (
                _parse_iso(record.scheduled_for) if record.scheduled_for else None
            )
            now = _now_utc()
            if committed is not None and committed > now and now <= deadline:
                # Keep the window: nap toward it and re-enter (the next
                # entry retries the fetch; when the window itself
                # arrives, the branch below dispatches).
                wait_s = (committed - now).total_seconds()
                await asyncio.sleep(min(_SLEEP_CHUNK_S, wait_s))
                await self._schedule(task_id, deadline)
                return
            if committed is not None:
                # The committed window has arrived (or the deadline would
                # otherwise be missed) — dispatch now, at the window.
                await self._dispatch(task_id, now, None)
                return
            # First schedule with no committed window — dispatch
            # immediately rather than miss the deadline entirely.
            await self._dispatch(task_id, now, None)
            return

        budget_g = record.carbon_budget_g
        if budget_g is not None:
            survivors = [
                e
                for e in forecast.entries
                if _intensity_to_grams(e.carbon_intensity_g_co2_per_kwh) <= budget_g
            ]
        else:
            survivors = list(forecast.entries)

        # Shared selection (§2.1): cleanest-tolerance-band tie-break with
        # the scheduler's rng, so committed closure tasks spread across the
        # clean band instead of all colliding on the single trough hour.
        selection = select_window(survivors, deadline, rng=self._rng)
        candidate = selection.chosen if selection is not None else None
        if candidate is None:
            if budget_g is not None and forecast.entries:
                cheapest = min(
                    forecast.entries,
                    key=lambda e: e.carbon_intensity_g_co2_per_kwh,
                )
                cheapest_g = _intensity_to_grams(cheapest.carbon_intensity_g_co2_per_kwh)
                if cheapest_g > budget_g:
                    await self._fail(
                        task_id, CarbonBudgetExceededError(cheapest_g, budget_g)
                    )
                    return
            # No usable window inside the deadline — dispatch immediately
            # rather than miss the deadline.
            await self._dispatch(task_id, _now_utc(), None)
            return

        target = _parse_iso(candidate.datetime)
        if target is None:
            await self._dispatch(task_id, _now_utc(), None)
            return
        if target <= _now_utc():
            # The chosen window is the *current* hour (its start is in
            # the past) — dispatch now, keeping the scored entry for the
            # receipt (§1.7).
            await self._dispatch(task_id, _now_utc(), candidate)
            return

        record.status = "scheduled"
        record.scheduled_for = candidate.datetime
        # Status only, as the TS ``schedule``: the closure lives in this
        # process, and no other writer plans its window.
        if not await self._write_if(record, _PENDING_STATUSES):
            # Cancelled from another process during the forecast fetch.
            self._reject_missed_closure(task_id, record)
            return

        wait_s = max(0.0, (target - _now_utc()).total_seconds())
        # Cap sleep so we re-evaluate on long horizons (clock drift,
        # forecast staleness). Re-entry handled below.
        if wait_s > _SLEEP_CHUNK_S:
            try:
                await asyncio.sleep(_SLEEP_CHUNK_S)
            except asyncio.CancelledError:
                raise
            await self._schedule(task_id, deadline)
            return

        try:
            await asyncio.sleep(wait_s)
        except asyncio.CancelledError:
            raise
        await self._dispatch(task_id, target, candidate)

    async def _fail(
        self,
        task_id: str,
        err: Exception,
        *,
        expected: tuple[str, ...] = _UNFINISHED_STATUSES,
        unchanged_since: Mapping[str, Any] | None = None,
    ) -> bool:
        """Fail a task: compare-and-set on ``expected``, the unfinished
        statuses by default (the TS ``failTask``), and with
        ``unchanged_since`` (the timing read before a forecast await) on the
        timing columns. Never overwrites a row another process finished,
        cancelled, claimed, planned or moved meanwhile; returns whether it
        wrote."""
        record = self._tasks.get(task_id)
        if record is None:
            return False
        # Never overwrite a terminal state (a completed = billed dispatch,
        # or an explicit cancellation) with "failed".
        if record.status in _TERMINAL_EVENT_KINDS:
            return False
        unwritten = replace(record)
        record.status = "failed"
        record.completed_at = _iso_utc(_now_utc())
        record.error = str(err)
        try:
            written = await self._write_if(record, expected, unchanged_since=unchanged_since)
        except Exception:
            # A busy ledger: the cached copy keeps what the ledger holds.
            _copy_fields(record, unwritten)
            raise
        if not written:
            self._reject_missed_closure(task_id, record)
            return False
        resolver = self._resolvers.pop(task_id, None)
        if resolver is not None:
            resolver.reject(err)
        self._bodies.pop(task_id, None)
        return True

    def _reject_missed_closure(self, task_id: str, record: TaskRecord) -> None:
        """A closure task's write missed: another process cancelled its row.
        Reject the awaiter with what the ledger now holds and drop the body,
        so ``defer()`` does not wait forever. A no-op for a provider call."""
        self._bodies.pop(task_id, None)
        resolver = self._resolvers.pop(task_id, None)
        if resolver is None:
            return
        if record.status == "cancelled":
            resolver.reject(TaskCancelledError(task_id))
        else:
            resolver.reject(RuntimeError(f"task {task_id} is {record.status}"))

    async def _timing_before_await(self, task_id: str) -> dict[str, Any] | None:
        """The stored timing columns before a forecast await (the TS
        ``before``): the write after it misses when another process ran
        the task now or pinned it meanwhile. None without a ledger row."""
        if self._store is None or not self._connected:
            return None
        return await self._store.timing_of(task_id)

    async def _dispatch(
        self,
        task_id: str,
        ran_at: datetime,
        forecast_entry: GridForecastEntry | None,
    ) -> None:
        record = self._tasks.get(task_id)
        body = self._bodies.get(task_id)
        if record is None or body is None:
            return
        record.status = "running"
        if not await self._write_if(record, _PENDING_STATUSES):
            # Cancelled (possibly from another process) before the window came.
            self._reject_missed_closure(task_id, record)
            return

        start = _now_utc()
        # The try/except is deliberately narrow: it covers ONLY the user's
        # task body. Once the body has succeeded, every piece of
        # bookkeeping below (intensity fetch, receipt build/sign, ledger
        # write) is fail-soft — a successful run must never be re-labelled
        # "failed" by its paperwork (§0.5).
        try:
            outcome = body()
            if asyncio.iscoroutine(outcome) or isinstance(outcome, Awaitable):
                result = await outcome
            else:
                result = outcome
        except asyncio.CancelledError:
            raise
        except Exception as err:
            record.status = "failed"
            record.completed_at = _iso_utc(_now_utc())
            record.error = str(err)
            await self._write_if(record, ("running",))
            resolver = self._resolvers.pop(task_id, None)
            if resolver is not None:
                resolver.reject(err)
            self._bodies.pop(task_id, None)
            return
        duration_ms = (_now_utc() - start).total_seconds() * 1000.0

        # The task may have been cancelled while the body was running —
        # the resolver was already rejected by cancel_task. Do not
        # overwrite the cancelled ledger row with a completed record +
        # late result (§1.2).
        if record.status == "cancelled":
            _log.warning(
                "[tidegap/scheduler] task %s was cancelled while running; "
                "dropping its late result",
                task_id,
            )
            self._bodies.pop(task_id, None)
            self._resolvers.pop(task_id, None)
            return

        # Mirror the TS dispatch: the scored forecast entry is the
        # *estimate*; the intensity observed when the task actually ran is
        # the *actual*. With no scored window (immediate fallback) the two
        # coincide. Closure tasks carry no model/token info, so both sides
        # use the legacy flat energy estimate and the numbers are
        # unchanged from pre-v0.11.
        if forecast_entry is not None:
            estimated_intensity_g: float | None = (
                forecast_entry.carbon_intensity_g_co2_per_kwh
            )
            source: str = "scored"
        else:
            estimated_intensity_g = None
            source = "current"
        actual_intensity_g: float | None = None
        grid_source: GridSource | None = None
        signal_type: GridSignalType | None = None
        try:
            (
                actual_intensity_g,
                grid_source,
                signal_type,
            ) = await self._fetch_current_intensity(record.region, ran_at)
        except asyncio.CancelledError:
            raise
        except Exception as err:
            _log.warning(
                "[tidegap/scheduler] intensity fetch for the receipt failed (%s); "
                "receipt falls back to the schedule-time estimate",
                err,
            )
        receipt: CarbonReceipt | None = None
        try:
            intensity_for_actual = (
                actual_intensity_g
                if actual_intensity_g is not None
                else estimated_intensity_g
            )
            actual_carbon = (
                _round_half_up(_intensity_to_grams(intensity_for_actual) * 10) / 10
                if intensity_for_actual is not None
                else 0.0
            )
            estimated_carbon = (
                _round_half_up(_intensity_to_grams(estimated_intensity_g) * 10) / 10
                if estimated_intensity_g is not None
                else actual_carbon
            )
            delta_pct = (
                _round_half_up(
                    ((actual_carbon - estimated_carbon) / estimated_carbon) * 1000
                )
                / 10
                if estimated_carbon > 0
                else 0.0
            )
            receipt = self._maybe_sign(
                CarbonReceipt(
                    task_id=task_id,
                    ran_at=_iso_utc(ran_at),
                    region=record.region,
                    estimated_carbon_g_co2=estimated_carbon,
                    actual_carbon_g_co2=actual_carbon,
                    delta_pct=delta_pct,
                    duration_ms=duration_ms,
                    # Provenance: the raw intensity + which feed produced
                    # it. Left None when the receipt-side fetch failed.
                    # Closure tasks have no model, so the energy
                    # coefficients are the flat legacy fallback tier.
                    intensity_g_co2_per_kwh=actual_intensity_g,
                    grid_source=grid_source,
                    signal_type=signal_type,
                    energy_source="fallback",
                    energy_resolution="default",
                )
            )
        except Exception as err:
            _log.warning(
                "[tidegap/scheduler] failed to build the carbon receipt for %s: %s; "
                "task stays completed without a receipt",
                task_id,
                err,
            )
        record.status = "completed"
        record.completed_at = _iso_utc(_now_utc())
        record.result = result
        record.receipt = receipt
        record.intensity_source = source  # type: ignore[assignment]
        # The body ran in this process, so its awaiter still gets the result
        # (as in the TS core); a row another process cancelled meanwhile
        # keeps its cancel.
        await self._store_result(record, "while running; its result is not stored")

        resolver = self._resolvers.pop(task_id, None)
        if resolver is not None:
            resolver.resolve(result)
        self._bodies.pop(task_id, None)

    async def _fetch_current_intensity(
        self, region: str, at: datetime
    ) -> tuple[float, GridSource, GridSignalType | None]:
        """Look up the intensity figure (and its feed provenance) used
        for the actual side of a receipt: re-fetch the forecast and pick
        the entry closest to the moment the task ran.
        """
        forecast: GridForecast = await self._feed.fetch_forecast(region, 24)
        target = at.timestamp()
        best: GridForecastEntry | None = None
        best_delta = float("inf")
        for entry in forecast.entries:
            t = _parse_iso(entry.datetime)
            if t is None:
                continue
            d = abs(t.timestamp() - target)
            if d < best_delta:
                best = entry
                best_delta = d
        intensity = best.carbon_intensity_g_co2_per_kwh if best is not None else 400.0
        # Prefer the chosen entry's signal (WattTime sets it per-entry),
        # fall back to the forecast-level marker.
        signal_type = (
            best.signal_type if best is not None and best.signal_type is not None
            else forecast.signal_type
        )
        return intensity, forecast.source, signal_type

    # ----- v0.5 helpers ------------------------------------------------ #

    async def _lookup_record(self, task_id: str) -> TaskRecord | None:
        """Find a task by id for a cancel, expedite, reschedule or retry.

        A provider-call row is read from the ledger when one is connected:
        another process (the Node daemon) may have run, failed or claimed
        it since this process cached it, and a check on the stale copy
        would run it again. A closure task keeps its in-memory record (its
        closure lives in this process). An id this process has not seen
        comes from the ledger.
        """
        record = self._tasks.get(task_id)
        if self._store is not None and self._connected and (record is None or record.body_json):
            persisted = await self._store.load(task_id)
            if persisted is not None:
                self._tasks[task_id] = persisted
                return persisted
        return record

    async def _write_if(
        self,
        record: TaskRecord,
        expected: Sequence[str],
        *,
        unchanged_since: Mapping[str, Any] | None = None,
        not_before: str | object | None = _KEEP,
        event: tuple[str, Mapping[str, Any]] | None = None,
        insert_if_absent: bool | None = None,
    ) -> bool:
        """Compare-and-set write of ``record`` (batch 27 KTD6), the TS
        ``writeIf``: the ledger row takes ``record`` only while its status is
        in ``expected`` (and, with ``unchanged_since``, its timing columns
        are unchanged). On a miss nothing is written, ``record`` is reloaded
        from the ledger in place, and ``False`` is returned. Without a
        ledger the write always succeeds. A closure row of this process is
        inserted when the ledger has none yet; ``insert_if_absent=False``
        says the row is another process's.
        """
        self._tasks[record.task_id] = record
        if self._store is None or not self._connected:
            return True
        closure = record.body_json is None if insert_if_absent is None else insert_if_absent
        if await self._store.transition_if(
            record,
            expected,
            unchanged_since,
            insert_if_absent=closure,
            created=_closure_created(record) if closure else None,
            not_before=not_before,
            event=event,
        ):
            return True
        current = await self._store.load(record.task_id)
        if current is not None:
            _copy_fields(record, current)
        return False

    def _settings(self) -> RunLimitSettings:
        """The run-limit settings now; a reader that raises gives none (the
        stored values and the defaults apply)."""
        try:
            return self._run_limits()
        except Exception as err:
            _log.warning("[tidegap/scheduler] could not read the run limits: %s", err)
            return RunLimitSettings()

    def _limits_details(self, body_json: str | None) -> dict[str, Any]:
        """The ``limits`` details of a run of ``body_json`` that starts now."""
        try:
            spec = json.loads(body_json) if body_json else None
        except ValueError:
            spec = None
        if not isinstance(spec, dict):
            return {}
        return run_limits_details(resolve_task_run_limits(spec, self._settings()))

    async def _claim_for_dispatch(
        self,
        record: TaskRecord,
        *,
        ready: Callable[[TaskRecord, str | None], bool] | None = None,
    ) -> bool:
        """Atomic row-level claim: scheduled → running. Wins exactly once.

        When SQLite-backed, defer to the store's
        :meth:`_TaskStore.claim_scheduled` which uses a single
        ``UPDATE ... WHERE status = 'scheduled'`` and reports its
        ``rowcount``; ``ready`` checks the row it reads in the same
        transaction, and that row, won or not, is copied into ``record``
        (the cache then holds what the ledger holds). When in-memory only,
        falls back to a status check guarded by the asyncio cooperative
        scheduler.
        """
        if self._store is not None and self._connected:
            won = await self._store.claim_scheduled(
                record.task_id, limits=self._limits_details, ready=ready, into=record
            )
            self._tasks[record.task_id] = record
            return won
        # In-memory only: cooperative-scheduling check is sufficient.
        current = self._tasks.get(record.task_id)
        if current is None or current.status != "scheduled":
            return False
        current.status = "running"
        self._tasks[record.task_id] = current
        return True

    async def _schedule_provider_call(
        self, task_id: str, deadline: datetime
    ) -> bool:
        """Pick a carbon window for a provider-call task.

        Unlike :meth:`_schedule`, does **not** register an in-process
        timer — provider-call tasks are dispatched exclusively by
        :meth:`tick`. We still write ``status = "scheduled"`` +
        ``scheduled_for`` so the ledger reflects the chosen window and
        so a later ``tick`` can compare against ``now``.

        Every write is compare-and-set on the pending statuses and on the
        timing columns read before the forecast await (the TS
        ``scheduleProviderCall``). Returns ``False`` when another process
        moved the row on meanwhile: nothing is written and the cached
        record is reloaded.
        """
        record = self._tasks.get(task_id)
        if record is None:
            return False
        before = await self._timing_before_await(task_id)

        # Parse spec.model out of the persisted body so the per-model
        # energy coefficients (v0.10) factor into both the budget filter
        # and the estimated-carbon projection recorded on the task. The
        # window is chosen ONCE below, BEFORE provider scoring; routing may
        # overwrite the model afterward (ROADMAP item 1).
        spec_model = _spec_model_from_body(record.body_json)

        try:
            now = _now_utc()
            horizon_h = max(
                1,
                min(
                    MAX_HORIZON_HOURS,
                    int(((deadline - now).total_seconds() + 3599) // 3600),
                ),
            )
            forecast = await self._feed.fetch_forecast(record.region, horizon_h)
        except asyncio.CancelledError:
            raise
        except Exception as err:
            _log.warning(
                "[tidegap/scheduler] forecast fetch failed for %s: %s", task_id, err
            )
            # Schedule for "now" so the next tick picks it up.
            record.status = "scheduled"
            record.scheduled_for = _iso_utc(_now_utc())
            return await self._write_if(record, _PENDING_STATUSES, unchanged_since=before)

        budget_g = record.carbon_budget_g
        if budget_g is not None:
            survivors = [
                e
                for e in forecast.entries
                if _intensity_to_grams(
                    e.carbon_intensity_g_co2_per_kwh, model=spec_model
                )
                <= budget_g
            ]
        else:
            survivors = list(forecast.entries)

        # Shared selection (§2.1): same cleanest-tolerance-band tie-break as
        # the recommend path, so committed provider-call tasks spread too.
        selection = select_window(survivors, deadline, rng=self._rng)
        candidate = selection.chosen if selection is not None else None
        if candidate is None:
            if budget_g is not None and forecast.entries:
                cheapest = min(
                    forecast.entries,
                    key=lambda e: e.carbon_intensity_g_co2_per_kwh,
                )
                cheapest_g = _intensity_to_grams(
                    cheapest.carbon_intensity_g_co2_per_kwh, model=spec_model
                )
                if cheapest_g > budget_g:
                    # Pending only, timing unchanged: a row another
                    # process claimed, rescheduled or pinned during the
                    # forecast await keeps that write.
                    return await self._fail(
                        task_id,
                        CarbonBudgetExceededError(cheapest_g, budget_g),
                        expected=_PENDING_STATUSES,
                        unchanged_since=before,
                    )
            # No usable window — schedule for "now" so the next tick runs it.
            # Route (if a candidate list was supplied) against the current-hour
            # intensity (ROADMAP item 1).
            record.status = "scheduled"
            record.scheduled_for = _iso_utc(_now_utc())
            now_intensity = (
                forecast.entries[0].carbon_intensity_g_co2_per_kwh
                if forecast.entries
                else None
            )
            routed_model_now = (
                self._apply_routing_if_needed(record, deadline, now_intensity)
                if now_intensity is not None
                else spec_model
            )
            if now_intensity is not None:
                record.estimated_carbon_g_co2 = (
                    _round_half_up(
                        _intensity_to_grams(now_intensity, model=routed_model_now) * 10
                    )
                    / 10
                )
            return await self._write_if(record, _PENDING_STATUSES, unchanged_since=before)

        record.status = "scheduled"
        # A candidate whose hour started in the past is the *current*
        # hour — schedule for "now" so the very next tick dispatches
        # immediately (§1.7).
        candidate_at = _parse_iso(candidate.datetime)
        record.scheduled_for = (
            _iso_utc(_now_utc())
            if candidate_at is not None and candidate_at <= _now_utc()
            else candidate.datetime
        )
        # Cross-provider routing (ROADMAP item 1): the window `candidate` was
        # chosen ONCE above; now score the caller's candidates at that
        # window's intensity, overwrite the spec's provider/model with the
        # winner, and record the decision. No-op unless >= 2 candidates.
        routed_model = self._apply_routing_if_needed(
            record, deadline, candidate.carbon_intensity_g_co2_per_kwh
        )
        record.estimated_carbon_g_co2 = (
            _round_half_up(
                _intensity_to_grams(
                    candidate.carbon_intensity_g_co2_per_kwh, model=routed_model
                )
                * 10
            )
            / 10
        )
        return await self._write_if(record, _PENDING_STATUSES, unchanged_since=before)

    def _apply_routing_if_needed(
        self,
        record: TaskRecord,
        deadline: datetime,
        intensity_for_scoring: float,
    ) -> str | None:
        """Cross-provider routing (ROADMAP item 1). When the persisted body
        carries >= 2 candidates, score them at ``intensity_for_scoring`` (the
        already-chosen window's intensity), overwrite ``provider``/``model``
        in ``body_json`` with the winner, and stash the full decision on
        ``record.routing_decision`` (camelCase, byte-identical to the TS
        port). Returns the model that should drive the estimated-carbon
        figure (the routed winner, or the body's own model when routing did
        not run). A missing price raises loudly (``MissingPriceError``) —
        which fails the task at schedule time, by design.
        """
        if not record.body_json:
            return _spec_model_from_body(record.body_json)
        try:
            body = normalize_body(json.loads(record.body_json))
        except (TypeError, ValueError):
            return _spec_model_from_body(record.body_json)
        if body is None:
            return None
        raw_candidates = body.get("candidates")
        spec_model = body.get("model") if isinstance(body.get("model"), str) else None
        if not isinstance(raw_candidates, list) or len(raw_candidates) < 2:
            return spec_model
        candidates = parse_candidates(raw_candidates)
        now = _now_utc()
        batch_eligible = (deadline - now) > timedelta(hours=24)
        weights = body["route_weights"]
        decision = score_candidates(
            candidates,
            intensity_for_scoring,
            weights=weights,
            batch_eligible=batch_eligible,
            rng=self._rng,
        )
        chosen = next(
            (
                c
                for c in decision.considered
                if candidate_id(c.provider, c.model) == decision.chosen
            ),
            None,
        )
        if chosen is not None:
            body["provider"] = chosen.provider
            body["model"] = chosen.model
            record.body_json = json.dumps(body)
        record.routing_decision = decision.to_camel_dict()
        return chosen.model if chosen is not None else spec_model

    async def _dispatch_provider_call(
        self,
        record: TaskRecord,
        adapters: dict[str, ProviderAdapter | None],
        *,
        intensity_source_override: str | None = None,
    ) -> TickResultEntry:
        """Run one provider-call task against an adapter.

        Assumes the caller already won the atomic claim (i.e.
        ``record.status == "running"``). Persists the receipt or the
        failure, mutates the in-memory record, and returns a
        :class:`TickResultEntry`.
        """
        task_id = record.task_id
        if record.body_json is None:
            msg = "_dispatch_provider_call: missing body_json"
            return await self._fail_running(
                record, msg, {"permanent": True}, expected=_UNFINISHED_STATUSES
            )

        try:
            raw = json.loads(record.body_json)
        except (TypeError, ValueError) as err:
            msg = f"tick: corrupt body_json: {err}"
            return await self._fail_running(
                record, msg, {"permanent": True}, expected=_UNFINISHED_STATUSES
            )

        try:
            spec = ProviderCallSpec.from_dict(raw)
        except ValueError as err:
            msg = f"tick: invalid provider_call spec: {err}"
            return await self._fail_running(
                record, msg, {"permanent": True}, expected=_UNFINISHED_STATUSES
            )

        if spec.type != "provider_call":
            msg = "tick: body is not a provider_call spec"
            return await self._fail_running(
                record, msg, {"permanent": True}, expected=_UNFINISHED_STATUSES
            )

        # Cross-provider routing fallback (ROADMAP item 1): when a routing
        # decision is attached, dispatch the highest-scoring candidate whose
        # adapter is actually configured AND ready. If the originally chosen
        # candidate is unavailable, fall through to the next-best scored one
        # and record the fallback on the receipt.
        adapter = adapters.get(spec.provider)
        routing = record.routing_decision
        if routing:
            considered = routing.get("considered", [])
            ordered = sorted(considered, key=lambda c: c["score"])

            def _adapter_ready(provider: str) -> bool:
                a = adapters.get(provider)
                # Presence in the adapters dict IS the readiness signal in the
                # Python port (adapters are constructed only when configured);
                # honor an explicit ``ready`` attribute if a host sets one.
                return a is not None and bool(getattr(a, "ready", True))

            picked = next(
                (c for c in ordered if _adapter_ready(c["provider"])),
                None,
            )
            if picked is None:
                ids = ", ".join(
                    candidate_id(c["provider"], c["model"]) for c in considered
                )
                msg = (
                    "tick: no configured/ready adapter for any routing candidate "
                    f"({ids})"
                )
                return await self._fail_running(
                    record, msg, {"permanent": True}, expected=_UNFINISHED_STATUSES
                )
            picked_id = candidate_id(picked["provider"], picked["model"])
            if picked_id != routing.get("chosen"):
                new_routing = dict(routing)
                new_routing["fallbackFrom"] = routing.get("chosen")
                new_routing["chosen"] = picked_id
                new_routing["reasoning"] = (
                    f"{routing.get('reasoning', '')} — dispatch fell back to "
                    f"{picked_id} (originally {routing.get('chosen')} unavailable "
                    "/ missing key)"
                )
                record.routing_decision = new_routing
                spec.provider = picked["provider"]
                spec.model = picked["model"]
            adapter = adapters.get(picked["provider"])

        if adapter is None:
            msg = f"tick: no adapter configured for provider {spec.provider!r}"
            return await self._fail_running(
                record, msg, {"permanent": True}, expected=_UNFINISHED_STATUSES
            )

        # A cancel that landed after the claim wins: make no call (the TS
        # pre-call ``writeIf(..., ["running", "scheduled"])``). The routed
        # fallback of a failed Batch submit reaches here after its backoff.
        # Without a ledger, a cancel in this process marks the record itself.
        if record.status in ("running", "scheduled"):
            record.status = "running"
            try:
                still_ours = await self._write_if(record, ("running", "scheduled"))
            except Exception as err:
                _log.warning(
                    "[tidegap/scheduler] failed to persist running status for %s: %s",
                    task_id,
                    err,
                )
                still_ours = True
        else:
            still_ours = False
        if not still_ours:
            return TickResultEntry(
                task_id=task_id,
                status="failed",
                error=f"task was {record.status} before dispatch; not sent",
            )

        start = _now_utc()
        ran_at = start

        # Batch routing (deadline > 24h) is handled by the dedicated
        # submit/poll sweeps in tick(); by the time a task reaches this
        # sync due-sweep it is a genuine synchronous call.

        # Build adapter DispatchOptions.
        from .providers.base import DispatchOptions  # local import to avoid cycle

        routed_spec = {**raw, "provider": spec.provider}
        routed_limits = resolve_task_run_limits(routed_spec, self._settings())
        limit = routed_limits.get("llm_timeout")
        if spec.provider != raw.get("provider") and self._store is not None and self._connected:
            # The claim recorded the stored provider's limits; the routing
            # fallback runs another provider, whose limits the run gets.
            try:
                await self._store.set_dispatched_limits(task_id, run_limits_details(routed_limits))
            except Exception as err:
                _log.warning("[tidegap/scheduler] could not record the limits of %s: %s", task_id, err)
        limit_ms = limit.value if limit is not None else None
        opts = DispatchOptions(
            max_tokens=spec.max_tokens,
            system=spec.system_prompt,
            extra={"temperature": spec.temperature}
            if spec.temperature is not None
            else {},
            timeout_s=None if limit_ms is None else ("none" if limit_ms == "none" else limit_ms / 1000),
        )

        # The try/except is deliberately narrow: it covers ONLY the
        # (billed) provider call. Everything after a successful call —
        # intensity fetch, receipt build/sign, ledger write, output file
        # — is fail-soft: a paid dispatch must NEVER be re-labelled
        # "failed" (a retry would bill the provider a second time), and
        # a post-success exception must never strand a zombie "running"
        # row, hang the defer() awaiter, or crash tick() (§0.5-PY).
        try:
            result_obj: Any = await _retry_with_backoff(
                lambda: _within_llm_limit(
                    spec.provider, limit_ms, adapter.dispatch(spec.model, spec.prompt, opts)
                )
            )
        except asyncio.CancelledError:
            raise
        except Exception as err:
            # A cancel from another process during the call keeps its cancel.
            return await self._fail_running(record, str(err), _failure_facts(err))
        duration_ms = (_now_utc() - start).total_seconds() * 1000.0

        # Without a ledger, a cancel in this process during the call marks
        # the record itself. With one, the compare-and-set result write
        # below drops the result of a row another writer moved (§1.2).
        if record.status == "cancelled":
            _log.warning(
                "[tidegap/scheduler] task %s was cancelled while running; "
                "dropping its late result",
                task_id,
            )
            return TickResultEntry(
                task_id=task_id,
                status="failed",
                error="task was cancelled while running; late result dropped",
            )

        intensity_g: float | None = None
        grid_source: GridSource | None = None
        signal_type: GridSignalType | None = None
        try:
            (
                intensity_g,
                grid_source,
                signal_type,
            ) = await self._fetch_current_intensity(record.region, ran_at)
        except asyncio.CancelledError:
            raise
        except Exception as err:
            _log.warning(
                "[tidegap/scheduler] intensity fetch for the receipt failed (%s); "
                "receipt falls back to the schedule-time estimate",
                err,
            )
        # A run-now row keeps its ``expedited`` marker on the completed
        # record, as on the Node tick.
        source = intensity_source_override or (
            "expedited" if record.intensity_source == "expedited" else "scored"
        )
        # Re-estimate energy with the real token counts the provider
        # reported so the receipt reflects this specific call rather than
        # a typical task at this model. The batch path returns a handle
        # with no usage, so tokens fall back to the per-model typical
        # estimate. ``estimated_carbon_g_co2`` was projected at schedule
        # time; the delta is the forecast drift between then and now.
        # A count that is absent, not a number, negative, not finite or beyond
        # the range of a double is unreported: billed at the typical count and
        # left out (KTD2).
        counts = single_model_counts(
            getattr(result_obj, "input_tokens", None),
            getattr(result_obj, "output_tokens", None),
            partial_input_tokens=getattr(result_obj, "partial_input_tokens", None),
        )
        model_usage = getattr(result_obj, "model_usage", None)
        receipt: CarbonReceipt | None = None
        try:
            # A run that used two or more models is billed model by model
            # (KTD7); the totals, the dominant model and the weakest tiers
            # come from the bill. Otherwise the token counts are billed
            # under one model, as before.
            bill = bill_model_usage(intensity_g, model_usage) if model_usage else None
            actual_model = (
                bill.model if bill else getattr(result_obj, "model", None) or spec.model
            )
            total_tokens = bill.total_tokens if bill is not None else counts.total_tokens
            token_counts = bill.token_counts if bill is not None else counts.token_counts
            if intensity_g is None:
                actual_carbon = record.estimated_carbon_g_co2 or 0.0
            else:
                grams = (
                    bill.carbon_g_co2
                    if bill is not None and bill.carbon_g_co2 is not None
                    else _intensity_to_grams(
                        intensity_g,
                        model=actual_model,
                        input_tokens=counts.input_tokens,
                        output_tokens=counts.output_tokens,
                    )
                )
                actual_carbon = _round_half_up(grams * 10) / 10
            estimated_carbon = (
                record.estimated_carbon_g_co2
                if record.estimated_carbon_g_co2 is not None
                else actual_carbon
            )
            delta_pct = (
                _round_half_up(
                    ((actual_carbon - estimated_carbon) / estimated_carbon) * 1000
                )
                / 10
                if estimated_carbon > 0
                else 0.0
            )
            receipt = self._maybe_sign(
                CarbonReceipt(
                    task_id=task_id,
                    ran_at=_iso_utc(ran_at),
                    region=record.region,
                    estimated_carbon_g_co2=estimated_carbon,
                    actual_carbon_g_co2=actual_carbon,
                    delta_pct=delta_pct,
                    # Record what actually ran (the adapter's result), not
                    # just what was requested — a runtime bridge may run a
                    # different model than spec.model. The batch path has
                    # no usage.
                    provider=getattr(result_obj, "provider", None) or spec.provider,
                    model=actual_model,
                    duration_ms=duration_ms,
                    prompt=_redact_prompt(spec.prompt, spec.redact_in_receipt),
                    total_tokens=total_tokens,
                    # Provenance (v0.12): the raw intensity, which feed
                    # produced it ("mock" = synthetic), and the confidence
                    # tier of the per-model energy coefficients. None
                    # intensity/grid_source means the receipt-side fetch
                    # failed and the actual side reuses the schedule-time
                    # estimate.
                    intensity_g_co2_per_kwh=intensity_g,
                    grid_source=grid_source,
                    signal_type=signal_type,
                    energy_source=(
                        bill.energy_source
                        if bill
                        else resolve_model_energy(actual_model).coeffs.source
                    ),
                    energy_resolution=(
                        bill.energy_resolution
                        if bill
                        else resolve_model_energy(actual_model).tier
                    ),
                    # Cross-provider routing provenance (ROADMAP item 1): the
                    # scored candidate list, weights, chosen id (+ any dispatch
                    # fallbackFrom). Inside the signed payload; omitted when
                    # routing was not used.
                    routing=record.routing_decision,
                    # Per-model breakdown (KTD5): inside the signed payload;
                    # None for a single-model run, whose receipt is unchanged.
                    models=bill.models if bill else None,
                    # Signed; None when every count was reported in full, so
                    # such a receipt keeps its canonical bytes (KTD1).
                    token_counts=token_counts,
                )
            )
        except Exception as err:
            _log.warning(
                "[tidegap/scheduler] failed to build the carbon receipt for %s: %s; "
                "task stays completed without a receipt",
                task_id,
                err,
            )
        record.status = "completed"
        record.completed_at = _iso_utc(_now_utc())
        record.result = _result_to_serializable(result_obj)
        record.receipt = receipt
        record.intensity_source = source  # type: ignore[assignment]
        # Terminal transition: redact secrets out of the persisted body.
        # The original (unredacted) body was needed up to this point so
        # the live dispatch used the caller's exact prompt; the ledger
        # keeps only the redacted form. (Failed tasks intentionally keep
        # the original body — retry_task must re-dispatch the exact
        # prompt.)
        record.body_json = _redact_body_json(record.body_json)
        dropped = await self._store_result(record, "while running; late result dropped")
        if dropped is not None:
            return dropped
        if spec.output_path and receipt is not None:
            await _write_output_file(
                spec.output_path, task_id, record.result, receipt, record
            )
        return TickResultEntry(task_id=task_id, status="completed")

    async def _fail_running(
        self,
        record: TaskRecord,
        msg: str,
        facts: Mapping[str, Any] | None = None,
        *,
        expected: Sequence[str] = ("running",),
    ) -> TickResultEntry:
        """The retry funnel (the TS ``failRun``): every failed run of a
        provider-call row this process runs ends here. A row whose failure
        class may retry, with retries left and a next start that fits before
        its deadline, goes back to ``scheduled`` (compare-and-set on
        ``expected``) with an ``attempt_failed`` event and its next earliest
        start; anything else fails for good, with ``attempts`` and
        ``failure_class`` on the ``failed`` event and ``(after N attempts)``
        on the error when more than one ran. A row another writer moved
        keeps what it stored."""
        task_id = record.task_id
        if (self._store is None or not self._connected) and record.status not in expected:
            # Without a ledger a cancel in this process marks the record
            # itself; the compare-and-set below cannot see it, so keep it here.
            return TickResultEntry(
                task_id=task_id,
                status="failed",
                error=f"task was {record.status} while running; retry dropped",
            )
        now = _now_utc()
        failure_class = classify_failure(facts or {})
        attempt = await self._attempt_number(task_id)
        plan: dict[str, Any] | None = None
        spec = _body_dict(record.body_json)
        if is_retryable_failure(failure_class) and isinstance(spec.get("provider"), str):
            limits = resolve_task_run_limits(spec, self._settings())
            deadline = _parse_iso(record.deadline) if record.deadline else None
            timing = await self._timing_before_await(task_id)
            not_before = _parse_iso(timing["not_before"]) if timing and timing.get("not_before") else None
            plan = plan_retry(
                attempt=attempt,
                retries=int(limits["retries"].value),
                delay_ms=int(limits["retry_delay"].value),
                failed_at=_ms(now),
                deadline=_ms(deadline) if deadline else None,
                not_before=_ms(not_before) if not_before else None,
            )
        first_line = msg.split("\n")[0][:300]
        if plan is not None and "retry_at" in plan:
            retry_at = _iso_utc(datetime.fromtimestamp(plan["retry_at"] / 1000, tz=UTC))
            fallback_ms = plan["retry_at"] + 60_000
            if record.deadline and (deadline_dt := _parse_iso(record.deadline)) is not None:
                fallback_ms = min(fallback_ms, _ms(deadline_dt))
            record.status = "scheduled"
            record.scheduled_for = _iso_utc(datetime.fromtimestamp(fallback_ms / 1000, tz=UTC))
            record.estimated_carbon_g_co2 = None
            record.intensity_source = None
            record.batch_id = None
            record.completed_at = None
            record.error = None
            details = {
                **_event_details("attempt_failed", record.body_json, None),
                **(_facts_details(facts) if facts else {}),
                "attempt": attempt,
                "failure_class": failure_class,
                "error": first_line,
                "retry_at": retry_at,
            }
            if not await self._write_if(
                record, expected, not_before=retry_at, event=("attempt_failed", details)
            ):
                return TickResultEntry(
                    task_id=task_id,
                    status="failed",
                    error=f"task was {record.status} while running; retry dropped",
                )
            if self._store is None or not self._connected:
                self._attempts_without_ledger[task_id] = attempt
            return TickResultEntry(task_id=task_id, status="retrying", error=msg, retry_at=retry_at)
        error = (
            msg
            if failure_class == "batch_submit_interrupted"
            else final_failure_error(msg, attempt, plan.get("final") if plan else None)
        )
        record.status = "failed"
        record.completed_at = _iso_utc(now)
        record.error = error
        details = {
            **_event_details("failed", record.body_json, error),
            **(_facts_details(facts) if facts else {}),
            "attempts": attempt,
            "failure_class": failure_class,
        }
        self._attempts_without_ledger.pop(task_id, None)
        await self._write_if(record, expected, event=("failed", details))
        return TickResultEntry(task_id=task_id, status="failed", error=error)

    async def _attempt_number(self, task_id: str) -> int:
        """The attempt a run of ``task_id`` is: from its events, or, without a
        ledger, from the attempts this process counted."""
        if self._store is not None and self._connected:
            return attempt_number(await self._store.events_of(task_id))
        return self._attempts_without_ledger.get(task_id, 0) + 1

    async def _store_result(self, record: TaskRecord, dropped: str) -> TickResultEntry | None:
        """Store the outcome of a call, a submit or a poll: compare-and-set
        on ``running`` (the TS ``writeIf(..., ["running"])``). On a miss the
        row keeps what another writer stored, the result is dropped with a
        warning, and the entry to report is returned (its error is ``task was
        <status> <dropped>``). A ledger error is logged and the outcome kept:
        a paid result is never re-labelled failed by its paperwork (§0.5)."""
        task_id = record.task_id
        try:
            if await self._write_if(record, ("running",)):
                return None
        except Exception as err:
            _log.warning(
                "[tidegap/scheduler] failed to persist %s task %s: %s",
                record.status,
                task_id,
                err,
            )
            return None
        error = f"task was {record.status} {dropped}"
        _log.warning("[tidegap/scheduler] %s: %s", task_id, error)
        return TickResultEntry(task_id=task_id, status="failed", error=error)

    async def _submit_batch(
        self,
        record: TaskRecord,
        adapters: dict[str, ProviderAdapter | None],
    ) -> TickResultEntry:
        """Submit a batch-eligible task to the provider's Batch API.

        The row was already claimed (scheduled → running) by the caller.
        On success the task transitions to ``submitted`` with the returned
        ``batch_id`` persisted — the provider now owns the execution hour
        (within its 24h SLA), and a later tick's poll sweep completes it.
        On submit failure → failed (retry_task can re-dispatch sync). No
        receipt is written here: carbon is scored only when real results
        (and usage) arrive at poll time.
        """
        task_id = record.task_id
        try:
            raw = json.loads(record.body_json or "null")
        except (TypeError, ValueError) as err:
            msg = f"tick: corrupt body_json: {err}"
            return await self._fail_running(
                record, msg, {"permanent": True}, expected=_UNFINISHED_STATUSES
            )
        try:
            spec = ProviderCallSpec.from_dict(raw)
        except ValueError as err:
            msg = f"tick: invalid provider_call spec: {err}"
            return await self._fail_running(
                record, msg, {"permanent": True}, expected=_UNFINISHED_STATUSES
            )

        adapter = adapters.get(spec.provider)
        if adapter is None or not _has_batch_support(adapter):
            # Should not happen — _collect_batch_submit_candidates filtered
            # — but stay defensive.
            msg = (
                "tick: batch submit selected but adapter/dispatch_batch "
                f"missing for {spec.provider!r}"
            )
            return await self._fail_running(
                record, msg, {"permanent": True}, expected=_UNFINISHED_STATUSES
            )

        from .providers.base import DispatchOptions  # local import to avoid cycle

        opts = DispatchOptions(
            max_tokens=spec.max_tokens,
            system=spec.system_prompt,
            extra={"temperature": spec.temperature}
            if spec.temperature is not None
            else {},
        )
        try:
            handle = await _retry_with_backoff(
                lambda: adapter.dispatch_batch(spec.model, [spec.prompt], opts)
            )
        except asyncio.CancelledError:
            raise
        except Exception as err:
            msg = str(err)
            # Cross-provider routing (ROADMAP item 1): a candidate chosen WITH
            # a batch discount whose batch submission fails falls back to its
            # OWN sync path first (the receipt then records the actual — sync —
            # path), and only then, if the sync adapter is unavailable, to the
            # next-best scored candidate (handled in _dispatch_provider_call).
            # Non-routed batch tasks keep the historical behavior: fail, and
            # let retry_task re-dispatch sync.
            if record.routing_decision:
                _log.warning(
                    "[tidegap/scheduler] batch submit failed for %s (%s); falling "
                    "back to the synchronous dispatch path for the routed candidate",
                    task_id,
                    msg,
                )
                record.status = "scheduled"
                record.batch_id = None
                record.error = None
                return await self._dispatch_provider_call(record, adapters)
            # The submit failed, so no batch exists: a later attempt may submit again.
            return await self._fail_running(record, msg, _failure_facts(err))

        batch_id = getattr(handle, "batch_id", None)
        record.status = "submitted"
        record.batch_id = batch_id
        dropped = await self._store_result(
            record,
            f"while its batch was submitted; batch {batch_id} is not stored, "
            "and the provider may still run and bill it",
        )
        return dropped or TickResultEntry(task_id=task_id, status="submitted")

    async def _poll_batch(
        self,
        record: TaskRecord,
        adapters: dict[str, ProviderAdapter | None],
    ) -> TickResultEntry:
        """Poll a ``submitted`` task's batch.

        The row was already claimed (submitted → running) by the caller.
        On ``in_progress`` transition back to ``submitted``; on
        ``completed`` build the full receipt exactly like the sync path
        (real usage tokens + provenance + signing + output file) and mark
        completed; on ``failed`` / ``expired`` mark failed with the
        provider error (retry_task re-dispatches sync). A poll error sends
        the row back to ``submitted``; a day past its deadline it fails for
        good as lost (:func:`_batch_lost_error`).
        """
        task_id = record.task_id
        try:
            raw = json.loads(record.body_json or "null")
        except (TypeError, ValueError) as err:
            msg = f"tick: corrupt body_json: {err}"
            return await self._fail_running(
                record, msg, {"permanent": True}, expected=_UNFINISHED_STATUSES
            )
        try:
            spec = ProviderCallSpec.from_dict(raw)
        except ValueError as err:
            msg = f"tick: invalid provider_call spec: {err}"
            return await self._fail_running(
                record, msg, {"permanent": True}, expected=_UNFINISHED_STATUSES
            )

        adapter = adapters.get(spec.provider)
        if adapter is None or not _has_batch_support(adapter):
            # No poller available: return the row to "submitted" so a later
            # tick with a capable adapter picks it up. The batch is
            # genuinely in flight at the provider — do not fail it.
            record.status = "submitted"
            await self._write_if(record, ("running",))
            _log.warning(
                "[tidegap/scheduler] tick: no retrieve_batch on adapter for "
                "%r; leaving %s submitted",
                spec.provider,
                task_id,
            )
            return TickResultEntry(task_id=task_id, status="submitted")

        batch_id = record.batch_id
        if not batch_id:
            msg = "tick: submitted task has no batch_id"
            return await self._fail_running(
                record, msg, {"permanent": True}, expected=_UNFINISHED_STATUSES
            )

        ran_at = _now_utc()
        try:
            poll = await _retry_with_backoff(
                lambda: adapter.retrieve_batch(batch_id)
            )
        except asyncio.CancelledError:
            raise
        except Exception as err:
            # A day past the deadline no live batch answers (KTD2): the row
            # fails for good with the lost marker, and no path runs it again.
            deadline = _parse_iso(record.deadline) if record.deadline else None
            if deadline is not None and _now_utc() - deadline > _BATCH_LOST_AFTER:
                _log.warning(
                    "[tidegap/scheduler] tick: retrieve_batch failed for %s a day "
                    "past its deadline (%s); failing it as lost",
                    task_id,
                    err,
                )
                return await self._fail_running(
                    record, _batch_lost_error(batch_id), {"permanent": True}
                )
            # A transient poll error must not fail a genuinely in-flight
            # batch: return it to "submitted" and let a later tick retry.
            record.status = "submitted"
            await self._write_if(record, ("running",))
            _log.warning(
                "[tidegap/scheduler] tick: retrieve_batch failed for %s (%s); "
                "leaving submitted",
                task_id,
                err,
            )
            return TickResultEntry(task_id=task_id, status="submitted")

        if poll.status == "in_progress":
            record.status = "submitted"
            await self._write_if(record, ("running",))
            return TickResultEntry(task_id=task_id, status="submitted")
        if poll.status in ("failed", "expired"):
            return await self._fail_running(record, poll.error or f"batch {poll.status}")

        # completed — take the first (single-prompt) result.
        first = poll.results[0] if poll.results else None
        if first is None:
            return await self._fail_running(record, "batch completed with no results")

        # Shape a DispatchResult so the receipt path is identical to sync.
        from .providers.base import DispatchResult  # local import to avoid cycle

        result_obj = DispatchResult(
            text=first.text,
            model=first.model or spec.model,
            provider=spec.provider,
            raw=None,
            input_tokens=first.input_tokens,
            output_tokens=first.output_tokens,
            stop_reason=first.stop_reason,
        )

        intensity_g: float | None = None
        grid_source: GridSource | None = None
        signal_type: GridSignalType | None = None
        try:
            (
                intensity_g,
                grid_source,
                signal_type,
            ) = await self._fetch_current_intensity(record.region, ran_at)
        except asyncio.CancelledError:
            raise
        except Exception as err:
            _log.warning(
                "[tidegap/scheduler] intensity fetch for the receipt failed (%s); "
                "receipt falls back to the schedule-time estimate",
                err,
            )

        # The count rule of the sync path (KTD2).
        counts = single_model_counts(
            first.input_tokens, first.output_tokens, total_tokens=first.total_tokens
        )
        actual_model = first.model or spec.model
        receipt: CarbonReceipt | None = None
        try:
            actual_carbon = (
                _round_half_up(
                    _intensity_to_grams(
                        intensity_g,
                        model=actual_model,
                        input_tokens=counts.input_tokens,
                        output_tokens=counts.output_tokens,
                    )
                    * 10
                )
                / 10
                if intensity_g is not None
                else (record.estimated_carbon_g_co2 or 0.0)
            )
            estimated_carbon = (
                record.estimated_carbon_g_co2
                if record.estimated_carbon_g_co2 is not None
                else actual_carbon
            )
            delta_pct = (
                _round_half_up(
                    ((actual_carbon - estimated_carbon) / estimated_carbon) * 1000
                )
                / 10
                if estimated_carbon > 0
                else 0.0
            )
            receipt = self._maybe_sign(
                CarbonReceipt(
                    task_id=task_id,
                    ran_at=_iso_utc(ran_at),
                    region=record.region,
                    estimated_carbon_g_co2=estimated_carbon,
                    actual_carbon_g_co2=actual_carbon,
                    delta_pct=delta_pct,
                    provider=spec.provider,
                    model=actual_model,
                    prompt=_redact_prompt(spec.prompt, spec.redact_in_receipt),
                    total_tokens=counts.total_tokens,
                    intensity_g_co2_per_kwh=intensity_g,
                    grid_source=grid_source,
                    signal_type=signal_type,
                    energy_source=resolve_model_energy(actual_model).coeffs.source,
                    energy_resolution=resolve_model_energy(actual_model).tier,
                    # Cross-provider routing provenance (ROADMAP item 1): the
                    # scored candidate list, weights, chosen id (+ any dispatch
                    # fallbackFrom). Inside the signed payload; omitted when
                    # routing was not used.
                    routing=record.routing_decision,
                    token_counts=counts.token_counts,
                )
            )
        except Exception as err:
            _log.warning(
                "[tidegap/scheduler] failed to build the carbon receipt for %s: %s; "
                "task stays completed without a receipt",
                task_id,
                err,
            )
        record.status = "completed"
        record.completed_at = _iso_utc(_now_utc())
        record.result = _result_to_serializable(result_obj)
        record.receipt = receipt
        record.intensity_source = "scored"  # type: ignore[assignment]
        record.body_json = _redact_body_json(record.body_json)
        dropped = await self._store_result(record, "while its batch ran; result dropped")
        if dropped is not None:
            return dropped
        if spec.output_path and receipt is not None:
            await _write_output_file(
                spec.output_path, task_id, record.result, receipt, record
            )
        return TickResultEntry(task_id=task_id, status="completed")


def _is_batch_candidate(
    record: TaskRecord,
    adapters: Mapping[str, ProviderAdapter | None],
    now: datetime,
    not_before: str | None,
) -> bool:
    """The TS ``isBatchCandidate``: a ``scheduled`` provider-call row the
    Batch API takes: ``prefer_batch`` is not False, an adapter with a real
    ``dispatch_batch`` exists, its ``deadline`` is over 24 h after ``now``,
    the user did not run it now (``expedited``), and its stored
    ``not_before`` is neither ahead nor a pin to its exact time. A legacy
    row with no deadline and a corrupt body go to the sync due sweep."""
    if record.status != "scheduled" or not record.body_json or not record.deadline:
        return False
    deadline_dt = _parse_iso(record.deadline)
    if deadline_dt is None or (deadline_dt - now) <= timedelta(hours=24):
        return False
    if record.intensity_source == "expedited":
        return False
    if not_before and (_pinned_after(not_before, now) or not_before == record.scheduled_for):
        return False
    try:
        raw = normalize_body(json.loads(record.body_json))
    except (TypeError, ValueError):
        return False
    if raw is None or raw.get("type") != "provider_call":
        return False
    if raw["prefer_batch"] is False:
        return False
    provider = raw.get("provider")
    if provider not in ("anthropic", "openai"):
        return False
    adapter = adapters.get(provider)
    return adapter is not None and _has_batch_support(adapter)


def _pinned_after(not_before: str | None, now: datetime) -> bool:
    """True when a stored ``not_before`` (a TS "Later", a usage-limit
    deferral, a pinned day) is after ``now``: the tick holds the row."""
    when = _parse_iso(not_before) if not_before else None
    return when is not None and when > now


def _due_now(record: TaskRecord, not_before: str | None) -> bool:
    """The TS ``isDue`` on a row read inside its claim: its time has come and
    its ``not_before``, if any, has passed."""
    now = _now_utc()
    target = _parse_iso(record.scheduled_for) if record.scheduled_for else None
    return target is not None and target <= now and not _pinned_after(not_before, now)


def _has_batch_support(adapter: Any) -> bool:
    """True if the adapter implements a *real* ``retrieve_batch`` (i.e. the
    base-class NotImplementedError stub is overridden) and ``dispatch_batch``.

    The scheduler feature-detects this before routing a task through the
    batch path — a third-party adapter that only implements the sync
    surface stays on the sync path.
    """
    from .providers.base import ProviderAdapter as _Base

    if not hasattr(adapter, "dispatch_batch"):
        return False
    retrieve = getattr(type(adapter), "retrieve_batch", None)
    if retrieve is None:
        return False
    # Overridden if it is not the base ABC's stub.
    return retrieve is not _Base.retrieve_batch


def _result_to_serializable(value: Any) -> Any:
    """Best-effort coercion of an adapter return value into a JSON-able dict.

    The adapter base contracts return :class:`DispatchResult` /
    :class:`BatchHandle` dataclasses, which are slotted dataclasses with
    a ``raw`` attribute holding the vendor SDK object. We extract the
    flat scalar fields and drop ``raw`` so the value round-trips
    cleanly through SQLite without serializing a third-party SDK type.
    """
    if value is None:
        return None
    if isinstance(value, (str, int, float, bool, list, dict)):
        return value
    # Slotted dataclass-style objects (DispatchResult / BatchHandle).
    keys = (
        "text",
        "model",
        "provider",
        "input_tokens",
        "output_tokens",
        "stop_reason",
        "batch_id",
        "prompt_count",
    )
    extracted: dict[str, Any] = {}
    for k in keys:
        if hasattr(value, k):
            v = getattr(value, k)
            if v is not None:
                extracted[k] = v
    if extracted:
        return extracted
    return {"_repr": repr(value)}


# --------------------------------------------------------------------------- #
# Module-level convenience


_default: Scheduler | None = None


def _get_default() -> Scheduler:
    global _default
    if _default is None:
        _default = Scheduler()
    return _default


async def defer(
    task: DeferrableTask[T],
    *,
    deadline: str | datetime | None = None,
    carbon_budget_g: float | None = None,
    region: str | None = None,
    task_id: str | None = None,
) -> T:
    """Defer a task on the process-wide default scheduler.

    This mirrors the top-level ``defer`` export of the TS package. Most
    users want this; advanced users construct their own
    :class:`Scheduler` (e.g. with a custom feed or a SQLite path).

    Example
    -------
    >>> from tidegap import defer
    >>> async def main():
    ...     return await defer(
    ...         lambda: 42,
    ...         deadline="2099-01-01T00:00:00Z",
    ...         carbon_budget_g=5,
    ...         region="US-CAL-CISO",
    ...     )
    """
    # The dataclass holds the deadline as a string for serialization;
    # datetime instances are rendered to ISO here and re-parsed by
    # normalize_deadline when enqueue() runs.
    opts = DeferOptions(
        deadline=deadline.isoformat() if isinstance(deadline, datetime) else deadline,
        carbon_budget_g=carbon_budget_g,
        region=region,
        task_id=task_id,
    )
    return await _get_default().defer(task, opts)


__all__ = [
    "DEFAULT_REGION",
    "ENERGY_KWH_PER_TASK",
    "MAX_HORIZON_HOURS",
    "DeferrableTask",
    "Scheduler",
    "defer",
    "normalize_deadline",
    "pick_best_window",
]
