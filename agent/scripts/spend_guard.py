"""A hard cap on what one evaluation run may spend at Gemini, checked before every attempt.

``SpendLedger`` is the ``GeminiClient`` meter for a paid run. Before each HTTP
attempt (a retry is an attempt) it reserves the most one attempt can cost, and
refuses the attempt, sending nothing, once it would pass ``--max-attempts`` or
leave less than a whole reserve under ``--max-usd``. After the attempt it
reconciles the reserve to the attempt's usage-priced cost; an attempt with
unknown usage (a timeout, a lost reply) stays charged at the reserve. Once it has
refused, it refuses every later attempt, so a run stopped by its cap makes no
further request while the rest of the recording is replayed. A ledger line that
cannot be written stops it the same way: the attempt it was recording was already
made and paid for, so that attempt's reply is still returned (to be saved, not
bought again), and the next attempt is refused. ``append_jsonl`` opens its file
when it is made, so a ledger that cannot be appended to fails before any attempt.

``BudgetExhausted`` is not a read failure: the client, the transport and the
route let it through, no reply book saves it, and the evaluator writes no receipt.

The dollar cap belongs to the run plan, not to one invocation. Every line names
the plan it was spent under (``plan_sha256``); ``plan_spend`` adds up what the
plan's earlier invocations charged, and the ledger counts it against the cap, so
resuming a run never grants the cap again. Once it is spent, ``resume_refusal``
refuses another invocation unless a person acknowledges a further amount beyond
it (``--acknowledge-extra-usd``), which every line of that invocation records.
``--max-attempts`` bounds each invocation's attempts, retries included.

Each attempt, the first refusal and an acknowledgement are one ledger line of the
fields in ``LEDGER_FIELDS`` and nothing else: no key, header, frame or reply text.
"""

from __future__ import annotations

import json
import math
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import ROUND_CEILING, Decimal, InvalidOperation
from pathlib import Path
from typing import Any, NoReturn

from scripts.clip_contract import ProviderAttempt, SendRefused
from scripts.clip_measurement import TokenPrices, attempt_cost

#: The most one HTTP attempt can cost (plan section 0.8): a full clip with the
#: whole output budget spent, at the paid tier's rates.
RESERVE_USD_PER_ATTEMPT = Decimal("0.0576")
#: The rates and the output budget ``RESERVE_USD_PER_ATTEMPT`` was sized at: the paid
#: tier's 2026 prices, and production's ``max_tokens``.
RESERVE_PRICES = TokenPrices(
    Decimal("0.75"), Decimal("3.75"), "2026 paid-tier rates the reserve was sized at"
)
RESERVE_OUTPUT_TOKENS = 8192
#: The planning rate per read until real reads measure it (plan section 6).
PLANNING_USD_PER_READ = Decimal("0.04")
#: A ledger line's fields, in order. Nothing else is ever written.
LEDGER_FIELDS = (
    "run_id",
    "plan_sha256",
    "attempt",
    "reserved_usd",
    "reconciled_usd",
    "input_tokens",
    "output_tokens",
    "total_tokens",
    "reasoning_tokens",
    "status",
    "outcome",
    "acknowledged_extra_usd",
    "t",
)
#: A line written before lines named their run plan: read, but no plan's spend.
UNTAGGED_LEDGER_FIELDS = tuple(
    name for name in LEDGER_FIELDS if name not in ("plan_sha256", "acknowledged_extra_usd")
)
#: Lines that record no HTTP attempt: a refusal, and spend past a plan's cap acknowledged.
_NOT_ATTEMPTS = frozenset({"refused", "acknowledged"})


class BudgetExhausted(SendRefused):
    """The run's spend cap refused an HTTP attempt; nothing was sent."""


def _usd(value: Decimal) -> str:
    return f"{value:.6f}"


def _positive(name: str, value: Decimal) -> Decimal:
    if not value.is_finite() or value <= 0:
        raise ValueError(f"{name} must be a positive finite amount")
    return value


def _utc_now() -> datetime:
    return datetime.now(UTC)


def _discard(_line: dict[str, Any]) -> None:
    pass


