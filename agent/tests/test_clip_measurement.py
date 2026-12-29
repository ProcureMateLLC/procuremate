"""Cost estimates never turn unmetered failures or old replies into free inference."""

from dataclasses import replace
from decimal import Decimal

import pytest

from scripts.clip_contract import ProviderAttempt
from scripts.clip_measurement import (
    ReadMeasurement,
    RecordedRead,
    TokenPrices,
    attempt_cost,
    attempt_outcomes,
    cost_per_read_quantiles,
    finish_reasons,
    largest_output,
    load_measurement,
    reads_over,
    thinking_observed,
    thinking_share,
    thinking_summary,
    thinking_tokens,
)

PRICES = TokenPrices(Decimal("1.25"), Decimal("5"), "test tariff, USD, standard tier")
ATTEMPT = ProviderAttempt("served-model", 200, 1.5, 1000, 200, "success")


def test_estimate_includes_usage_from_unsuccessful_attempts() -> None:
    failed = replace(ATTEMPT, status=503, input_tokens=200, outcome="retryable_http_error")
    measured = ReadMeasurement("requested-model", 5.0, (failed, ATTEMPT), PRICES)
    assert measured.cost_usd == Decimal("0.00350")
    assert load_measurement(measured.to_dict()) == measured


@pytest.mark.parametrize(
    "attempts,prices",
    [
        ((ATTEMPT, replace(ATTEMPT, input_tokens=None)), PRICES),
        ((replace(ATTEMPT, output_tokens=None),), PRICES),
        ((ATTEMPT,), None),
        ((), PRICES),
    ],
)
def test_partial_metering_or_missing_prices_cannot_produce_a_total(
    attempts: tuple[ProviderAttempt, ...], prices: TokenPrices | None
) -> None:
    assert ReadMeasurement("model", 5.0, attempts, prices).cost_usd is None


def test_zero_reported_usage_is_distinct_from_missing_usage() -> None:
    empty = replace(ATTEMPT, input_tokens=0, output_tokens=0)
    assert ReadMeasurement("model", 1.5, (empty,), PRICES).cost_usd == Decimal(0)
    assert load_measurement(None) is None  # old saved reply


@pytest.mark.parametrize("rate", ["-1", "NaN", "Infinity"])
def test_invalid_prices_are_refused(rate: str) -> None:
    with pytest.raises(ValueError):
        TokenPrices(Decimal(rate), Decimal(1), "source")


def test_prices_require_provenance() -> None:
    with pytest.raises(ValueError):
        TokenPrices(Decimal(1), Decimal(1), " ")


def test_saved_call_cannot_be_faster_than_its_http_attempts() -> None:
    saved = ReadMeasurement("model", 2.0, (ATTEMPT,), PRICES).to_dict()
    saved["elapsed_s"] = 0
    with pytest.raises(ValueError, match="shorter than its HTTP attempts"):
        load_measurement(saved)


@pytest.mark.parametrize(
    "field,value",
    [
        ("input_tokens", True),
        ("output_tokens", -1),
        ("total_tokens", -1),
        ("reasoning_tokens", True),
        ("elapsed_s", -1),
        ("elapsed_s", float("nan")),
        ("outcome", "invented"),
    ],
)
def test_corrupt_saved_measurements_are_not_silently_coerced(field: str, value: object) -> None:
    saved = ReadMeasurement("model", 2.0, (ATTEMPT,), PRICES).to_dict()
    saved["attempts"][0][field] = value
    with pytest.raises(ValueError):
        load_measurement(saved)


# --- Thinking tokens: billed as output, not always reported as completion -----


def test_tokens_in_the_total_beyond_input_and_output_are_charged_as_output() -> None:
    # 1000 in, 200 reported out, 1500 in all: 300 thinking tokens were billed too.
    thinking = replace(ATTEMPT, total_tokens=1500)
    measured = ReadMeasurement("model", 1.5, (thinking,), PRICES)
    assert attempt_cost(thinking, PRICES) == Decimal("0.00375")
    assert measured.cost_usd == Decimal("0.00375")
    assert not measured.thinking_unmetered


