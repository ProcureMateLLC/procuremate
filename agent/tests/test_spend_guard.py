"""The spend guard: a hard cap on HTTP attempts and dollars, checked before each attempt."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

from scripts.clip_contract import (
    GeminiClient,
    GeminiError,
    ProviderAttempt,
    SendRefused,
    load_contract,
)
from scripts.clip_measurement import TokenPrices
from scripts.spend_guard import (
    CHARS_PER_TOKEN,
    LEDGER_FIELDS,
    RESERVE_OUTPUT_TOKENS,
    RESERVE_PRICES,
    RESERVE_USD_PER_ATTEMPT,
    BudgetExhausted,
    PlanSpend,
    SpendLedger,
    append_jsonl,
    estimated_usd_per_read,
    plan_spend,
    price_scale,
    priced_reserve,
    reserve_per_attempt,
    resume_refusal,
    scaled_reserve,
    suggested_caps,
    worst_case_usd,
)

CONTRACT = load_contract()
PRICES = TokenPrices(Decimal(1), Decimal(2), "test rates")
BODY = CONTRACT.request(CONTRACT.example["frames"], model=CONTRACT.model)
NOW = datetime(2026, 10, 8, 12, 0, tzinfo=UTC)


def _reply(usage: dict[str, Any] | None = None) -> bytes:
    payload: dict[str, Any] = {
        "model": "served-model",
        "choices": [{"finish_reason": "stop", "message": {"content": '{"movements":[]}'}}],
    }
    if usage is not None:
        payload["usage"] = usage
    return json.dumps(payload).encode()


#: 1000 in and 200 out at $1/$2 per million: $0.0014 a reply.
USAGE = {"prompt_tokens": 1000, "completion_tokens": 200}


class Post:
    """Answers each request in turn (the last answer repeats); records what was sent."""

    def __init__(self, *answers: tuple[int, bytes] | Exception) -> None:
        self.answers = list(answers)
        self.calls: list[tuple[dict[str, str], bytes]] = []

    def __call__(
        self, _url: str, headers: dict[str, str], body: bytes, _timeout_s: float
    ) -> tuple[int, bytes]:
        self.calls.append((headers, body))
        answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        if isinstance(answer, Exception):
            raise answer
        return answer


def _ledger(
    max_attempts: int = 100, max_usd: str = "10", **kwargs: Any
) -> tuple[SpendLedger, list[dict[str, Any]]]:
    lines: list[dict[str, Any]] = []
    ledger = SpendLedger(
        max_attempts,
        Decimal(max_usd),
        prices=PRICES,
        run_id="run-1",
        sink=lines.append,
        clock=lambda: NOW,
        **kwargs,
    )
    return ledger, lines


def _client(post: Post, ledger: SpendLedger, api_key: str = "test-key") -> GeminiClient:
    return GeminiClient(CONTRACT, api_key=api_key, post=post, sleep=lambda _s: None, meter=ledger)


def test_the_attempt_cap_allows_exactly_n_http_attempts() -> None:
    post = Post((200, _reply(USAGE)))
    ledger, _ = _ledger(max_attempts=2)
    client = _client(post, ledger)
    client.complete(BODY)
    client.complete(BODY)
    with pytest.raises(BudgetExhausted, match="--max-attempts 2"):
        client.complete(BODY)
    # Refused for good: a later read sends nothing either.
    with pytest.raises(BudgetExhausted):
        client.complete(BODY)
    assert len(post.calls) == 2
    assert ledger.attempts_made == 2
    assert ledger.charged_usd == Decimal("0.0028")


def test_a_retry_counts_against_the_cap_before_it_is_sent() -> None:
    post = Post((503, _reply(USAGE)), (503, _reply(USAGE)), (200, _reply(USAGE)))
    ledger, _ = _ledger(max_attempts=2)
    with pytest.raises(BudgetExhausted):
        _client(post, ledger).complete(BODY)
    assert len(post.calls) == 2


def test_the_dollar_cap_holds_a_whole_reserve_free_for_every_attempt() -> None:
    # $0.06 holds one $0.0576 reserve beside up to $0.0024 already charged.
    post = Post((200, _reply(USAGE)))
    ledger, _ = _ledger(max_usd="0.06")
    client = _client(post, ledger)
    client.complete(BODY)
    client.complete(BODY)
    with pytest.raises(BudgetExhausted, match=r"--max-usd \$0\.06"):
        client.complete(BODY)
    assert len(post.calls) == 2
    assert ledger.charged_usd <= Decimal("0.06")


def test_timeouts_and_unknown_usage_are_charged_at_the_reserve() -> None:
    post = Post(TimeoutError(), (200, _reply(None)))
    ledger, lines = _ledger()
    _client(post, ledger).complete(BODY)
    assert ledger.charged_usd == 2 * RESERVE_USD_PER_ATTEMPT
    assert [line["outcome"] for line in lines] == ["timeout", "success"]
    assert [line["reconciled_usd"] for line in lines] == ["0.057600", "0.057600"]


def test_thinking_in_the_total_is_charged() -> None:
    usage = {**USAGE, "total_tokens": 1700, "completion_tokens_details": {"reasoning_tokens": 500}}
    ledger, lines = _ledger()
    _client(Post((200, _reply(usage))), ledger).complete(BODY)
    # 700 billed output tokens, not the 200 reported as completion.
    assert ledger.charged_usd == Decimal("0.0024")
    [line] = lines
    assert (line["total_tokens"], line["reasoning_tokens"]) == (1700, 500)


def test_a_calibrated_rate_is_the_least_a_billed_reply_is_charged() -> None:
    post = Post((503, _reply(USAGE)), (200, _reply(USAGE)))
    ledger, _ = _ledger(calibrated_usd_per_read=Decimal("0.03"))
    _client(post, ledger).complete(BODY)
    # The refused 503 costs its usage; the reply that was read costs at least $0.03.
    assert ledger.charged_usd == Decimal("0.0014") + Decimal("0.03")


def test_a_calibrated_rate_above_the_reserve_raises_the_reserve() -> None:
    ledger, _ = _ledger(max_usd="0.09", calibrated_usd_per_read=Decimal("0.08"))
    client = _client(Post((200, _reply(USAGE))), ledger)
    client.complete(BODY)
    with pytest.raises(BudgetExhausted):
        client.complete(BODY)  # $0.08 charged; another $0.08 reserve would pass $0.09


def test_ledger_lines_are_an_allowlist_without_credentials_or_frames(tmp_path: Path) -> None:
    path = tmp_path / "budget" / "attempts.jsonl"
    lines: list[dict[str, Any]] = []
    write = append_jsonl(path)

    def both(line: dict[str, Any]) -> None:
        lines.append(line)
        write(line)

    ledger = SpendLedger(
        1, Decimal("1"), prices=PRICES, run_id="run-2", sink=both, clock=lambda: NOW
    )
    post = Post((200, _reply(USAGE)))
    client = _client(post, ledger, api_key="secret-key")
    client.complete(BODY)
    with pytest.raises(BudgetExhausted):
        client.complete(BODY)
    headers, body = post.calls[0]
    assert headers["Authorization"] == "Bearer secret-key" and b"data:image" in body
    text = path.read_text(encoding="utf-8")
    for forbidden in ("Bearer", "data:image", "secret-key", "jpeg"):
        assert forbidden not in text
    assert [json.loads(row) for row in text.splitlines()] == lines
    assert all(tuple(line) == LEDGER_FIELDS for line in lines)
    made, refused = lines
    assert made == {
        "run_id": "run-2",
        "plan_sha256": None,
        "attempt": 1,
        "reserved_usd": "0.057600",
        "reconciled_usd": "0.001400",
        "input_tokens": 1000,
        "output_tokens": 200,
        "total_tokens": None,
        "reasoning_tokens": None,
        "status": 200,
        "outcome": "success",
        "acknowledged_extra_usd": None,
        "t": "2026-10-08T12:00:00+00:00",
    }
    # The refusal is recorded once, as nothing sent and nothing charged.
    assert (refused["attempt"], refused["outcome"], refused["status"]) == (2, "refused", None)
    assert (refused["reserved_usd"], refused["reconciled_usd"]) == ("0.000000", "0.000000")


def test_a_refusal_is_recorded_once_however_often_it_is_asked() -> None:
    ledger, lines = _ledger(max_attempts=1)
    client = _client(Post((200, _reply(USAGE))), ledger)
    client.complete(BODY)
    for _ in range(3):
        with pytest.raises(BudgetExhausted):
            client.complete(BODY)
    assert [line["outcome"] for line in lines] == ["success", "refused"]


def test_a_spend_the_ledger_cannot_record_keeps_its_reply_and_stops_every_later_attempt() -> None:
    def full_disk(_line: dict[str, Any]) -> None:
        raise OSError("no space left on device")

    ledger = SpendLedger(
        10, Decimal("1"), prices=PRICES, run_id="run-3", sink=full_disk, clock=lambda: NOW
    )
    post = Post((200, _reply(USAGE)))
    client = _client(post, ledger)
    # The attempt was made and billed: its reply comes back so the run can save it.
    assert client.complete(BODY).text == '{"movements":[]}'
    assert ledger.charged_usd == Decimal("0.0014")
    with pytest.raises(BudgetExhausted, match="ledger could not be written"):
        client.complete(BODY)
    assert len(post.calls) == 1
    assert "stopped: the spend ledger could not be written" in "\n".join(ledger.summary())


def test_a_refusal_the_ledger_cannot_record_is_still_a_refusal() -> None:
    def refusal_lost(line: dict[str, Any]) -> None:
        if line["outcome"] == "refused":
            raise OSError("no space left on device")

    ledger = SpendLedger(
        1, Decimal("1"), prices=PRICES, run_id="run-4", sink=refusal_lost, clock=lambda: NOW
    )
    post = Post((200, _reply(USAGE)))
    client = _client(post, ledger)
    client.complete(BODY)
    with pytest.raises(BudgetExhausted, match="--max-attempts 1"):
        client.complete(BODY)
    assert len(post.calls) == 1


def test_a_ledger_path_that_cannot_be_appended_to_fails_before_any_attempt(
    tmp_path: Path,
) -> None:
    with pytest.raises(OSError):
        append_jsonl(tmp_path)  # a folder, not a file
    path = tmp_path / "budget" / "attempts.jsonl"
    append_jsonl(path)
    assert path.read_text(encoding="utf-8") == ""  # opened once, nothing written yet


def test_reasoning_reported_without_a_total_is_charged_on_top_of_the_output() -> None:
    usage = {**USAGE, "completion_tokens_details": {"reasoning_tokens": 500}}
    ledger, _ = _ledger()
    _client(Post((200, _reply(usage))), ledger).complete(BODY)
    # Nothing says whether the 200 completion tokens include the 500: charge 700.
    assert ledger.charged_usd == Decimal("0.0024")


def test_an_attempt_with_no_reservation_is_a_bug() -> None:
    ledger, _ = _ledger()
    with pytest.raises(RuntimeError, match="no reservation"):
        ledger.reconcile(ProviderAttempt("m", 200, 0.1, 1, 1, "success"))


def test_budget_exhausted_cannot_pass_for_a_read_failure() -> None:
    # The client and route catch GeminiError, ValueError and OSError as a failed
    # read; a reply book would save it and every rescore would replay it.
    assert issubclass(BudgetExhausted, SendRefused)
    for swallowed in (GeminiError, ValueError, OSError):
        assert not issubclass(BudgetExhausted, swallowed)


@pytest.mark.parametrize(
    "kwargs",
    [
        {"max_attempts": 0},
        {"max_usd": Decimal(0)},
        {"max_usd": Decimal("NaN")},
        {"max_usd": Decimal("-1")},
        {"reserve_usd_per_attempt": Decimal(0)},
        {"calibrated_usd_per_read": Decimal(0)},
        {"calibrated_usd_per_read": Decimal("Infinity")},
    ],
)
def test_invalid_limits_are_refused(kwargs: dict[str, Any]) -> None:
    limits: dict[str, Any] = {"max_attempts": 5, "max_usd": Decimal(1), **kwargs}
    with pytest.raises(ValueError):
        SpendLedger(prices=PRICES, run_id="r", **limits)


def test_the_summary_names_the_run_the_spend_and_why_it_stopped() -> None:
    ledger, _ = _ledger(max_attempts=1, max_usd="0.50")
    client = _client(Post((200, _reply(USAGE))), ledger)
    client.complete(BODY)
    with pytest.raises(BudgetExhausted):
        client.complete(BODY)
    text = "\n".join(ledger.summary())
    assert "run-1" in text
    assert "1 of 1 HTTP attempts" in text
    assert "$0.001400 of $0.50" in text
    assert "stopped: --max-attempts 1 reached" in text


@pytest.mark.parametrize("rates", [(0, 2), (1, 0), (0, 0)])
def test_zero_token_rates_are_refused_since_the_dollar_cap_would_never_bind(
    rates: tuple[int, int],
) -> None:
    free = TokenPrices(Decimal(rates[0]), Decimal(rates[1]), "a slip")
    with pytest.raises(ValueError, match="must be positive"):
        SpendLedger(5, Decimal(1), prices=free, run_id="r")


PLAN = "a" * 64
OTHER_PLAN = "b" * 64


def _line(plan: str | None, reconciled: str, outcome: str = "success") -> dict[str, Any]:
    return {
        "run_id": "earlier",
        "plan_sha256": plan,
        "attempt": 1,
        "reserved_usd": "0.057600",
        "reconciled_usd": reconciled,
        "input_tokens": None,
        "output_tokens": None,
        "total_tokens": None,
        "reasoning_tokens": None,
        "status": None if outcome in ("refused", "acknowledged") else 200,
        "outcome": outcome,
        "acknowledged_extra_usd": None,
        "t": "2026-10-08T12:00:00+00:00",
    }


def _ledger_file(tmp_path: Path, *lines: dict[str, Any]) -> Path:
    path = tmp_path / "attempts.jsonl"
    path.write_text("".join(json.dumps(line) + "\n" for line in lines), encoding="utf-8")
    return path


def test_plan_spend_adds_up_only_the_lines_its_own_plan_spent(tmp_path: Path) -> None:
    untagged = {
        key: value
        for key, value in _line(None, "0.500000").items()
        if key not in ("plan_sha256", "acknowledged_extra_usd")
    }
    path = _ledger_file(
        tmp_path,
        untagged,
        _line(PLAN, "0.020000"),
        _line(PLAN, "0.057600", "timeout"),
        _line(PLAN, "0.000000", "refused"),
        _line(PLAN, "0.000000", "acknowledged"),
        _line(OTHER_PLAN, "0.300000"),
        _line(None, "0.400000"),
    )
    assert plan_spend(path, PLAN) == PlanSpend(
        attempts=2, charged_usd=Decimal("0.077600"), untagged_lines=1
    )
    assert plan_spend(tmp_path / "never-written.jsonl", PLAN) == PlanSpend()


@pytest.mark.parametrize(
    "text",
    ["not json\n", "[]\n", '{"run_id": "r"}\n', json.dumps(_line(PLAN, "lots")) + "\n"],
)
def test_spend_that_cannot_be_read_is_refused_not_taken_as_zero(tmp_path: Path, text: str) -> None:
    path = tmp_path / "attempts.jsonl"
    path.write_text(json.dumps(_line(PLAN, "0.010000")) + "\n" + text, encoding="utf-8")
    with pytest.raises(ValueError, match="line 2"):
        plan_spend(path, PLAN)


def test_the_dollar_cap_counts_what_the_plans_earlier_invocations_charged() -> None:
    # $0.10 cap: $0.042 charged earlier leaves room for one $0.0576 reserve; after that
    # $0.0014 attempt the next reserve would pass the cap.
    earlier = PlanSpend(attempts=3, charged_usd=Decimal("0.042"))
    ledger, lines = _ledger(max_usd="0.10", plan_sha256=PLAN, earlier=earlier)
    client = _client(Post((200, _reply(USAGE))), ledger)
    client.complete(BODY)
    with pytest.raises(BudgetExhausted, match=r"\$0\.042000 charged earlier under this run plan"):
        client.complete(BODY)
    assert ledger.attempts_made == 1
    assert (ledger.plan_attempts, ledger.plan_charged_usd) == (4, Decimal("0.0434"))
    assert ledger.cap_spent
    assert [line["plan_sha256"] for line in lines] == [PLAN, PLAN]
    assert "run plan sha256 aaaaaaaaaaaa: $0.043400 charged in 4 HTTP attempts" in "\n".join(
        ledger.summary()
    )


def test_an_acknowledged_extra_raises_the_plans_ceiling_and_is_recorded_first() -> None:
    # $0.09 spent of a $0.10 cap; $0.048 more acknowledged leaves room for one reserve.
    earlier = PlanSpend(attempts=2, charged_usd=Decimal("0.09"))
    ledger, lines = _ledger(
        max_usd="0.10",
        plan_sha256=PLAN,
        earlier=earlier,
        acknowledged_extra_usd=Decimal("0.048"),
    )
    # The acknowledgement is on disk before anything is sent, and is no attempt.
    [acknowledged] = lines
    assert (acknowledged["outcome"], acknowledged["attempt"]) == ("acknowledged", 0)
    assert acknowledged["acknowledged_extra_usd"] == "0.048000"
    client = _client(Post((200, _reply(USAGE))), ledger)
    client.complete(BODY)
    with pytest.raises(BudgetExhausted, match=r"and the \$0\.048 acknowledged beyond it reached"):
        client.complete(BODY)
    assert [line["acknowledged_extra_usd"] for line in lines] == ["0.048000"] * 3
    assert [line["outcome"] for line in lines] == ["acknowledged", "success", "refused"]


def test_earlier_spend_and_an_acknowledgement_belong_to_a_run_plan() -> None:
    with pytest.raises(ValueError, match="belong to a run plan"):
        SpendLedger(5, Decimal(1), prices=PRICES, run_id="r", earlier=PlanSpend())
    with pytest.raises(ValueError, match="belong to a run plan"):
        SpendLedger(5, Decimal(1), prices=PRICES, run_id="r", acknowledged_extra_usd=Decimal("0.5"))


@pytest.mark.parametrize(
    "charged,acknowledged,said",
    [
        ("0.00", None, None),
        ("0.04", None, None),  # $0.04 + $0.0576 fits under $0.10
        ("0.05", None, "cap is spent"),
        ("0.05", "0.10", None),
        ("0.05", "0.001", "acknowledged beyond it are spent"),
        ("0.04", "0.10", "only for a run plan whose cap is spent"),
    ],
)
def test_a_resume_is_refused_once_the_plans_cap_is_spent(
    charged: str, acknowledged: str | None, said: str | None
) -> None:
    refusal = resume_refusal(
        PlanSpend(attempts=2, charged_usd=Decimal(charged)),
        Decimal("0.10"),
        RESERVE_USD_PER_ATTEMPT,
        None if acknowledged is None else Decimal(acknowledged),
    )
    if said is None:
        assert refusal is None
    else:
        assert refusal is not None and said in refusal
    if said == "cap is spent":
        assert refusal is not None and "--acknowledge-extra-usd" in refusal


def test_a_calibrated_rate_raises_what_each_attempt_reserves() -> None:
    assert reserve_per_attempt(None) == RESERVE_USD_PER_ATTEMPT
    assert reserve_per_attempt(Decimal("0.01")) == RESERVE_USD_PER_ATTEMPT
    assert reserve_per_attempt(Decimal("0.08")) == Decimal("0.08")


def test_worst_case_and_suggested_caps_follow_the_budget_protocol() -> None:
    # Plan section 6: reads x 9 attempts x $0.0576; --max-usd = 1.3 x reads x p
    # rounded up to $0.05; --max-attempts = ceil(1.1 x reads) + 3.
    assert worst_case_usd(160, 9) == Decimal("82.9440")
    assert suggested_caps(36, Decimal("0.04")) == (Decimal("1.90"), 43)
    assert suggested_caps(90, Decimal("0.04")) == (Decimal("4.70"), 102)
    assert suggested_caps(37, Decimal("0.04")) == (Decimal("1.95"), 44)
    assert suggested_caps(160, Decimal("0.04")) == (Decimal("8.35"), 179)


def test_an_estimate_adds_what_a_contracts_extra_characters_cost() -> None:
    rates = TokenPrices(Decimal("0.75"), Decimal("3.75"), "test rates")
    # 4000 more request characters are 1000 input tokens; 400 reply characters 100 output.
    assert estimated_usd_per_read(Decimal("0.025"), 4000, Decimal(400), rates) == Decimal(
        "0.025"
    ) + Decimal("0.00075") + Decimal("0.000375")
    assert estimated_usd_per_read(Decimal("0.025"), 0, Decimal(0), rates) == Decimal("0.025")
    # A contract that sends less than the reference costs less.
    assert estimated_usd_per_read(Decimal("0.025"), -4000, Decimal(0), rates) < Decimal("0.025")
    assert CHARS_PER_TOKEN == 4


# --- The reserve follows the run's token rates and its contract's ceiling -------------

DOUBLED = TokenPrices(Decimal("1.50"), Decimal("7.50"), "2027 rates")


@pytest.mark.parametrize(
    ("input_rate", "output_rate", "reserve"),
    [
        ("0.75", "3.75", "0.0576"),  # the rates it was sized at
        ("1.50", "7.50", "0.1152"),  # 2027: both doubled
        ("0.50", "2.00", "0.0576"),  # cheaper never lowers it
        ("1.50", "3.75", "0.1152"),  # the larger ratio decides
        ("1", "2", "0.0768"),  # this file's PRICES, rounded up, not 0.07679999...
    ],
)
def test_the_reserve_scales_with_the_dearer_token_rate(
    input_rate: str, output_rate: str, reserve: str
) -> None:
    prices = TokenPrices(Decimal(input_rate), Decimal(output_rate), "rates")
    assert priced_reserve(prices) == Decimal(reserve)
    assert str(priced_reserve(prices)) == reserve
    assert price_scale(prices) >= 1


def test_the_reserve_grows_with_an_effort_arms_output_ceiling() -> None:
    assert priced_reserve(RESERVE_PRICES, RESERVE_OUTPUT_TOKENS) == RESERVE_USD_PER_ATTEMPT
    # 24576 more output tokens at $3.75 per million: $0.09216 on top of $0.0576.
    assert priced_reserve(RESERVE_PRICES, 32768) == Decimal("0.14976")
    assert priced_reserve(DOUBLED, 32768) == Decimal("0.29952")
    # A ceiling below production's never lowers the reserve.
    assert priced_reserve(RESERVE_PRICES, 1024) == RESERVE_USD_PER_ATTEMPT
    for invalid in (0, -1, True):
        with pytest.raises(ValueError, match="max_tokens"):
            priced_reserve(RESERVE_PRICES, invalid)


def test_a_calibrated_rate_above_the_priced_reserve_wins() -> None:
    assert scaled_reserve(DOUBLED, Decimal("0.2")) == Decimal("0.2")
    assert scaled_reserve(DOUBLED, Decimal("0.01")) == Decimal("0.1152")
    assert scaled_reserve(DOUBLED, None, 32768) == Decimal("0.29952")


def test_a_resume_at_doubled_rates_counts_the_doubled_reserve() -> None:
    earlier = PlanSpend(attempts=1, charged_usd=Decimal("0.05"))
    cap = Decimal("0.15")
    # 0.05 + 0.0576 fits under $0.15; 0.05 + 0.1152 does not.
    assert resume_refusal(earlier, cap, scaled_reserve(RESERVE_PRICES, None), None) is None
    refused = resume_refusal(earlier, cap, scaled_reserve(DOUBLED, None), None)
    assert refused is not None and "an attempt reserves $0.115200" in refused


def test_a_ledger_reserving_at_doubled_rates_refuses_sooner() -> None:
    def attempts(prices: TokenPrices) -> int:
        post = Post(TimeoutError())  # unknown usage: each attempt stays at its reserve
        ledger = SpendLedger(
            100, Decimal("0.20"), priced_reserve(prices), prices=prices, run_id="r"
        )
        with pytest.raises(BudgetExhausted, match=r"--max-usd \$0\.20"):
            for _ in range(10):
                try:
                    _client(post, ledger).complete(BODY)
                except GeminiError:
                    pass
        return ledger.attempts_made

    assert attempts(RESERVE_PRICES) == 3
    assert attempts(DOUBLED) == 1


def test_an_explicit_reserve_is_honoured_and_the_default_is_unchanged() -> None:
    assert _ledger()[0].reserve_usd == RESERVE_USD_PER_ATTEMPT
    assert _ledger(reserve_usd_per_attempt=Decimal("0.3"))[0].reserve_usd == Decimal("0.3")