def reserve_per_attempt(
    calibrated_usd_per_read: Decimal | None,
    reserve_usd_per_attempt: Decimal = RESERVE_USD_PER_ATTEMPT,
) -> Decimal:
    """What each attempt reserves: the most one can cost, or the calibrated rate if higher."""
    return max(reserve_usd_per_attempt, calibrated_usd_per_read or reserve_usd_per_attempt)


def price_scale(prices: TokenPrices) -> Decimal:
    """How much dearer ``prices`` are than ``RESERVE_PRICES``: the larger of the input
    and output ratios, never below 1. An upper bound whatever the reserve's split."""
    return max(
        Decimal(1),
        prices.input_usd_per_million / RESERVE_PRICES.input_usd_per_million,
        prices.output_usd_per_million / RESERVE_PRICES.output_usd_per_million,
    )


def priced_reserve(prices: TokenPrices, max_tokens: int = RESERVE_OUTPUT_TOKENS) -> Decimal:
    """The most one HTTP attempt can cost at ``prices`` with an output ceiling of
    ``max_tokens``: the one reserve a run, its resume check and its preflight use.

    ``RESERVE_USD_PER_ATTEMPT`` scaled by ``price_scale``, plus every output token the
    ceiling allows past ``RESERVE_OUTPUT_TOKENS`` at the output rate (a reasoning
    arm's 32768). Rounded up to a millionth of a dollar, so it never undershoots:
    $0.0576 at 2026 rates and 8192, $0.1152 at $1.50/$7.50, $0.14976 at 2026 rates
    and 32768. A ceiling below 8192 never lowers it.
    """
    if isinstance(max_tokens, bool) or max_tokens < 1:
        raise ValueError("max_tokens must be a positive whole number of tokens")
    extra = max(0, max_tokens - RESERVE_OUTPUT_TOKENS) * prices.output_usd_per_million
    reserve = RESERVE_USD_PER_ATTEMPT * price_scale(prices) + extra / 1_000_000
    return reserve.quantize(Decimal("0.000001"), rounding=ROUND_CEILING).normalize()


def scaled_reserve(
    prices: TokenPrices,
    calibrated_usd_per_read: Decimal | None,
    max_tokens: int = RESERVE_OUTPUT_TOKENS,
) -> Decimal:
    """What ``SpendLedger`` reserves per attempt for a run at ``prices`` and ``max_tokens``
    with a calibrated rate: the same figure a resume check must count."""
    return reserve_per_attempt(calibrated_usd_per_read, priced_reserve(prices, max_tokens))


@dataclass(frozen=True)
class PlanSpend:
    """What one run plan's earlier invocations spent, read back from the ledger."""

    #: HTTP attempts they made, retries included.
    attempts: int = 0
    #: What those attempts were charged.
    charged_usd: Decimal = Decimal(0)
    #: Lines written before lines named their run plan: their spend is no plan's.
    untagged_lines: int = 0


def plan_spend(path: Path, plan_sha256: str) -> PlanSpend:
    """Every line of the ledger at ``path`` spent under the plan ``plan_sha256``, added up.

    A ledger not written yet has spent nothing. A line that is not a ledger line is a
    ``ValueError``: spend that cannot be read is never taken as zero.
    """
    if not path.exists():
        return PlanSpend()
    attempts = 0
    charged = Decimal(0)
    untagged = 0
    for number, text in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not text.strip():
            continue
        try:
            line = json.loads(text)
        except (ValueError, RecursionError) as error:
            raise ValueError(f"ledger line {number} is not JSON") from error
        if not isinstance(line, dict) or tuple(line) not in (
            LEDGER_FIELDS,
            UNTAGGED_LEDGER_FIELDS,
        ):
            raise ValueError(f"ledger line {number} is not a spend ledger line")
        if "plan_sha256" not in line:
            untagged += 1
            continue
        if line["plan_sha256"] != plan_sha256:
            continue
        try:
            usd = Decimal(line["reconciled_usd"])
        except (InvalidOperation, TypeError, ValueError) as error:
            raise ValueError(f"ledger line {number}: reconciled_usd is not an amount") from error
        if not usd.is_finite() or usd < 0:
            raise ValueError(f"ledger line {number}: reconciled_usd is not an amount")
        charged += usd
        attempts += line["outcome"] not in _NOT_ATTEMPTS
    return PlanSpend(attempts, charged, untagged)