def test_a_total_that_adds_nothing_keeps_the_reported_output() -> None:
    plain = replace(ATTEMPT, total_tokens=1200, reasoning_tokens=0)
    assert ReadMeasurement("model", 1.5, (plain,), PRICES).cost_usd == Decimal("0.00225")
    # Reasoning is a breakdown of what was billed, never added on top of the total.
    reasoned = replace(ATTEMPT, total_tokens=1500, reasoning_tokens=300)
    assert attempt_cost(reasoned, PRICES) == Decimal("0.00375")


def test_reasoning_reported_without_a_total_is_charged_on_top_of_the_output() -> None:
    # Without a total nothing says whether the completion count includes the
    # reasoning, so both are charged: an upper bound, never thinking left out.
    reasoned = replace(ATTEMPT, reasoning_tokens=500)
    measured = ReadMeasurement("model", 1.5, (reasoned,), PRICES)
    assert attempt_cost(reasoned, PRICES) == Decimal("0.00475")  # 700 output tokens
    assert measured.cost_usd == Decimal("0.00475")
    assert not measured.thinking_unmetered
    assert thinking_observed([_recorded(reasoned)]) == "yes"
    # A reported zero adds nothing.
    assert attempt_cost(replace(ATTEMPT, reasoning_tokens=0), PRICES) == Decimal("0.00225")


def test_an_attempt_without_usage_has_no_cost() -> None:
    assert attempt_cost(replace(ATTEMPT, output_tokens=None, total_tokens=1500), PRICES) is None


def test_old_reply_books_without_totals_load_and_are_flagged_thinking_unmetered() -> None:
    saved = ReadMeasurement("model", 2.0, (ATTEMPT,), PRICES).to_dict()
    for attempt in saved["attempts"]:
        del attempt["total_tokens"], attempt["reasoning_tokens"]
    loaded = load_measurement(saved)
    assert loaded is not None
    assert loaded.attempts[0].total_tokens is None
    assert loaded.cost_usd == Decimal("0.00225")
    assert loaded.thinking_unmetered


def test_new_measurements_keep_total_and_reasoning_tokens() -> None:
    measured = ReadMeasurement(
        "model", 2.0, (replace(ATTEMPT, total_tokens=1500, reasoning_tokens=300),), PRICES
    )
    assert load_measurement(measured.to_dict()) == measured


def _recorded(*attempts: ProviderAttempt) -> RecordedRead:
    return RecordedRead(ReadMeasurement("model", 9.0, attempts, PRICES), replayed=False)


def test_thinking_observed_says_yes_no_or_unknown() -> None:
    thought = replace(ATTEMPT, total_tokens=1500)
    reasoned = replace(ATTEMPT, reasoning_tokens=40)
    none = replace(ATTEMPT, total_tokens=1200, reasoning_tokens=0)
    unmetered = ATTEMPT
    no_usage = replace(ATTEMPT, status=503, input_tokens=None, output_tokens=None)
    assert thinking_observed([_recorded(none), _recorded(thought)]) == "yes"
    assert thinking_observed([_recorded(reasoned)]) == "yes"
    assert thinking_observed([_recorded(no_usage, none)]) == "no"
    # One attempt that could have hidden thinking makes "no" unprovable.
    assert thinking_observed([_recorded(none), _recorded(unmetered)]) == "unknown"
    assert thinking_observed([_recorded(no_usage)]) == "unknown"
    assert thinking_observed([RecordedRead(None, replayed=True)]) == "unknown"
    assert thinking_observed([]) == "unknown"


# --- What a reasoning arm's receipt reports (WS4-T7) -----------------------------------


