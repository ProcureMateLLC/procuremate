"""Evaluation-only provider measurements; never infer missing usage or prices."""

from __future__ import annotations

import json
import math
from collections import Counter
from collections.abc import Iterable
from dataclasses import asdict, dataclass
from decimal import Decimal
from typing import Any, Literal

from pydantic import TypeAdapter

from scripts.clip_contract import ProviderAttempt


@dataclass(frozen=True)
class TokenPrices:
    """Operator-supplied USD rates for the requested model and serving tier."""

    input_usd_per_million: Decimal
    output_usd_per_million: Decimal
    source: str

    def __post_init__(self) -> None:
        if any(
            not rate.is_finite() or rate < 0
            for rate in (self.input_usd_per_million, self.output_usd_per_million)
        ):
            raise ValueError("token prices must be finite and nonnegative")
        if not self.source.strip() or len(self.source) > 500:
            raise ValueError("price source must contain 1..500 characters")


def attempt_cost(attempt: ProviderAttempt, prices: TokenPrices) -> Decimal | None:
    """One HTTP attempt's usage-priced estimate; ``None`` when its usage is unknown.

    Thinking is billed as output. When the provider reports a total, the tokens
    in it beyond the input are charged as output if they exceed the reported
    output (``max(output, total - input)``); a reasoning count is then a breakdown
    of what was billed, never added on top. Without a total, nothing says whether
    the reported output includes a reported reasoning count, so it is added: an
    upper bound, never thinking left out.
    """
    if attempt.input_tokens is None or attempt.output_tokens is None:
        return None
    output = attempt.output_tokens
    if attempt.total_tokens is not None:
        output = max(output, attempt.total_tokens - attempt.input_tokens)
    elif attempt.reasoning_tokens:
        output += attempt.reasoning_tokens
    return (
        attempt.input_tokens * prices.input_usd_per_million + output * prices.output_usd_per_million
    ) / 1_000_000


def _thinking(attempt: ProviderAttempt) -> Literal["yes", "no", "unmetered", "no usage"]:
    """Whether one attempt shows billed thinking, shows none, or could hide it."""
    if attempt.input_tokens is None or attempt.output_tokens is None:
        return "no usage"
    if attempt.reasoning_tokens:
        return "yes"
    if attempt.total_tokens is not None:
        return (
            "yes" if attempt.total_tokens - attempt.input_tokens > attempt.output_tokens else "no"
        )
    return "no" if attempt.reasoning_tokens == 0 else "unmetered"


@dataclass(frozen=True)
class ReadMeasurement:
    """One complete() call, including every HTTP attempt and retry wait."""

    requested_model: str
    elapsed_s: float
    attempts: tuple[ProviderAttempt, ...]
    prices: TokenPrices | None

    def __post_init__(self) -> None:
        if not self.requested_model.strip():
            raise ValueError("requested model is required")
        durations = [self.elapsed_s, *(attempt.elapsed_s for attempt in self.attempts)]
        if any(not math.isfinite(value) or value < 0 for value in durations):
            raise ValueError("provider durations must be finite and nonnegative")
        if self.elapsed_s + 1e-6 < sum(attempt.elapsed_s for attempt in self.attempts):
            raise ValueError("provider call duration cannot be shorter than its HTTP attempts")
        if any(
            value is not None and (isinstance(value, bool) or value < 0)
            for attempt in self.attempts
            for value in (
                attempt.input_tokens,
                attempt.output_tokens,
                attempt.total_tokens,
                attempt.reasoning_tokens,
            )
        ):
            raise ValueError("provider token counts must be nonnegative integers or null")

    @property
    def cost_usd(self) -> Decimal | None:
        """Usage-priced estimate, not invoiced cost; incomplete metering stays unknown."""
        prices = self.prices
        if prices is None or not self.attempts:
            return None
        cost = Decimal(0)
        for attempt in self.attempts:
            attempt_usd = attempt_cost(attempt, prices)
            if attempt_usd is None:
                return None
            cost += attempt_usd
        return cost

    @property
    def thinking_unmetered(self) -> bool:
        """An attempt reported usage but neither a total nor reasoning, so thinking it
        was billed for may be missing from its cost (every reply book saved before
        totals were recorded)."""
        return any(_thinking(attempt) == "unmetered" for attempt in self.attempts)

    def to_dict(self) -> dict[str, Any]:
        value = asdict(self)
        value["attempts"] = [asdict(attempt) for attempt in self.attempts]
        if self.prices is not None:
            value["prices"]["input_usd_per_million"] = str(self.prices.input_usd_per_million)
            value["prices"]["output_usd_per_million"] = str(self.prices.output_usd_per_million)
        return value


_MEASUREMENT = TypeAdapter(ReadMeasurement)


def load_measurement(value: object) -> ReadMeasurement | None:
    """Old reply books have no metrics. Invalid metrics stop a misleading receipt."""
    if value is None:
        return None
    return _MEASUREMENT.validate_json(json.dumps(value), strict=True)


@dataclass(frozen=True)
class RecordedRead:
    measurement: ReadMeasurement | None
    replayed: bool


def thinking_observed(reads: Iterable[RecordedRead]) -> Literal["yes", "no", "unknown"]:
    """``yes`` if any attempt shows billed thinking; ``no`` only if every attempt that
    reported usage also reported a total or reasoning count and none showed any;
    otherwise ``unknown``."""
    seen = [
        _thinking(attempt)
        for read in reads
        for attempt in (read.measurement.attempts if read.measurement is not None else ())
    ]
    if "yes" in seen:
        return "yes"
    metered = [value for value in seen if value != "no usage"]
    if metered and all(value == "no" for value in metered):
        return "no"
    return "unknown"