def resume_refusal(
    earlier: PlanSpend,
    max_usd: Decimal,
    reserve_usd: Decimal,
    acknowledged_extra_usd: Decimal | None,
) -> str | None:
    """Why another invocation under a run plan may not start, or ``None`` when it may.

    The plan's cap is spent once what its earlier invocations charged leaves less
    than one attempt's reserve under ``max_usd``. Then only a person's acknowledged
    amount beyond the cap, in all, lets it go on; an acknowledgement the plan does
    not need is refused too, so it is never passed out of habit.
    """
    spent = earlier.charged_usd + reserve_usd > max_usd
    charged = (
        f"its earlier invocations charged ${_usd(earlier.charged_usd)} in "
        f"{earlier.attempts} HTTP attempts, and an attempt reserves ${_usd(reserve_usd)}"
    )
    if acknowledged_extra_usd is None:
        if not spent:
            return None
        return (
            f"this run plan's ${max_usd} cap is spent: {charged}. Going on would spend past "
            "the plan: write a new plan with an approved cap, or pass --acknowledge-extra-usd "
            "with the most the owner approves this plan may spend beyond its cap, in all"
        )
    if not spent:
        return (
            f"--acknowledge-extra-usd is only for a run plan whose cap is spent, and this one "
            f"has ${_usd(max_usd - earlier.charged_usd)} of its ${max_usd} left: leave it out"
        )
    if earlier.charged_usd + reserve_usd > max_usd + acknowledged_extra_usd:
        return (
            f"this run plan's ${max_usd} cap and the ${acknowledged_extra_usd} acknowledged "
            f"beyond it are spent: {charged}"
        )
    return None