def test_thinking_comes_from_reasoning_tokens_else_the_total_beyond_input_and_output() -> None:
    assert thinking_tokens(replace(ATTEMPT, reasoning_tokens=40, total_tokens=9999)) == 40
    assert thinking_tokens(replace(ATTEMPT, total_tokens=1500)) == 300
    assert thinking_tokens(replace(ATTEMPT, total_tokens=1200)) == 0
    assert thinking_tokens(ATTEMPT) is None  # no total: unknown
    assert thinking_tokens(replace(ATTEMPT, total_tokens=1100)) is None  # below in + out
    assert thinking_tokens(replace(ATTEMPT, input_tokens=None, total_tokens=1500)) is None


def test_thinking_summary_and_share_use_only_replies_with_known_thinking() -> None:
    reads = [
        _recorded(replace(ATTEMPT, total_tokens=1200 + thought)) for thought in (100, 300, 900)
    ]
    reads.append(_recorded(ATTEMPT))  # thinking unknown
    reads.append(_recorded(replace(ATTEMPT, input_tokens=None, output_tokens=None)))  # no reply
    summary = thinking_summary(reads)
    assert (summary.p50, summary.p95, summary.max) == (300, 900, 900)
    assert (summary.n_known, summary.n) == (3, 4)
    assert str(summary) == "300/900/900 (3 of 4 known)"
    # 1300 thinking beside 3 x 200 completion tokens.
    assert thinking_share(reads) == pytest.approx(1300 / 1900)
    assert thinking_share([_recorded(ATTEMPT)]) is None
    assert str(thinking_summary([])) == "UNKNOWN (0 of 0 known)"


def test_finish_reasons_and_attempt_outcomes_are_counted() -> None:
    timeout = replace(
        ATTEMPT, status=None, input_tokens=None, output_tokens=None, outcome="timeout"
    )
    reads = [
        _recorded(replace(ATTEMPT, finish_reason="stop")),
        _recorded(timeout, replace(ATTEMPT, finish_reason="length", outcome="invalid_response")),
        _recorded(ATTEMPT),  # saved before finish reasons were kept
        RecordedRead(None, replayed=True),
    ]
    assert finish_reasons(reads) == {"stop": 1, "length": 1}
    assert attempt_outcomes(reads) == {"success": 2, "timeout": 1, "invalid_response": 1}


def test_cost_per_read_bills_thinking_and_leaves_unknown_reads_unknown() -> None:
    reads = [
        _recorded(ATTEMPT),  # 1000 in, 200 out: $0.00225
        _recorded(replace(ATTEMPT, total_tokens=1500)),  # 500 out with thinking: $0.00375
        _recorded(replace(ATTEMPT, output_tokens=None)),
    ]
    quantiles = cost_per_read_quantiles(reads)
    assert (quantiles.p50, quantiles.max, quantiles.n_known, quantiles.n) == (
        pytest.approx(0.00225),
        pytest.approx(0.00375),
        2,
        3,
    )


def test_largest_output_and_reads_over_a_ceiling_count_completion_and_thinking() -> None:
    reads = [
        _recorded(replace(ATTEMPT, total_tokens=1200 + 8000)),  # 8200 out
        _recorded(replace(ATTEMPT, total_tokens=1300)),  # 300 out
        _recorded(ATTEMPT),  # unknown
    ]
    assert largest_output(reads) == 8200
    assert reads_over(reads, 8192) == 1
    assert reads_over(reads, 9000) == 0
    assert largest_output([_recorded(ATTEMPT)]) is None
    assert reads_over([_recorded(ATTEMPT)], 1) == 0


def test_an_old_reply_book_without_finish_reasons_loads() -> None:
    saved = ReadMeasurement("model", 2.0, (replace(ATTEMPT, finish_reason="stop"),), PRICES)
    stored = saved.to_dict()
    assert stored["attempts"][0]["finish_reason"] == "stop"
    del stored["attempts"][0]["finish_reason"]
    loaded = load_measurement(stored)
    assert loaded is not None and loaded.attempts[0].finish_reason is None
    assert load_measurement(saved.to_dict()) == saved