def total_cost(reads: tuple[RecordedRead, ...]) -> Decimal | None:
    total = Decimal(0)
    for read in reads:
        cost = read.measurement.cost_usd if read.measurement is not None else None
        if cost is None:
            return None
        total += cost
    return total


def usd(value: Decimal | None) -> str:
    return "UNKNOWN" if value is None else f"${value:.6f}"


# --- What a reasoning arm's receipt reports (WS4-T7) -----------------------------------


def thinking_tokens(attempt: ProviderAttempt) -> int | None:
    """One attempt's thinking: the reported ``reasoning_tokens``, else what the total holds
    beyond input and output when all three are reported and that is not negative."""
    if attempt.reasoning_tokens is not None:
        return attempt.reasoning_tokens
    counts = (attempt.total_tokens, attempt.input_tokens, attempt.output_tokens)
    if any(count is None for count in counts):
        return None
    assert attempt.total_tokens is not None and attempt.input_tokens is not None
    assert attempt.output_tokens is not None
    beyond = attempt.total_tokens - attempt.input_tokens - attempt.output_tokens
    return beyond if beyond >= 0 else None


def _answered(reads: Iterable[RecordedRead]) -> list[ProviderAttempt]:
    """Every attempt that carried usage: the replies the provider generated and billed."""
    return [
        attempt
        for read in reads
        if read.measurement is not None
        for attempt in read.measurement.attempts
        if attempt.input_tokens is not None and attempt.output_tokens is not None
    ]


@dataclass(frozen=True)
class Quantiles:
    """Nearest-rank p50/p95 and the maximum over the ``n_known`` values of ``n``."""

    p50: float | None
    p95: float | None
    max: float | None
    n_known: int
    n: int

    def __str__(self) -> str:
        if not self.n_known:
            return f"UNKNOWN (0 of {self.n} known)"

        def shown(value: float | None) -> str:
            return f"{value:g}" if value is not None else "-"

        return (
            f"{shown(self.p50)}/{shown(self.p95)}/{shown(self.max)} "
            f"({self.n_known} of {self.n} known)"
        )


def _quantiles(values: Iterable[float | None]) -> Quantiles:
    every = list(values)
    known = sorted(value for value in every if value is not None)
    if not known:
        return Quantiles(None, None, None, 0, len(every))
    return Quantiles(
        known[(len(known) - 1) // 2],
        known[math.ceil(len(known) * 0.95) - 1],
        known[-1],
        len(known),
        len(every),
    )


def thinking_summary(reads: Iterable[RecordedRead]) -> Quantiles:
    """Thinking tokens per reply the provider generated, p50/p95/max, with how many are known."""
    return _quantiles(thinking_tokens(attempt) for attempt in _answered(reads))


def thinking_share(reads: Iterable[RecordedRead]) -> float | None:
    """Thinking's share of output tokens (completion + thinking) over the replies whose
    thinking is known; ``None`` when none is."""
    thinking = completion = 0
    for attempt in _answered(reads):
        tokens = thinking_tokens(attempt)
        if tokens is None:
            continue
        assert attempt.output_tokens is not None
        thinking += tokens
        completion += attempt.output_tokens
    return thinking / (thinking + completion) if thinking + completion else None


def finish_reasons(reads: Iterable[RecordedRead]) -> Counter[str]:
    """How each 200 the provider generated ended (``stop``, ``length``, ...); attempts
    saved before finish reasons were recorded are left out."""
    return Counter(
        attempt.finish_reason
        for read in reads
        if read.measurement is not None
        for attempt in read.measurement.attempts
        if attempt.finish_reason is not None
    )


def attempt_outcomes(reads: Iterable[RecordedRead]) -> Counter[str]:
    """Every HTTP attempt by its outcome: success, timeout, http_error, ..."""
    return Counter(
        attempt.outcome
        for read in reads
        if read.measurement is not None
        for attempt in read.measurement.attempts
    )


def cost_per_read_quantiles(reads: Iterable[RecordedRead]) -> Quantiles:
    """Each read's usage-priced cost at the rates it was measured at, thinking billed as
    output (``ReadMeasurement.cost_usd``), p50/p95/max; unknown where usage or price is."""
    return _quantiles(
        None
        if read.measurement is None or read.measurement.cost_usd is None
        else float(read.measurement.cost_usd)
        for read in reads
    )


def output_used(attempt: ProviderAttempt) -> int | None:
    """The output a reply generated against ``max_tokens``: completion plus thinking."""
    thinking = thinking_tokens(attempt)
    if attempt.output_tokens is None or thinking is None:
        return None
    return attempt.output_tokens + thinking


def largest_output(reads: Iterable[RecordedRead]) -> int | None:
    """The most output (completion + thinking) any reply generated; ``None`` when no
    reply's is known."""
    used = [output_used(attempt) for attempt in _answered(reads)]
    known = [value for value in used if value is not None]
    return max(known) if known else None


def reads_over(reads: Iterable[RecordedRead], limit: int) -> int:
    """How many replies generated more than ``limit`` output tokens, of those known."""
    return sum(
        (used := output_used(attempt)) is not None and used > limit for attempt in _answered(reads)
    )