class SpendLedger:
    """Reserves before each HTTP attempt and reconciles after it; see the module notes.

    The reserve defaults to ``RESERVE_USD_PER_ATTEMPT``. A caller pricing a real run
    passes ``reserve_usd_per_attempt=priced_reserve(prices, max_tokens)``, so the
    reserve follows the run's token rates and its contract's output ceiling.
    """

    def __init__(
        self,
        max_attempts: int,
        max_usd: Decimal,
        reserve_usd_per_attempt: Decimal = RESERVE_USD_PER_ATTEMPT,
        *,
        prices: TokenPrices,
        run_id: str,
        calibrated_usd_per_read: Decimal | None = None,
        plan_sha256: str | None = None,
        earlier: PlanSpend | None = None,
        acknowledged_extra_usd: Decimal | None = None,
        sink: Callable[[dict[str, Any]], None] = _discard,
        clock: Callable[[], datetime] = _utc_now,
    ) -> None:
        if isinstance(max_attempts, bool) or max_attempts < 1:
            raise ValueError("max_attempts must be at least one")
        self.max_attempts = max_attempts
        self.max_usd = _positive("max_usd", max_usd)
        reserve = _positive("reserve_usd_per_attempt", reserve_usd_per_attempt)
        #: The least a reply that was read is charged, from AI Studio's own total
        #: when the provider's usage leaves thinking out.
        self.calibrated_usd_per_read = (
            None
            if calibrated_usd_per_read is None
            else _positive("calibrated_usd_per_read", calibrated_usd_per_read)
        )
        self.reserve_usd = reserve_per_attempt(self.calibrated_usd_per_read, reserve)
        if prices.input_usd_per_million <= 0 or prices.output_usd_per_million <= 0:
            raise ValueError(
                "a paid run's token rates must be positive: at a zero rate an attempt "
                "is charged nothing and the dollar cap never stops the run"
            )
        if plan_sha256 is None and (earlier is not None or acknowledged_extra_usd is not None):
            raise ValueError("earlier spend and an acknowledged extra belong to a run plan")
        self.prices = prices
        self.run_id = run_id
        #: The run plan the spend is under; ``None`` for the accounting probe, which has none.
        self.plan_sha256 = plan_sha256
        #: What the plan's earlier invocations spent: counted against its cap.
        self.earlier = earlier or PlanSpend()
        #: What a person allowed the plan to spend beyond its cap, in all.
        self.acknowledged_extra_usd = (
            None
            if acknowledged_extra_usd is None
            else _positive("acknowledged_extra_usd", acknowledged_extra_usd)
        )
        self._sink = sink
        self._clock = clock
        #: HTTP attempts reserved, and so made or being made.
        self.attempts_made = 0
        #: What reconciled attempts were charged.
        self.charged_usd = Decimal(0)
        #: Why attempts are now refused; ``None`` until the cap is reached.
        self.refusal: str | None = None
        self._outstanding = 0
        self._outcomes: Counter[str] = Counter()
        if self.acknowledged_extra_usd is not None:
            # On disk before anything is sent, whether or not anything then is.
            self._write(
                attempt=0,
                reserved_usd=_usd(Decimal(0)),
                reconciled_usd=_usd(Decimal(0)),
                input_tokens=None,
                output_tokens=None,
                total_tokens=None,
                reasoning_tokens=None,
                status=None,
                outcome="acknowledged",
            )

    @property
    def committed_usd(self) -> Decimal:
        """Charged so far, plus a whole reserve for each attempt not yet reconciled."""
        return self.charged_usd + self._outstanding * self.reserve_usd

    @property
    def ceiling_usd(self) -> Decimal:
        """The most the run plan may spend in all: its cap, plus any acknowledged extra."""
        return self.max_usd + (self.acknowledged_extra_usd or 0)

    @property
    def plan_charged_usd(self) -> Decimal:
        """What the run plan has been charged: earlier invocations, and this one so far."""
        return self.earlier.charged_usd + self.charged_usd

    @property
    def plan_attempts(self) -> int:
        """HTTP attempts made under the run plan: earlier invocations, and this one."""
        return self.earlier.attempts + self.attempts_made

    @property
    def cap_spent(self) -> bool:
        """Whether one more attempt's reserve would take the plan past its ceiling."""
        return self.earlier.charged_usd + self.committed_usd + self.reserve_usd > self.ceiling_usd

    def reserve(self) -> None:
        """Called before each HTTP attempt: hold a reserve, or refuse the attempt."""
        if self.refusal is not None:
            raise BudgetExhausted(self.refusal)
        if self.attempts_made >= self.max_attempts:
            self._refuse(f"--max-attempts {self.max_attempts} reached")
        if self.cap_spent:
            cap = f"--max-usd ${self.max_usd}"
            if self.acknowledged_extra_usd is not None:
                cap += f" and the ${self.acknowledged_extra_usd} acknowledged beyond it"
            earlier = (
                f"${_usd(self.earlier.charged_usd)} charged earlier under this run plan, "
                if self.earlier.attempts or self.earlier.charged_usd
                else ""
            )
            self._refuse(
                f"{cap} reached: {earlier}${_usd(self.committed_usd)} committed, "
                f"and the next attempt reserves ${_usd(self.reserve_usd)}"
            )
        self.attempts_made += 1
        self._outstanding += 1

    def reconcile(self, attempt: ProviderAttempt) -> None:
        """Called with each attempt made: charge its cost in place of its reserve."""
        if self._outstanding == 0:
            raise RuntimeError("an HTTP attempt was made with no reservation")
        self._outstanding -= 1
        cost = attempt_cost(attempt, self.prices)
        charged = self.reserve_usd if cost is None else cost
        if self.calibrated_usd_per_read is not None and attempt.status == 200:
            charged = max(charged, self.calibrated_usd_per_read)
        self.charged_usd += charged
        self._outcomes[attempt.outcome] += 1
        self._write(
            attempt=self.attempts_made - self._outstanding,
            reserved_usd=_usd(self.reserve_usd),
            reconciled_usd=_usd(charged),
            input_tokens=attempt.input_tokens,
            output_tokens=attempt.output_tokens,
            total_tokens=attempt.total_tokens,
            reasoning_tokens=attempt.reasoning_tokens,
            status=attempt.status,
            outcome=attempt.outcome,
        )

    def summary(self) -> list[str]:
        """What the run spent and, if it was stopped, why."""
        charged = f"charged ${_usd(self.charged_usd)}"
        lines = [
            f"Spend ledger: run {self.run_id}",
            f"  {self.attempts_made} of {self.max_attempts} HTTP attempts allowed were made; "
            + (charged + f" of ${self.max_usd}" if self.plan_sha256 is None else charged),
        ]
        if self.plan_sha256 is not None:
            lines.append(
                f"  run plan sha256 {self.plan_sha256[:12]}: ${_usd(self.plan_charged_usd)} "
                f"charged in {self.plan_attempts} HTTP attempts by every invocation under it, "
                f"of its ${self.max_usd} cap"
                + (
                    ""
                    if self.acknowledged_extra_usd is None
                    else f" and the ${self.acknowledged_extra_usd} acknowledged beyond it"
                )
            )
        lines.append(
            f"  each attempt reserved ${_usd(self.reserve_usd)} before it was sent; "
            "an attempt with unknown usage stays charged at its reserve"
        )
        if self._outcomes:
            lines.append(
                "  attempts by outcome: "
                + ", ".join(
                    f"{outcome} {count}" for outcome, count in sorted(self._outcomes.items())
                )
            )
        if self.refusal is not None:
            lines.append(f"  stopped: {self.refusal}; nothing was sent after it")
        return lines

    def _refuse(self, reason: str) -> NoReturn:
        self.refusal = reason
        self._write(
            attempt=self.attempts_made + 1,
            reserved_usd=_usd(Decimal(0)),
            reconciled_usd=_usd(Decimal(0)),
            input_tokens=None,
            output_tokens=None,
            total_tokens=None,
            reasoning_tokens=None,
            status=None,
            outcome="refused",
        )
        raise BudgetExhausted(reason)

    def _write(self, **values: object) -> None:
        acknowledged = self.acknowledged_extra_usd
        line = {
            "run_id": self.run_id,
            "plan_sha256": self.plan_sha256,
            **values,
            "acknowledged_extra_usd": None if acknowledged is None else _usd(acknowledged),
            "t": self._clock().isoformat(),
        }
        assert tuple(line) == LEDGER_FIELDS, "a ledger line carries exactly LEDGER_FIELDS"
        try:
            self._sink(line)
        except Exception as error:
            # Spend that cannot be recorded is not made again: refuse every later
            # attempt. Raising here would throw away a reply that was already paid for.
            self.refusal = self.refusal or f"the spend ledger could not be written ({error})"


def append_jsonl(path: Path) -> Callable[[dict[str, Any]], None]:
    """A ledger sink appending one JSON line per call to ``path``, closed after each.

    The file is opened for appending once now, so a path that cannot be written
    (a folder, a locked file, no permission) raises ``OSError`` before anything is sent.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8"):
        pass

    def write(line: dict[str, Any]) -> None:
        with path.open("a", encoding="utf-8") as ledger:
            ledger.write(json.dumps(line) + "\n")

    return write


def worst_case_usd(
    reads: int, attempts_per_read: int, reserve_usd: Decimal = RESERVE_USD_PER_ATTEMPT
) -> Decimal:
    """Every read sent the most times it can be, each attempt at the most it can cost."""
    return reads * attempts_per_read * reserve_usd


#: Characters one token of English prompt or JSON text holds: for estimating text a
#: contract adds, never for billing.
CHARS_PER_TOKEN = 4


def estimated_usd_per_read(
    reference_usd_per_read: Decimal,
    extra_request_chars: int,
    extra_reply_chars: Decimal,
    prices: TokenPrices,
) -> Decimal:
    """An earlier run's measured cost per read, plus what a contract's added characters
    cost at ``prices``: ``extra_request_chars`` on every request (input) and
    ``extra_reply_chars`` on every reply (output), ``CHARS_PER_TOKEN`` to a token.

    A planning estimate, never a charge. Reasoning the added rules cost is not
    estimated, so the plan's cap keeps its 1.3 margin (``suggested_caps``).
    """
    added = (
        Decimal(extra_request_chars) * prices.input_usd_per_million
        + extra_reply_chars * prices.output_usd_per_million
    ) / (CHARS_PER_TOKEN * 1_000_000)
    return reference_usd_per_read + added


def suggested_caps(reads: int, usd_per_read: Decimal) -> tuple[Decimal, int]:
    """Plan section 6: ``--max-usd`` = 1.3 x reads x rate, rounded up to $0.05;
    ``--max-attempts`` = ceil(1.1 x reads) + 3."""
    step = Decimal("0.05")
    usd = (Decimal("1.3") * reads * usd_per_read / step).to_integral_value(ROUND_CEILING) * step
    return usd, math.ceil(Decimal("1.1") * reads) + 3
