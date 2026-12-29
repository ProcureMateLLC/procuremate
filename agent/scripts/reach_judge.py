"""The reach judge's trainer and the go/no-go gates it must pass first (plan section 3).

Evaluation tooling only: nothing here changes the Helper, and the hand rule stays
the trigger. The camera model workflow plan allows one learned model, a reach judge
(section 3.4 of docs/superpowers/specs/2026-10-08-camera-model-workflow-plan.md),
and only once every gate of section 3.5 holds; its verdict today is no-go (3.6).
This module is that trainer and that checker, so the verdict comes from the data.

From ``agent/``, ``python -B -m scripts.reach_judge <command>``:

- ``dataset --registry R --features F --labels L [--truth T] --out D`` assembles the
  training table from candidate feature logs (``evaluate_event_detection
  --log-candidate-features``; repeat any flag). Each candidate window is labelled
  again from adjudicated truth: positive when a take or put-back's contact lies
  within 1.0 s of it (``reach_features.label_windows``); the log's own label, from
  whatever labels it was made with, is never used. A clip gives rows only when its
  session's consent allows both ``numeric_features`` and ``training``
  (``dataset_registry.consent_refusals``: a consent reference, the people in frame
  confirmed, the recording not left out, retention not lapsed), the session names
  its installation (an internal mount, attested, first recorded after the features'
  registration on ``FEATURES_REGISTERED_ON``), is neither a holdout nor sealed, the
  recording is not regression-exposed, and human-adjudicated truth version 2 covers
  the clip. Every other clip is refused, with each reason, by session.
- ``train --registry R --dataset D --out O`` rechecks every row's consent against the
  registry as it stands, then fits the judge under nested leave-one-installation-out
  and compares it with the hand rule on the same candidates. With ``--emit A
  --expect-sha S`` (and the gate inputs) it writes the artifact only when every gate
  passes and the artifact file's bytes hash to S, the committed pin; otherwise nothing.
- ``gates --registry R [--dataset D] [--receipt P] ... --out O`` evaluates G1-G7.

The judge is an L2 logistic regression over ``COMPACT_8``, in that order, fitted on
windows standardized with the training fold's means and scales, by a fixed number
of Newton steps with step halving: no randomness, and rows sorted first, so the same
data gives the same artifact byte for byte whatever order it arrived in. A window
with no hand in it is never kept, as by the hand rule. The outer folds hold out each
installation in turn and report; inside each, the remaining installations' own
leave-one-out scores choose the threshold that keeps the fewest false candidates
while losing at most 0.5 of the stock actions the hand rule hits per 100 stock
actions: half of G3's bar, so the held-out loss G3 tests is not decided by noise.
Counting is over candidate windows: a kept window with no take or put-back within
1.0 s is a false candidate; a stock action is hit when a kept window holds its
contact within 1.0 s; an action the rule hits and the judge misses is lost, whatever
the judge gains elsewhere. G3 is decided at the close shelf (far placements are
informational), where the change in false candidates gets an exact sign-flip test
over held-out installations; its 95% interval needs at least 6 of them.

Every output is private: refused inside a git checkout, and anywhere but below a
folder of the data root that ``dataset_registry forget`` scans. Each one (the
dataset, the train and gates reports, the artifact) names the clips its numbers
come from, so forgetting a session finds every one of them.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from collections import Counter, defaultdict
from collections.abc import Callable, Collection, Mapping, Sequence
from dataclasses import asdict, dataclass
from datetime import UTC, date, datetime
from functools import cache
from pathlib import Path
from typing import Annotated, Any, Literal

import numpy as np
import numpy.typing as npt
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from scripts import reach_features
from scripts.clip_contract import _strict_constant, _unique_keys
from scripts.dataset_registry import (
    RegisteredSession,
    Registry,
    Session,
    Use,
    consent_refusals,
    forget_scans,
    load_registry,
    read_session,
)
from scripts.event_labels import ClipLabels, Detected, LabelledEvent, parse_labels
from scripts.exact_clip_truth import ExactTruth, parse_exact_truth
from scripts.private_paths import refuse_inside_git
from scripts.reach_features import COMPACT_8, hand_rule, label_windows
from scripts.reviewer_scorecard import (
    PAIRED_ON,
    PairedAction,
    compare,
    placement,
    read_outcomes,
)
from scripts.source_pins import file_sha
from scripts.trigger_taxonomy import STOCK_KINDS

SCHEMA = "reach-judge-v1"
DATASET_SCHEMA = "reach-judge-dataset-v1"
TRAIN_REPORT_SCHEMA = "reach-judge-train-report-v1"
GATES_SCHEMA = "reach-judge-gates-v1"
#: The judge's inputs, in order: registered in advance (reach-judge-preregistration.md).
FEATURES = COMPACT_8
#: A window is positive when a take or put-back's contact lies within this of it.
LABEL_SLACK_S = reach_features.LABEL_SLACK_S
#: The day ``COMPACT_8`` was registered (reach-judge-preregistration.md). The
#: registration is valid only on footage recorded after it: a session first recorded
#: on or before this day never trains, and such a holdout never tests the judge.
FEATURES_REGISTERED_ON = date(2026, 10, 8)
#: The uses a session's consent must allow before its numbers train anything (G7).
TRAINING_USES: tuple[Use, ...] = ("numeric_features", "training")

# The fit, fixed in advance: nothing here is tuned on the data.
#: Ridge penalty on the standardized weights (never on the bias).
L2 = 1.0
NEWTON_STEPS = 30
#: Stock actions the hand rule hits that the chosen threshold may lose, per 100 stock
#: actions: half of G3's bar, so a judge chosen at the bar does not fail it held out
#: half the time by chance.
SELECTION_MAX_LOSS_PER_100 = 0.5
#: The artifact's numbers are rounded to this many significant digits, so last-bit
#: floating-point differences between machines leave its bytes alone (short of a value
#: on a rounding boundary).
SIGNIFICANT_DIGITS = 12
_MIN_SCALE = 1e-12
_BIAS_RIDGE = 1e-9
_MIN_STEP = 2.0**-20

# The gates' bars (plan section 3.5).
MIN_NESTED_INSTALLATIONS = 3
MIN_CLOSE_INSTALLATIONS = 3
MIN_STOCK_ACTIONS = 300
MIN_HARD_NEGATIVES = 200
#: A sealed whole-installation holdout big enough for a false-card claim, or a recall one.
HOLDOUT_SECONDS = 4.5 * 3600
HOLDOUT_STOCK_ACTIONS = 440
MIN_FALSE_CARDS_PER_IDLE_HOUR = 0.5
MIN_ADDRESSABLE_SHARE = 0.05
#: Miss causes a judge in place of the hand rule could recover: the rule's own gates
#: (``trigger_taxonomy``). A window never opened, or claimed by a neighbour, it cannot.
JUDGE_ADDRESSABLE_CAUSES = ("held_to_lens", "duration", "depth")
MIN_FALSE_DROP = 0.40
#: Stock actions the hand rule hits that the judge may lose held out, per 100 (G3).
MAX_HIT_LOSS_PER_100 = 1.0
#: One side of a two-sided 95% interval: a fall is claimed only at or below it.
ALPHA_ONE_SIDED = 0.025
#: The fewest units an exact sign-flip test needs before any result reaches
#: ``ALPHA_ONE_SIDED``: 1/64 is the first power of a half at or under 2.5%.
MIN_SIGN_FLIP_UNITS = next(units for units in range(1, 64) if 2.0**-units <= ALPHA_ONE_SIDED)
#: Up to this many installations the interval is enumerated (2**20 subset means).
MAX_INTERVAL_UNITS = 20
#: A paired action moving into one of these is a loss no gain elsewhere makes up for
#: (plan section 2.5, lever rule 3).
DANGEROUS_BUCKETS = ("silent_miss", "one_tap_wrong")

GateName = Literal["G1", "G2", "G3", "G4", "G5", "G6", "G7"]
Status = Literal["PASS", "FAIL", "PENDING"]
FloatArray = npt.NDArray[np.float64]
_SHA = r"^[0-9a-f]{64}$"


# --- The training table ---------------------------------------------------------------


@dataclass(frozen=True)
class Candidate:
    """One relaxed candidate window of an eligible clip."""

    session: str
    installation: str
    clip: str
    setup: str
    window: int
    #: ``COMPACT_8``, in order; ``None`` when no hand was seen in the window.
    x: tuple[float, ...] | None
    #: The shipped rule's call on the window: the baseline.
    hand_rule: bool
    #: The clip's stock actions (takes and put-backs, in label order) whose contact
    #: lies within ``LABEL_SLACK_S`` of the window.
    covers: tuple[int, ...]

    @property
    def positive(self) -> bool:
        return bool(self.covers)


@dataclass(frozen=True)
class ClipActions:
    """An eligible clip and how many adjudicated stock actions it holds."""

    session: str
    installation: str
    clip: str
    setup: str
    stock_actions: int


@dataclass(frozen=True)
class SessionInfo:
    """An eligible session: its installation, site, placement and who adjudicated it."""

    session: str
    installation: str
    site: str
    placement: str
    adjudicators: tuple[str, ...]


@dataclass(frozen=True)
class Table:
    candidates: tuple[Candidate, ...]
    clips: tuple[ClipActions, ...]
    sessions: tuple[SessionInfo, ...]


@dataclass(frozen=True)
class Refusal:
    """The clips of one session (``None``: of no registered session) refused, and why."""

    session: str | None
    clips: int
    reasons: tuple[str, ...]


@dataclass(frozen=True)
class Dataset:
    """A training table, the hashes of what it was made from, and what was refused."""

    table: Table
    inputs: Mapping[str, Any]
    registry_sha256: str
    evaluated_on: str
    refused: tuple[Refusal, ...]


def _candidate_key(candidate: Candidate) -> tuple[str, str, str, int]:
    return (candidate.installation, candidate.session, candidate.clip, candidate.window)


def canonical_table(table: Table) -> Table:
    """The table in one order whatever order its rows arrived in (by installation,
    session, clip and window), so neither its hash nor its fit depends on flag order."""
    return Table(
        tuple(sorted(table.candidates, key=_candidate_key)),
        tuple(sorted(table.clips, key=lambda clip: (clip.installation, clip.session, clip.clip))),
        tuple(sorted(table.sessions, key=lambda session: session.session)),
    )


def installations(table: Table) -> list[str]:
    """The table's installations, sorted."""
    return sorted({clip.installation for clip in table.clips})


def _rows(table: Table, chosen: Collection[str]) -> list[Candidate]:
    return [candidate for candidate in table.candidates if candidate.installation in chosen]


def _stock(table: Table, chosen: Collection[str]) -> int:
    return sum(clip.stock_actions for clip in table.clips if clip.installation in chosen)


def stock_covers(
    windows: Sequence[Detected],
    events: Sequence[LabelledEvent],
    *,
    slack_s: float = LABEL_SLACK_S,
) -> list[tuple[int, ...]]:
    """Per window, the stock actions (indices among the takes and put-backs) whose
    contact lies within ``slack_s`` of it: ``reach_features.label_windows``, per action."""
    stock = [event for event in events if event.kind in STOCK_KINDS]
    inside = [label_windows(windows, [event], slack_s=slack_s) for event in stock]
    return [
        tuple(action for action, held in enumerate(inside) if held[index])
        for index in range(len(windows))
    ]


def close_shelf_installations(table: Table) -> tuple[list[str], list[str]]:
    """The installations whose every session is placed at the close shelf, at one site;
    and those recorded at more than one site or placement, which never count."""
    every = installations(table)
    sites: dict[str, set[str]] = defaultdict(set)
    setups: dict[str, set[str]] = defaultdict(set)
    for session in table.sessions:
        sites[session.installation].add(session.site)
        setups[session.installation].add(session.placement)
    conflicted = sorted(name for name in every if len(sites[name]) > 1 or len(setups[name]) > 1)
    close = [name for name in every if name not in conflicted and setups[name] == {"close_shelf"}]
    return close, conflicted


# --- The judge ---------------------------------------------------------------------------


@dataclass(frozen=True, eq=False)
class Model:
    """A fitted logistic regression and the installations it saw."""

    means: FloatArray
    scales: FloatArray
    weights: FloatArray
    bias: float
    trained_on: frozenset[str]


def _sigmoid(z: FloatArray) -> FloatArray:
    return 0.5 * (1.0 + np.tanh(0.5 * z))


def _loss(design: FloatArray, labels: FloatArray, w: FloatArray, penalty: FloatArray) -> float:
    z = design @ w
    return float(np.sum(np.logaddexp(0.0, z) - labels * z) + 0.5 * float(w @ (penalty * w)))


def _newton(design: FloatArray, labels: FloatArray, l2: float, steps: int) -> FloatArray:
    """The penalized log loss's minimum: ``steps`` Newton steps, each halved until it
    does not increase the loss (a step that cannot is not taken)."""
    penalty = np.full(design.shape[1], l2)
    penalty[0] = 0.0
    w = np.zeros(design.shape[1])
    for _ in range(steps):
        p = _sigmoid(design @ w)
        gradient = design.T @ (p - labels) + penalty * w
        hessian = (design * (p * (1.0 - p))[:, None]).T @ design + np.diag(penalty)
        # Solvable even when every window's label is certain: a negligible bias ridge.
        hessian[0, 0] += _BIAS_RIDGE
        step = np.linalg.solve(hessian, gradient)
        current = _loss(design, labels, w, penalty)
        size = 1.0
        while size >= _MIN_STEP:
            trial = w - size * step
            if _loss(design, labels, trial, penalty) <= current:
                w = trial
                break
            size *= 0.5
    return w


def fit_model(
    candidates: Sequence[Candidate], *, l2: float = L2, steps: int = NEWTON_STEPS
) -> Model:
    """The L2 logistic regression over these windows (those with a hand in them),
    standardized with their own means and scales."""
    seen = [candidate for candidate in candidates if candidate.x is not None]
    labels = np.array([candidate.positive for candidate in seen], dtype=np.float64)
    if not seen or labels.min() == labels.max():
        raise ValueError(
            "a training fold needs both positive and negative windows with a hand in them"
        )
    x = np.array([candidate.x for candidate in seen], dtype=np.float64)
    means = x.mean(axis=0)
    spread = x.std(axis=0)
    scales = np.where(spread > _MIN_SCALE, spread, 1.0)
    design = np.hstack([np.ones((len(seen), 1)), (x - means) / scales])
    w = _newton(design, labels, l2, steps)
    trained_on = frozenset(candidate.installation for candidate in candidates)
    return Model(means, scales, w[1:], float(w[0]), trained_on)


def score(model: Model, candidates: Sequence[Candidate]) -> FloatArray:
    """Each window's logit; minus infinity for a window with no hand in it (never kept)."""
    scores = np.full(len(candidates), -np.inf)
    seen = [index for index, candidate in enumerate(candidates) if candidate.x is not None]
    if seen:
        x = np.array([candidates[index].x for index in seen], dtype=np.float64)
        scores[seen] = model.bias + ((x - model.means) / model.scales) @ model.weights
    return scores


def score_out_of_fold(model: Model, candidates: Sequence[Candidate]) -> FloatArray:
    """``score``, refused for any installation the model was trained on."""
    leaked = sorted({candidate.installation for candidate in candidates} & model.trained_on)
    if leaked:
        raise ValueError(
            "a model never scores an installation it was trained on: " + ", ".join(leaked)
        )
    return score(model, candidates)


@dataclass(frozen=True)
class Counts:
    """What a keep/drop decision over candidate windows leaves a reviewer."""

    kept: int
    false: int
    hits: int
    #: Stock actions held by two or more kept windows: one action reported twice.
    duplicates: int
    stock_actions: int


def held_actions(
    candidates: Sequence[Candidate], kept: Sequence[bool] | npt.NDArray[np.bool_]
) -> set[tuple[str, int]]:
    """The stock actions, by clip, that a kept window holds."""
    return {
        (candidate.clip, action)
        for candidate, keep in zip(candidates, kept, strict=True)
        if keep
        for action in candidate.covers
    }


def counts(
    candidates: Sequence[Candidate],
    kept: Sequence[bool] | npt.NDArray[np.bool_],
    stock_actions: int,
) -> Counts:
    """False candidates, stock hits and duplicates when the ``kept`` windows are kept."""
    held: Counter[tuple[str, int]] = Counter()
    total = false = 0
    for candidate, keep in zip(candidates, kept, strict=True):
        if not keep:
            continue
        total += 1
        false += not candidate.covers
        held.update((candidate.clip, action) for action in candidate.covers)
    return Counts(total, false, len(held), sum(n >= 2 for n in held.values()), stock_actions)


def _within(lost: int, stock_actions: int, per_100: float) -> bool:
    return 100 * lost <= per_100 * stock_actions


def choose_threshold(
    candidates: Sequence[Candidate], scores: FloatArray, stock_actions: int
) -> float:
    """The threshold keeping the fewest false candidates while losing at most
    ``SELECTION_MAX_LOSS_PER_100`` of the stock actions the hand rule hits, per 100
    stock actions: an action the rule hits that the threshold drops is lost, whatever
    the threshold gains elsewhere (ties: fewer lost, fewer duplicates, then the higher
    threshold). It lies midway between neighbouring scores; keeping every window with
    a hand always qualifies, since the hand rule keeps only such windows."""
    rule_hits = held_actions(candidates, [candidate.hand_rule for candidate in candidates])
    finite = [index for index in range(len(candidates)) if np.isfinite(scores[index])]
    values = sorted({float(scores[index]) for index in finite}, reverse=True)
    if not values:
        return 0.0
    order = sorted(finite, key=lambda index: -float(scores[index]))
    held: Counter[tuple[str, int]] = Counter()
    false = kept = duplicates = position = 0
    best: tuple[tuple[int, int, int, int], float] | None = None

    def consider(cut: int, threshold: float) -> None:
        nonlocal best
        lost = len(rule_hits) - kept
        key = (false, lost, duplicates, cut)
        if _within(lost, stock_actions, SELECTION_MAX_LOSS_PER_100) and (
            best is None or key < best[0]
        ):
            best = (key, threshold)

    consider(0, values[0] + 1.0)
    for cut, value in enumerate(values, 1):
        while position < len(order) and float(scores[order[position]]) >= value:
            candidate = candidates[order[position]]
            false += not candidate.covers
            for action in candidate.covers:
                found = (candidate.clip, action)
                held[found] += 1
                kept += held[found] == 1 and found in rule_hits
                duplicates += held[found] == 2
            position += 1
        consider(cut, (value + values[cut]) / 2 if cut < len(values) else value - 1.0)
    assert best is not None  # keeping every window with a hand loses nothing
    return best[1]


@dataclass(frozen=True, eq=False)
class Judge:
    model: Model
    threshold: float


def fit_judge(table: Table, chosen: Sequence[str]) -> Judge:
    """The judge fitted on the chosen installations, its threshold chosen from their own
    leave-one-installation-out scores."""
    table = canonical_table(table)
    group = sorted(chosen)
    if len(group) < 2:
        raise ValueError(
            "choosing a threshold held out by installation needs at least 2 installations"
        )
    pooled: list[Candidate] = []
    scores: list[FloatArray] = []
    for held in group:
        model = fit_model(_rows(table, [name for name in group if name != held]))
        rows = _rows(table, [held])
        pooled += rows
        scores.append(score_out_of_fold(model, rows))
    threshold = choose_threshold(pooled, np.concatenate(scores), _stock(table, group))
    return Judge(fit_model(_rows(table, group)), threshold)


# --- Held out: the judge against the hand rule ------------------------------------------


@dataclass(frozen=True)
class Fold:
    """One outer fold: an installation held out, judged by a model of all the others."""

    installation: str
    threshold: float
    rule: Counts
    judge: Counts
    #: Stock actions the hand rule hits that the judge misses, and the reverse.
    lost: int
    gained: int


def fold_of(
    installation: str,
    threshold: float,
    rows: Sequence[Candidate],
    decisions: Sequence[bool],
    stock_actions: int,
) -> Fold:
    """One held-out installation's windows: the judge's decisions against the rule's."""
    rule_kept = [candidate.hand_rule for candidate in rows]
    rule_hits = held_actions(rows, rule_kept)
    judge_hits = held_actions(rows, decisions)
    return Fold(
        installation,
        threshold,
        counts(rows, rule_kept, stock_actions),
        counts(rows, decisions, stock_actions),
        len(rule_hits - judge_hits),
        len(judge_hits - rule_hits),
    )


def sign_flip_p(deltas: Sequence[int]) -> float:
    """The exact one-sided p-value for a fall: the share of the 2**K ways of flipping
    the units' signs whose total is at most the observed total. Valid whenever each
    unit's change is symmetric about 0 under no effect, whatever its size or spread."""
    observed = sum(deltas)
    ways: Counter[int] = Counter({0: 1})
    for delta in deltas:
        size = abs(int(delta))
        step: Counter[int] = Counter()
        for total, count in ways.items():
            step[total + size] += count
            step[total - size] += count
        ways = step
    return sum(count for total, count in ways.items() if total <= observed) / (1 << len(deltas))


@cache
def _subsets(units: int) -> npt.NDArray[np.bool_]:
    """Every nonempty subset of ``units`` units, one row each."""
    rows = np.arange(1, 1 << units)[:, None]
    return ((rows >> np.arange(units)) & 1).astype(bool)


def sign_flip_interval(deltas: Sequence[int]) -> tuple[float, float] | None:
    """The exact 95% interval matching ``sign_flip_p``, for the total change: the k-th
    lowest and highest of the 2**K - 1 subset means, k = 2**K // 40 (Hartigan), times K.
    Its upper end is below 0 exactly when ``sign_flip_p`` is at most 2.5%. ``None``
    under ``MIN_SIGN_FLIP_UNITS`` units, where no result reaches 95%, and over
    ``MAX_INTERVAL_UNITS``, where it is not enumerated (``sign_flip_p`` still decides)."""
    units = len(deltas)
    if units < MIN_SIGN_FLIP_UNITS or units > MAX_INTERVAL_UNITS:
        return None
    masks = _subsets(units)
    means = np.sort(masks @ np.asarray(deltas, dtype=np.float64) / masks.sum(axis=1))
    cut = (1 << units) // 40
    return float(units * means[cut - 1]), float(units * means[-cut])


@dataclass(frozen=True)
class Effect:
    """The judge against the hand rule over some held-out installations."""

    installations: tuple[str, ...]
    rule: Counts
    judge: Counts
    #: The judge's false candidates minus the rule's (negative: fewer).
    delta_false: int
    #: ``sign_flip_p`` over the installations' changes in false candidates.
    p_value: float
    #: ``sign_flip_interval`` of the same changes; ``None`` when no 95% claim is possible.
    delta_false_ci95: tuple[float, float] | None
    #: The share of the rule's false candidates the judge removes; ``None`` when it has none.
    false_drop: float | None
    #: Stock actions the rule hits that the judge misses, and the reverse.
    lost: int
    gained: int
    lost_per_100: float


def _total(found: Sequence[Counts]) -> Counts:
    # Each installation's clips are its own, so the counts add up exactly.
    return Counts(
        kept=sum(item.kept for item in found),
        false=sum(item.false for item in found),
        hits=sum(item.hits for item in found),
        duplicates=sum(item.duplicates for item in found),
        stock_actions=sum(item.stock_actions for item in found),
    )


def effect(folds: Sequence[Fold]) -> Effect | None:
    """The folds' installations together; ``None`` for no fold."""
    if not folds:
        return None
    rule = _total([fold.rule for fold in folds])
    judged = _total([fold.judge for fold in folds])
    deltas = [fold.judge.false - fold.rule.false for fold in folds]
    lost = sum(fold.lost for fold in folds)
    return Effect(
        installations=tuple(fold.installation for fold in folds),
        rule=rule,
        judge=judged,
        delta_false=judged.false - rule.false,
        p_value=sign_flip_p(deltas),
        delta_false_ci95=sign_flip_interval(deltas),
        false_drop=1 - judged.false / rule.false if rule.false else None,
        lost=lost,
        gained=sum(fold.gained for fold in folds),
        lost_per_100=100 * lost / rule.stock_actions if rule.stock_actions else 0.0,
    )


@dataclass(frozen=True)
class Nested:
    """Nested leave-one-installation-out: the judge against the hand rule, held out."""

    folds: tuple[Fold, ...]
    #: Every held-out installation together: informational.
    pooled: Effect
    #: G1's close-shelf installations: G3 is decided here.
    close_shelf: Effect | None
    #: Every other installation (far, or recorded at more than one site or placement):
    #: informational, as plan section 1.6 reports far placements.
    elsewhere: Effect | None


def nested_evaluation(table: Table) -> Nested:
    """Each installation held out in turn and judged by a judge of all the others, whose
    threshold their own leave-one-installation-out chose: never its own rows."""
    table = canonical_table(table)
    every = installations(table)
    if len(every) < MIN_NESTED_INSTALLATIONS:
        raise ValueError(
            f"nested leave-one-installation-out needs at least {MIN_NESTED_INSTALLATIONS} "
            f"installations; the table has {len(every)}"
        )
    folds: list[Fold] = []
    for held in every:
        fitted = fit_judge(table, [name for name in every if name != held])
        rows = _rows(table, [held])
        decisions = [
            bool(keep) for keep in score_out_of_fold(fitted.model, rows) >= fitted.threshold
        ]
        folds.append(fold_of(held, fitted.threshold, rows, decisions, _stock(table, [held])))
    close, _ = close_shelf_installations(table)
    pooled = effect(folds)
    assert pooled is not None
    return Nested(
        folds=tuple(folds),
        pooled=pooled,
        close_shelf=effect([fold for fold in folds if fold.installation in close]),
        elsewhere=effect([fold for fold in folds if fold.installation not in close]),
    )


# --- The artifact ---------------------------------------------------------------------------


def _canonical(value: object) -> bytes:
    return json.dumps(
        value, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False
    ).encode("utf-8")


def _rounded(value: float) -> float:
    return float(f"{value:.{SIGNIFICANT_DIGITS}g}")


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def body_sha256(body: Mapping[str, Any]) -> str:
    """The sha256 of an artifact's body (every key but ``body_sha256``), canonical JSON:
    the artifact describing itself. Its pin is ``artifact_file_sha256``."""
    return _sha(_canonical(body))


def canonical_inputs(inputs: Mapping[str, Any]) -> dict[str, Any]:
    """The inputs with every list in one order (by canonical JSON), whatever order the
    flags named them in."""
    return {
        key: sorted(value, key=_canonical) if isinstance(value, list) else value
        for key, value in inputs.items()
    }


def table_sha256(table: Table) -> str:
    """The sha256 of the rows a judge is fitted on, in canonical order: its candidates
    and clips."""
    table = canonical_table(table)
    rows = {
        "clips": [asdict(clip) for clip in table.clips],
        "candidates": [_candidate_row(candidate) for candidate in table.candidates],
    }
    return _sha(_canonical(rows))


def table_clips(table: Table) -> list[str]:
    """The clips a table's numbers come from, sorted. Every output fitted or judged on the
    table names them, so ``dataset_registry forget`` finds it when a session goes."""
    return sorted({clip.clip for clip in table.clips})


def _named(label: str, clips: Sequence[str]) -> list[str]:
    """A text report's line naming ``clips``, each a whole word for forget to find."""
    return [f"{label} ({len(clips)}): {', '.join(clips)}"] if clips else []


def build_artifact(fitted: Judge, dataset: Dataset) -> dict[str, Any]:
    """The model artifact: ``SCHEMA``, numbers in ``FEATURES`` order, what it was fitted
    on and by which code, and ``body_sha256`` over the canonical body."""
    model = fitted.model
    body: dict[str, Any] = {
        "schema": SCHEMA,
        "features": list(FEATURES),
        "means": [_rounded(value) for value in model.means.tolist()],
        "scales": [_rounded(value) for value in model.scales.tolist()],
        "weights": [_rounded(value) for value in model.weights.tolist()],
        "bias": _rounded(model.bias),
        "threshold": _rounded(fitted.threshold),
        "decision": (
            "keep a candidate window when bias + sum(weights * (x - means) / scales) >= "
            "threshold; a window with no hand in it is never kept"
        ),
        "fit": {
            "l2": L2,
            "newton_steps": NEWTON_STEPS,
            "label_slack_s": LABEL_SLACK_S,
            "selection_max_loss_per_100": SELECTION_MAX_LOSS_PER_100,
        },
        "training": {
            "rows_sha256": table_sha256(dataset.table),
            "inputs": canonical_inputs(dataset.inputs),
            "installations": sorted(model.trained_on),
            "candidates": len(dataset.table.candidates),
            # The weights come from these recordings: forget finds the artifact by them.
            "clips": table_clips(dataset.table),
        },
        "code": {
            "reach_judge_sha256": file_sha(Path(__file__)),
            "reach_features_sha256": file_sha(Path(reach_features.__file__)),
        },
    }
    return {**body, "body_sha256": body_sha256(body)}


def artifact_bytes(artifact: Mapping[str, Any]) -> bytes:
    """The artifact file: sorted keys, LF, one trailing newline."""
    text = json.dumps(artifact, sort_keys=True, indent=2, ensure_ascii=True, allow_nan=False)
    return (text + "\n").encode("utf-8")


def artifact_file_sha256(artifact: Mapping[str, Any]) -> str:
    """The artifact's sha256: of its file's bytes (``artifact_bytes``). This is what
    ``--expect-sha`` takes and what the Helper would pin on load (plan section 3.7)."""
    return _sha(artifact_bytes(artifact))


# --- Gates ------------------------------------------------------------------------------------


@dataclass(frozen=True)
class Gate:
    name: GateName
    status: Status
    reason: str
    numbers: Mapping[str, Any]


@dataclass(frozen=True)
class SealedHoldout:
    """A sealed holdout session, as G1 and G4 see it: sizes only, never its outputs."""

    session: str
    installation: str | None
    #: Its ledger entry is closed: read once, never the holdout again.
    exposed: bool
    seconds: float
    stock_actions: int
    #: Why its size could not be read, if it could not.
    problem: str | None = None
    #: The first day its recordings were made, as its installation attests.
    first_day: date | None = None
    #: Its clips: the gates report names them, since G1 sizes the holdout from them.
    clips: tuple[str, ...] = ()


def gate_g1(table: Table, holdouts: Sequence[SealedHoldout]) -> Gate:
    """G1 data: at least 3 close-shelf installations, all adjudicated; at least 300 stock
    actions and 200 hard negatives; and a sealed whole-installation holdout recorded
    after the features' registration."""
    every = installations(table)
    close, conflicted = close_shelf_installations(table)
    stock = sum(clip.stock_actions for clip in table.clips)
    negatives = sum(
        candidate.x is not None and not candidate.covers for candidate in table.candidates
    )
    usable: list[str] = []
    unusable: list[str] = []
    for held in holdouts:
        name = held.session
        if held.problem is not None:
            unusable.append(f"{name}: {held.problem}")
        elif held.installation is None:
            unusable.append(f"{name} names no installation")
        elif held.installation in every:
            unusable.append(
                f"{name}'s installation {held.installation} is in the training data, so it is "
                "not a whole-installation holdout"
            )
        elif held.exposed:
            unusable.append(f"{name} is exposed: its ledger entry is closed")
        elif held.first_day is None or held.first_day <= FEATURES_REGISTERED_ON:
            unusable.append(
                f"{name} was recorded from {held.first_day or 'an unknown day'}, not after the "
                f"features' registration on {FEATURES_REGISTERED_ON}: it cannot test them"
            )
        elif held.seconds < HOLDOUT_SECONDS and held.stock_actions < HOLDOUT_STOCK_ACTIONS:
            unusable.append(
                f"{name} holds {held.seconds / 3600:.1f} h and {held.stock_actions} stock "
                f"actions adjudicated in its sealed truth: under {HOLDOUT_SECONDS / 3600:g} h "
                f"for a false-card claim and under {HOLDOUT_STOCK_ACTIONS} for a recall claim"
            )
        else:
            usable.append(name)
    short: list[str] = []
    if len(close) < MIN_CLOSE_INSTALLATIONS:
        short.append(f"{len(close)} close-shelf installations, under {MIN_CLOSE_INSTALLATIONS}")
    if stock < MIN_STOCK_ACTIONS:
        short.append(f"{stock} stock actions, under {MIN_STOCK_ACTIONS}")
    if negatives < MIN_HARD_NEGATIVES:
        short.append(f"{negatives} hard negatives, under {MIN_HARD_NEGATIVES}")
    if not usable:
        short.append(
            "no sealed whole-installation holdout"
            + (": " + "; ".join(unusable) if unusable else " is registered")
        )
    if conflicted:
        short.append(
            "installations recorded at more than one site or placement do not count: "
            + ", ".join(conflicted)
        )
    numbers = {
        "installations": every,
        "close_shelf_installations": len(close),
        "stock_actions": stock,
        "hard_negatives": negatives,
        "adjudicators": sorted({name for s in table.sessions for name in s.adjudicators}),
        "sealed_holdouts": usable,
    }
    if short:
        return Gate("G1", "FAIL", "; ".join(short), numbers)
    return Gate(
        "G1",
        "PASS",
        f"{len(close)} adjudicated close-shelf installations, {stock} stock actions, "
        f"{negatives} hard negatives; sealed holdout {', '.join(usable)}",
        numbers,
    )


@dataclass(frozen=True)
class Need:
    """What full trigger receipts say about need at the close shelf (G2)."""

    receipts: int
    stock_actions: int
    #: Stock actions the hand rule's own gates dropped (``JUDGE_ADDRESSABLE_CAUSES``).
    addressable: int
    #: The hand rule's reaches matched to no take or put-back: false alarms, reaches on
    #: touches, rearranges and unclear moments (plan section 1.4 counts a card on any of
    #: them as false), and second reaches on one action.
    false_reaches: int
    #: Recorded time outside every stock action.
    idle_seconds: float
    labels_sha256: tuple[str, ...] = ()
    #: Every clip the receipts hold, sorted: the gates report names them.
    clips: tuple[str, ...] = ()


class _Loose(BaseModel):
    """A file another tool writes: the fields read here, checked; any other ignored."""

    model_config = ConfigDict(extra="ignore", frozen=True)


class _ReceiptEvent(_Loose):
    kind: str
    start_s: float
    end_s: float
    detected: bool


class _ReceiptSpan(_Loose):
    entry_s: float
    exit_s: float


class _ReceiptClip(_Loose):
    clip: str
    setup: str
    events: list[_ReceiptEvent]
    detections: list[_ReceiptSpan]


class _SetupMisses(_Loose):
    take_putback: dict[str, int]


class _SetupBlock(_Loose):
    minutes: float
    miss_causes: _SetupMisses


class _Receipt(_Loose):
    labels_sha256: str | None = None
    by_setup: dict[str, _SetupBlock]
    clips: list[_ReceiptClip]


def _reason(error: Exception) -> str:
    """An input's fault in a sentence: each failing field by its path, or the message."""
    if isinstance(error, ValidationError):
        return "; ".join(
            f"{'.'.join(str(part) for part in item['loc']) or 'the file'}: {item['msg']}"
            for item in error.errors()
        )
    if isinstance(error, KeyError):
        return f"a required field is missing: {error}"
    return " ".join(str(error).split())


def _receipt(name: str, raw: object) -> _Receipt:
    if (
        not isinstance(raw, Mapping)
        or raw.get("evaluation_only") is not True
        or raw.get("trigger") != "hands"
    ):
        raise ValueError(
            f"{name}: G2 reads trigger receipts of the hands trigger (evaluate_event_detection)"
        )
    if not isinstance(raw.get("clips"), list):
        raise ValueError(
            f"{name}: a public receipt has no per-clip rows: pass the full private receipt "
            "(--output)"
        )
    try:
        return _Receipt.model_validate(raw)
    except ValidationError as error:
        raise ValueError(f"{name}: {_reason(error)}") from None


def _union_seconds(spans: Sequence[tuple[float, float]]) -> float:
    total = 0.0
    end = float("-inf")
    for start, stop in sorted(spans):
        if stop <= end:
            continue
        total += stop - max(start, end)
        end = stop
    return total


def need_from_receipts(receipts: Mapping[str, object]) -> Need:
    """The close shelf's need, from full private ``evaluate_event_detection`` receipts of
    the hands trigger, by name: the supported placement stands in for placement guidance.
    A false reach is any reach matched to no take or put-back."""
    stock = addressable = false = 0
    seconds = busy = 0.0
    clips: set[str] = set()
    labels: set[str] = set()
    for name, raw in receipts.items():
        receipt = _receipt(name, raw)
        labels.add(str(receipt.labels_sha256))
        for setup, block in receipt.by_setup.items():
            if placement(setup) != "close shelf":
                continue
            causes = block.miss_causes.take_putback
            stock += sum(causes.values())
            addressable += sum(causes.get(cause, 0) for cause in JUDGE_ADDRESSABLE_CAUSES)
            seconds += 60 * block.minutes
        for row in receipt.clips:
            if row.clip in clips:
                raise ValueError(f"clip {row.clip} is counted twice across the receipts")
            clips.add(row.clip)
            if placement(row.setup) != "close shelf":
                continue
            matched = sum(event.detected and event.kind in STOCK_KINDS for event in row.events)
            false += len(row.detections) - matched
            busy += _union_seconds(
                [(event.start_s, event.end_s) for event in row.events if event.kind in STOCK_KINDS]
            )
    return Need(
        len(receipts),
        stock,
        addressable,
        false,
        seconds - busy,
        tuple(sorted(labels)),
        tuple(sorted(clips)),
    )


def gate_g2(need: Need | None) -> Gate:
    """G2 need: judge-addressable misses at 5% or more of close-shelf stock actions pass.
    Rule false candidates becoming cards at 0.5 or more per idle hour would pass too, but
    only a reader run's false cards on the same footage count cards (a reach may give
    none, or several), so a trigger receipt alone never fails G2."""
    if need is None:
        return Gate("G2", "PENDING", "no trigger receipt given (--receipt)", {})
    if not need.stock_actions:
        return Gate("G2", "PENDING", "the receipts hold no close-shelf take or put-back", {})
    share = need.addressable / need.stock_actions
    hours = need.idle_seconds / 3600
    rate = need.false_reaches / hours if hours > 0 else None
    numbers = {
        "receipts": need.receipts,
        "labels_sha256": list(need.labels_sha256),
        "stock_actions": need.stock_actions,
        "addressable": need.addressable,
        "addressable_share": round(share, 4),
        "false_reaches": need.false_reaches,
        "idle_hours": round(hours, 3),
        "false_reaches_per_idle_hour": None if rate is None else round(rate, 3),
    }
    said = (
        f"judge-addressable misses are {need.addressable} of {need.stock_actions} close-shelf "
        f"stock actions ({share:.1%}; the bar is {MIN_ADDRESSABLE_SHARE:.0%})"
    )
    if share >= MIN_ADDRESSABLE_SHARE:
        return Gate("G2", "PASS", said, numbers)
    measured = "unmeasured (no idle time)" if rate is None else f"{rate:.2f} per idle hour"
    return Gate(
        "G2",
        "PENDING",
        f"{said}; the hand rule's close-shelf reaches matched to no take or put-back are "
        f"{measured}, and whether false cards reach {MIN_FALSE_CARDS_PER_IDLE_HOUR} per idle "
        "hour only a reader run's false cards on the same footage can say: a reach may give "
        "no card or several, so a trigger receipt alone never fails G2",
        numbers,
    )


@dataclass(frozen=True)
class Replay:
    """A paired paid replay over the same clips: the hand rule's run (A) against the
    judge's (B)."""

    rule_false_cards: int
    judge_false_cards: int
    #: Clips (at each cadence) whose false cards fell, or rose, from A to B.
    clips_fewer: int
    clips_more: int
    #: ``sign_flip_p`` over the clips' changes in false cards.
    false_cards_p: float
    #: Paired actions whose reviewer bucket got better, worse, or changed with no rank.
    improved: int
    worsened: int
    unranked: int
    #: Each move into ``DANGEROUS_BUCKETS``, as ``"before -> after: n"``.
    into_dangerous: tuple[str, ...]
    #: The exact McNemar p over the actions improved and worsened.
    actions_p: float


def _effect_numbers(found: Effect | None) -> dict[str, Any] | None:
    if found is None:
        return None
    return {
        "installations": list(found.installations),
        "rule": asdict(found.rule),
        "judge": asdict(found.judge),
        "delta_false": found.delta_false,
        "sign_flip_p": found.p_value,
        "delta_false_ci95": None
        if found.delta_false_ci95 is None
        else list(found.delta_false_ci95),
        "false_drop": found.false_drop,
        "lost": found.lost,
        "gained": found.gained,
        "lost_per_100": round(found.lost_per_100, 3),
    }


def _interval_text(found: Effect) -> str:
    units = len(found.installations)
    test = f"exact sign-flip p={found.p_value:.3f} over {units} installation" + (
        "" if units == 1 else "s"
    )
    if found.delta_false_ci95 is not None:
        low, high = found.delta_false_ci95
        return f"95% interval [{low:g}, {high:g}]; {test}"
    if units < MIN_SIGN_FLIP_UNITS:
        return f"{test}: under {MIN_SIGN_FLIP_UNITS}, so no 95% claim"
    return f"{test}; the interval is not enumerated over {MAX_INTERVAL_UNITS} installations"


def _replay_verdict(replay: Replay) -> tuple[Status, str]:
    said = (
        f"the paired paid replay's false cards {replay.rule_false_cards} -> "
        f"{replay.judge_false_cards} (clips with fewer {replay.clips_fewer}, with more "
        f"{replay.clips_more}; exact sign-flip p={replay.false_cards_p:.3f}); actions improved "
        f"{replay.improved}, worsened {replay.worsened}, changed with no rank "
        f"{replay.unranked} (McNemar p={replay.actions_p:.3f})"
    )
    if replay.into_dangerous:
        return "FAIL", (
            f"{said}; but actions move into {' or '.join(DANGEROUS_BUCKETS)}: "
            + ", ".join(replay.into_dangerous)
        )
    if replay.worsened + replay.unranked > replay.improved:
        return "FAIL", f"{said}; but more actions got worse, or changed with no rank, than better"
    if replay.judge_false_cards >= replay.rule_false_cards:
        return "FAIL", f"{said}; but false cards do not fall"
    if replay.false_cards_p > ALPHA_ONE_SIDED:
        return "PENDING", (
            f"{said}: inconclusive at this n (a fall needs one-sided p <= {ALPHA_ONE_SIDED})"
        )
    return "PASS", said


def gate_g3(nested: Nested | None, replay: Replay | None, *, unavailable: str = "") -> Gate:
    """G3 effect, decided at the close shelf (far placements are informational): held
    out by installation, false candidates fall by 40% or more, the exact 95% interval
    over installations excludes 0, and at most 1 of the stock actions the hand rule hits
    is lost per 100 (gross: lost, whatever is gained); and a paired paid replay over the
    same clips cuts false cards beyond chance (exact, one-sided at 2.5%), moves no action
    into silent_miss or one_tap_wrong, and leaves no more actions worse (or changed with
    no rank) than better. Too few installations or clips for a 95% claim read PENDING
    (inconclusive), never PASS."""
    if nested is None:
        return Gate("G3", "PENDING", f"no installation-held-out result: {unavailable}", {})
    close = nested.close_shelf
    numbers: dict[str, Any] = {
        "close_shelf": _effect_numbers(close),
        "pooled": _effect_numbers(nested.pooled),
        "elsewhere": _effect_numbers(nested.elsewhere),
    }
    if replay is not None:
        numbers["replay"] = asdict(replay)
    if close is None:
        return Gate(
            "G3",
            "PENDING",
            "no close-shelf installation is held out: G3 is decided at the close shelf, and "
            "far placements are informational",
            numbers,
        )
    failed: list[str] = []
    waiting: list[str] = []
    if close.false_drop is None:
        failed.append("at the close shelf the hand rule keeps no false candidate to remove")
    elif close.false_drop < 0:
        failed.append(f"at the close shelf false candidates rise by {-close.false_drop:.0%}")
    elif close.false_drop < MIN_FALSE_DROP:
        failed.append(
            f"at the close shelf false candidates fall by {close.false_drop:.0%}, under "
            f"{MIN_FALSE_DROP:.0%}"
        )
    units = len(close.installations)
    if units < MIN_SIGN_FLIP_UNITS:
        waiting.append(
            f"inconclusive at this n: {units} close-shelf installation"
            f"{'' if units == 1 else 's'} held out, and an exact 95% interval over "
            f"installations needs at least {MIN_SIGN_FLIP_UNITS}"
        )
    elif close.p_value > ALPHA_ONE_SIDED:
        failed.append(
            f"the change in false candidates at the close shelf, {close.delta_false} "
            f"({_interval_text(close)}), includes 0"
        )
    if close.lost_per_100 > MAX_HIT_LOSS_PER_100:
        failed.append(
            f"at the close shelf {close.lost} of the stock actions the hand rule hits are lost "
            f"({close.lost_per_100:.2f} per 100 stock actions, over {MAX_HIT_LOSS_PER_100:g}), "
            f"whatever the {close.gained} gained"
        )
    drop = "" if close.false_drop is None else f" ({close.false_drop:.0%})"
    held_out = (
        f"held out by installation at the close shelf, false candidates fall "
        f"{close.rule.false} -> {close.judge.false}{drop}, change {close.delta_false} "
        f"({_interval_text(close)}); {close.lost} stock actions lost "
        f"({close.lost_per_100:.2f} per 100), {close.gained} gained"
    )
    replay_said = ""
    if replay is None:
        waiting.append("a paired paid replay's scorecard gain is not recorded (--paired-replay)")
    else:
        status, replay_said = _replay_verdict(replay)
        if status == "FAIL":
            failed.append(replay_said)
        elif status == "PENDING":
            waiting.append(replay_said)
    if failed:
        return Gate("G3", "FAIL", "; ".join(failed), numbers)
    if waiting:
        return Gate("G3", "PENDING", f"{held_out}; " + "; ".join(waiting), numbers)
    return Gate("G3", "PASS", f"{held_out}; {replay_said}", numbers)


@dataclass(frozen=True)
class HoldoutRun:
    """The judge's one sealed holdout run against the hand rule (M24)."""

    stock_actions: int
    rule_hits: int
    judge_hits: int
    rule_false: int
    judge_false: int


def gate_g4(holdouts: Sequence[SealedHoldout], run: HoldoutRun | None) -> Gate:
    """G4 holdout: one sealed run, no worse on recall and strictly better on false
    candidates. This checker reads no sealed-run result yet: M24 adds that input, and
    until then G4 stays pending, so GO is impossible by construction."""
    if run is None:
        names = ", ".join(held.session for held in holdouts)
        waiting = (
            f"sealed session {names} exists, and the judge's one sealed run has not been made"
            if holdouts
            else "no sealed holdout session is registered"
        )
        return Gate(
            "G4",
            "PENDING",
            f"{waiting}; that run (M24) comes only after G1-G3 pass, and M24 adds its result "
            "to this checker",
            {"sealed_sessions": [held.session for held in holdouts]},
        )
    numbers = asdict(run)
    said = (
        f"stock hits {run.rule_hits} -> {run.judge_hits} of {run.stock_actions}, false "
        f"candidates {run.rule_false} -> {run.judge_false}"
    )
    if run.judge_hits >= run.rule_hits and run.judge_false < run.rule_false:
        return Gate("G4", "PASS", said, numbers)
    return Gate("G4", "FAIL", said, numbers)


def gate_g5() -> Gate:
    """G5 simplicity: true by construction."""
    return Gate(
        "G5",
        "PASS",
        "by construction: this trainer can fit only an L2 logistic regression over COMPACT_8 "
        f"and write it as {SCHEMA} JSON weights, scored with numpy alone",
        {"features": list(FEATURES), "schema": SCHEMA},
    )


def gate_g6(attestation: str | None) -> Gate:
    """G6 installed: Root's installed journey passes with no new loss (attested)."""
    if attestation is None:
        return Gate(
            "G6",
            "PENDING",
            "Root's installed journey with the judge is not attested (--installed-journey REF): "
            "it must pass with no new loss",
            {},
        )
    return Gate("G6", "PASS", f"attested: {attestation}", {"attestation": attestation})


def gate_g7(table: Table, refusals: Sequence[str], signoff: str | None) -> Gate:
    """G7 privacy: features only from sessions allowing numeric_features and training, and
    the owner's PM-396 sign-off with the retained numeric hand data's inventory attached."""
    sessions = [session.session for session in table.sessions]
    numbers: dict[str, Any] = {"training_sessions": sessions, "signoff": signoff}
    if refusals:
        return Gate(
            "G7",
            "FAIL",
            "the table holds numbers whose consent no longer allows them: " + "; ".join(refusals),
            numbers,
        )
    if not sessions:
        return Gate(
            "G7",
            "PENDING",
            "no session gives training rows yet: none has consent to numeric_features and "
            "training with human-adjudicated truth"
            + ("" if signoff else "; the PM-396 sign-off is not recorded either"),
            numbers,
        )
    if signoff is None:
        return Gate(
            "G7",
            "PENDING",
            f"consent allows numeric_features and training for {', '.join(sessions)}; the owner's "
            "PM-396 sign-off, with the inventory of retained numeric hand data attached, is "
            "not recorded (--pm396-signoff REF)",
            numbers,
        )
    return Gate(
        "G7",
        "PASS",
        f"consent allows numeric_features and training for {', '.join(sessions)}; signed off: "
        f"{signoff}",
        numbers,
    )


def verdict(gates: Sequence[Gate]) -> Literal["GO", "NO-GO"]:
    """GO only when every gate passes."""
    return "GO" if gates and all(gate.status == "PASS" for gate in gates) else "NO-GO"


def emit_refusals(gates: Sequence[Gate], reproduced: str, expected: str) -> list[str]:
    """Why the artifact may not be written; empty when it may."""
    refusals: list[str] = []
    waiting = [f"{gate.name} {gate.status}" for gate in gates if gate.status != "PASS"]
    if waiting:
        refusals.append(
            "every gate must pass before the artifact is written: " + ", ".join(waiting)
        )
    if reproduced != expected:
        refusals.append(
            f"the artifact does not reproduce the committed hash: its file's sha256 is "
            f"{reproduced}, not {expected}"
        )
    return refusals


# --- Assembling the table from the private data root ------------------------------------


class _FeatureRow(_Loose):
    """One candidate window as ``--log-candidate-features`` wrote it."""

    clip: str
    setup: str
    window: int = Field(ge=0)
    entry_s: float
    exit_s: float
    hand_rule: bool
    features: dict[str, float] | None


@dataclass(frozen=True)
class FeatureLog:
    """One ``--log-candidate-features`` folder: its rows and what it was made with."""

    rows: tuple[_FeatureRow, ...]
    #: Every clip the log replayed, in its order, those without a window included.
    clips: tuple[str, ...]
    labels_sha256: str
    candidates_sha256: str
    meta_sha256: str


@dataclass(frozen=True)
class TruthFile:
    """A truth manifest, the labels it binds, and the adjudicated label lines beside it."""

    truth: ExactTruth
    labels_sha256: str
    sha256: str
    #: ``labels.v2.jsonl``'s lines by clip, when the adjudication corrected any label.
    corrected: Mapping[str, ClipLabels]
    labels_v2_sha256: str | None


def _strict_json(text: str) -> Any:
    return json.loads(text, parse_constant=_strict_constant, object_pairs_hook=_unique_keys)


def load_feature_log(folder: Path) -> FeatureLog:
    """A feature log made under this ``reach_features`` registration, whose logged hand
    rule calls are the shipped rule's over its numbers; ``ValueError`` otherwise."""
    meta_bytes = (folder / reach_features.REGISTRATION_FILE).read_bytes()
    rows_bytes = (folder / reach_features.CANDIDATES_FILE).read_bytes()
    meta = _strict_json(meta_bytes.decode("utf-8"))
    if not isinstance(meta, dict):
        raise ValueError(f"{folder.name}: {reach_features.REGISTRATION_FILE} is not an object")
    if meta.get("reach_features_sha256") != file_sha(Path(reach_features.__file__)):
        raise ValueError(
            f"{folder.name} was made under another reach_features module than this "
            "registration's: log the features again with this one. That fixes only the "
            "module mismatch; it never changes when the footage was recorded, and the "
            "registration is valid only on footage recorded after it, as each session's "
            "installation attests"
        )
    if meta.get("compact_8") != list(COMPACT_8) or meta.get("label_slack_s") != LABEL_SLACK_S:
        raise ValueError(f"{folder.name} names other judge inputs or another label slack")
    labels_sha256 = meta.get("labels_sha256")
    if not isinstance(labels_sha256, str) or len(labels_sha256) != 64:
        raise ValueError(f"{folder.name} does not name the labels it was made with")
    replayed = meta.get("clips")
    if (
        not isinstance(replayed, list)
        or not all(isinstance(clip, str) for clip in replayed)
        or len(set(replayed)) != len(replayed)
    ):
        raise ValueError(
            f"{folder.name} does not list the clips it replayed, so a clip with no candidate "
            "window cannot be told from one never replayed: log the features again"
        )
    rows: list[_FeatureRow] = []
    for number, line in enumerate(rows_bytes.decode("utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            row = _FeatureRow.model_validate(_strict_json(line))
        except ValueError as error:
            raise ValueError(
                f"{folder.name}: {reach_features.CANDIDATES_FILE} line {number}: {_reason(error)}"
            ) from None
        features = row.features
        if features is not None and (
            set(features) != set(reach_features.FEATURES)
            or not all(np.isfinite(value) for value in features.values())
        ):
            raise ValueError(f"{folder.name}: a window's numbers are not the registered ones")
        if row.hand_rule is not hand_rule(features):
            raise ValueError(
                f"{folder.name}: the hand rule over a window's numbers is not the logged call: "
                "the shipped rule changed since it was logged, so log the features again"
            )
        if row.clip not in replayed:
            raise ValueError(f"{folder.name}: a window's clip is not among the clips replayed")
        rows.append(row)
    return FeatureLog(
        tuple(rows), tuple(replayed), labels_sha256, _sha(rows_bytes), _sha(meta_bytes)
    )


def load_truth(path: Path, labels: Mapping[str, list[ClipLabels]]) -> TruthFile:
    """A truth manifest bound to one of ``labels`` (by sha256), with the corrected label
    lines written beside it (``labels.v2.jsonl``), which must supersede those labels.
    Only the lines of clips the truth adjudicates are read as labels: a clip it leaves out
    may carry an action the labels missed, with no hand box until a labeller draws one."""
    data = path.read_bytes()
    text = data.decode("utf-8")
    manifest = _strict_json(text)
    bound = manifest.get("labels_sha256") if isinstance(manifest, dict) else None
    if not isinstance(bound, str) or bound not in labels:
        raise ValueError(f"{path.name} binds labels that were not given (--labels)")
    truth = parse_exact_truth(text, bound, labels[bound])
    corrected: dict[str, ClipLabels] = {}
    v2_sha: str | None = None
    v2 = path.parent / "labels.v2.jsonl"
    if v2.exists():
        v2_bytes = v2.read_bytes()
        lines = [
            _strict_json(line) for line in v2_bytes.decode("utf-8").splitlines() if line.strip()
        ]
        if any(not isinstance(line, dict) or line.get("supersedes") != bound for line in lines):
            raise ValueError(f"{v2.name} beside {path.name} supersedes other labels")
        scored = "".join(json.dumps(line) + "\n" for line in lines if line.get("clip") in truth)
        corrected = {clip.clip: clip for clip in parse_labels(scored)}
        v2_sha = _sha(v2_bytes)
    return TruthFile(truth, bound, _sha(data), corrected, v2_sha)


def _consent_reasons(registry: Registry, clip: str, sha256: str | None, today: date) -> list[str]:
    """Why ``clip``'s consent does not allow training on its numbers, naming no clip or
    recording: each of ``TRAINING_USES`` as ``consent_refusals`` checks it."""
    found = registry.source(sha256) if sha256 is not None else registry.source_for_clip(clip)
    name = found[1].name if found is not None else None
    reasons: list[str] = []
    for use in TRAINING_USES:
        for said in consent_refusals(registry, use, {clip: sha256}, today=today):
            said = said.removeprefix(f"{clip}: ")
            reasons.append(said.replace(f" ({name})", "") if name else said)
    return reasons


def assemble(
    registry: Registry,
    record: Callable[[RegisteredSession], Session],
    logs: Sequence[FeatureLog],
    labels: Mapping[str, list[ClipLabels]],
    truths: Sequence[TruthFile],
    *,
    today: date,
    inputs: Mapping[str, Any],
) -> Dataset:
    """The training table: each clip of the feature logs that may train, labelled from
    its adjudicated contacts; every other clip refused, by session, with each reason.

    ``record`` reads a session's ``session.json`` (``dataset_registry.read_session``).
    """
    adjudicated: dict[tuple[str, str], list[TruthFile]] = defaultdict(list)
    left_out: dict[tuple[str, str], str] = {}
    for truth in truths:
        for clip in truth.truth:
            adjudicated[(truth.labels_sha256, clip)].append(truth)
        for item in truth.truth.excluded:
            left_out[(truth.labels_sha256, item.clip)] = item.reason
    refused: dict[str | None, tuple[set[str], set[str]]] = defaultdict(lambda: (set(), set()))
    candidates: list[Candidate] = []
    clips: list[ClipActions] = []
    sessions: dict[str, SessionInfo] = {}
    adjudicators: dict[str, set[str]] = defaultdict(set)
    records: dict[str, Session] = {}
    seen: set[str] = set()
    for log in logs:
        labelled = {clip.clip: clip for clip in labels[log.labels_sha256]}
        by_clip: dict[str, list[_FeatureRow]] = {clip: [] for clip in log.clips}
        for row in log.rows:
            by_clip[row.clip].append(row)
        for clip, rows in by_clip.items():
            if clip in seen:
                raise ValueError(f"clip {clip} is in more than one feature log")
            seen.add(clip)
            found = registry.source_for_clip(clip)
            if found is None:
                refused[None][0].add(clip)
                refused[None][1].add("the recording is in no registered session")
                continue
            session, source = found
            name = session.name
            reasons = _consent_reasons(registry, clip, source.sha256, today)
            if name in registry.seals:
                reasons.append(f"session {name} is a sealed holdout: never trained on")
            elif session.entry.split == "holdout":
                reasons.append(f"session {name} is a holdout session: never trained on")
            spec = None
            try:
                if name not in records:
                    records[name] = record(session)
                spec = records[name].spec
            except ValueError as error:
                reasons.append(str(error))
            mount = None if spec is None else spec.installation
            if spec is not None and mount is None:
                reasons.append(
                    f"session {name} names no installation (an internal camera mount): it "
                    "cannot be held out by installation, so it never trains and never counts "
                    "toward G1"
                )
            elif mount is not None:
                registered = date.fromisoformat(session.entry.registered_at[:10])
                if mount.first_day <= FEATURES_REGISTERED_ON:
                    reasons.append(
                        f"session {name} was recorded from {mount.first_day}, not after the "
                        f"features' registration on {FEATURES_REGISTERED_ON}: the registration "
                        "is valid only on footage recorded after it"
                    )
                elif mount.first_day > registered:
                    reasons.append(
                        f"session {name} says it was recorded from {mount.first_day}, after it "
                        f"was registered on {registered}: its installation's attestation is "
                        "wrong"
                    )
            if source.split == "regression-exposed":
                reasons.append(
                    f"recordings of session {name} listed as already viewed are "
                    "regression-exposed: never trained on"
                )
            label = labelled.get(clip)
            registered_split = "dev" if source.split == "dev" else "holdout"
            if label is None:
                reasons.append(f"session {name}: the feature log's labels do not hold every clip")
            elif label.split != registered_split or label.session not in (None, name):
                reasons.append(
                    f"session {name}: the labels give another split or session than the registry"
                )
            truth_files = adjudicated.get((log.labels_sha256, clip), [])
            chosen = truth_files[0] if len(truth_files) == 1 else None
            if not truth_files:
                why = left_out.get((log.labels_sha256, clip))
                reasons.append(
                    f"truth version 2 leaves recordings of session {name} out ({why})"
                    if why
                    else f"no human-adjudicated truth v2 covers recordings of session {name}: "
                    "AI-made labels never train"
                )
            elif chosen is None:
                reasons.append(f"session {name}: a recording is adjudicated in two truth files")
            elif chosen.truth.version != 2:
                reasons.append(
                    f"session {name}'s truth version 1 names no allowlisted adjudicator: only "
                    "human-adjudicated truth version 2 trains"
                )
            elif chosen.truth[clip].source_sha256 != source.sha256:
                reasons.append(f"session {name}: its truth is for another recording")
            if reasons or label is None or chosen is None or spec is None or mount is None:
                refused[name][0].add(clip)
                refused[name][1].update(reasons)
                continue
            events = chosen.corrected.get(clip, label).events
            stock = sum(event.kind in STOCK_KINDS for event in events)
            if stock != len(chosen.truth[clip].actions):
                refused[name][0].add(clip)
                refused[name][1].add(f"session {name}: its truth and labels disagree")
                continue
            ordered = sorted(rows, key=lambda row: row.window)
            windows = [Detected(row.entry_s, row.exit_s) for row in ordered]
            for row, covers in zip(ordered, stock_covers(windows, events), strict=True):
                features = row.features
                candidates.append(
                    Candidate(
                        session=name,
                        installation=mount.name,
                        clip=clip,
                        setup=row.setup,
                        window=row.window,
                        x=None
                        if features is None
                        else tuple(float(features[feature]) for feature in FEATURES),
                        hand_rule=row.hand_rule,
                        covers=covers,
                    )
                )
            clips.append(ClipActions(name, mount.name, clip, label.setup, stock))
            adjudicators[name].add(chosen.truth[clip].adjudicated_by)
            sessions[name] = SessionInfo(name, mount.name, spec.site, spec.placement.setup, ())
    table = Table(
        tuple(candidates),
        tuple(clips),
        tuple(
            SessionInfo(
                s.session,
                s.installation,
                s.site,
                s.placement,
                tuple(sorted(adjudicators[s.session])),
            )
            for s in sessions.values()
        ),
    )
    refusals = tuple(
        Refusal(name, len(found), tuple(sorted(why)))
        for name, (found, why) in sorted(
            refused.items(), key=lambda item: (item[0] is None, item[0] or "")
        )
    )
    return Dataset(
        canonical_table(table), canonical_inputs(inputs), registry.sha256, str(today), refusals
    )


# --- The dataset file ------------------------------------------------------------------------


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)


class _CandidateRow(_Strict):
    session: str
    installation: str
    clip: str
    setup: str
    window: int = Field(ge=0)
    x: Annotated[list[float], Field(min_length=len(COMPACT_8), max_length=len(COMPACT_8))] | None
    hand_rule: bool
    covers: list[int]


class _ClipRow(_Strict):
    session: str
    installation: str
    clip: str
    setup: str
    stock_actions: int = Field(ge=0)


class _SessionRow(_Strict):
    session: str
    installation: str
    site: str
    placement: str
    adjudicators: list[str]
    clips: int
    stock_actions: int
    candidates: int


class _RefusalRow(_Strict):
    session: str | None
    clips: int = Field(ge=1)
    reasons: list[str]


class _FeatureLogRef(_Strict):
    candidates_sha256: str = Field(pattern=_SHA)
    meta_sha256: str = Field(pattern=_SHA)
    labels_sha256: str = Field(pattern=_SHA)


class _TruthRef(_Strict):
    sha256: str = Field(pattern=_SHA)
    labels_v2_sha256: str | None = Field(pattern=_SHA)


class _Inputs(_Strict):
    feature_logs: list[_FeatureLogRef]
    labels: list[str]
    truth: list[_TruthRef]


class _DatasetFile(_Strict):
    schema_: Literal["reach-judge-dataset-v1"] = Field(alias="schema")
    features: list[str]
    label_slack_s: float
    reach_features_sha256: str = Field(pattern=_SHA)
    registry_sha256: str = Field(pattern=_SHA)
    evaluated_on: str
    inputs: _Inputs
    sessions: list[_SessionRow]
    refused: list[_RefusalRow]
    clips: list[_ClipRow]
    candidates: list[_CandidateRow]


def _candidate_row(candidate: Candidate) -> dict[str, Any]:
    return {
        "session": candidate.session,
        "installation": candidate.installation,
        "clip": candidate.clip,
        "setup": candidate.setup,
        "window": candidate.window,
        "x": None if candidate.x is None else list(candidate.x),
        "hand_rule": candidate.hand_rule,
        "covers": list(candidate.covers),
    }


def dataset_document(dataset: Dataset) -> dict[str, Any]:
    """The private dataset file: numbers, clip names and hashes; never label text."""
    table = canonical_table(dataset.table)

    def mine(session: str) -> list[ClipActions]:
        return [clip for clip in table.clips if clip.session == session]

    return {
        "schema": DATASET_SCHEMA,
        "features": list(FEATURES),
        "label_slack_s": LABEL_SLACK_S,
        "reach_features_sha256": file_sha(Path(reach_features.__file__)),
        "registry_sha256": dataset.registry_sha256,
        "evaluated_on": dataset.evaluated_on,
        "inputs": canonical_inputs(dataset.inputs),
        "sessions": [
            {
                **asdict(session),
                "adjudicators": list(session.adjudicators),
                "clips": len(mine(session.session)),
                "stock_actions": sum(clip.stock_actions for clip in mine(session.session)),
                "candidates": sum(c.session == session.session for c in table.candidates),
            }
            for session in table.sessions
        ],
        "refused": [
            {"session": refusal.session, "clips": refusal.clips, "reasons": list(refusal.reasons)}
            for refusal in dataset.refused
        ],
        "clips": [asdict(clip) for clip in table.clips],
        "candidates": [_candidate_row(candidate) for candidate in table.candidates],
    }


def read_dataset(path: Path) -> Dataset:
    """A dataset file written by ``dataset`` under this registration; ``ValueError`` when
    it is malformed, inconsistent, or made under another one."""
    raw = _DatasetFile.model_validate(_strict_json(path.read_text(encoding="utf-8")))
    if raw.features != list(FEATURES) or raw.label_slack_s != LABEL_SLACK_S:
        raise ValueError(f"{path.name} names other judge inputs or another label slack")
    if raw.reach_features_sha256 != file_sha(Path(reach_features.__file__)):
        raise ValueError(f"{path.name} was made under another reach_features registration")
    clips = tuple(ClipActions(**row.model_dump()) for row in raw.clips)
    owners = {clip.clip: clip for clip in clips}
    if len(owners) != len(clips):
        raise ValueError(f"{path.name} lists a clip twice")
    candidates: list[Candidate] = []
    for row in raw.candidates:
        owner = owners.get(row.clip)
        if (
            owner is None
            or (owner.session, owner.installation) != (row.session, row.installation)
            or any(not 0 <= action < owner.stock_actions for action in row.covers)
            or (row.x is not None and not all(np.isfinite(row.x)))
        ):
            raise ValueError(f"{path.name}: a candidate does not fit its clip")
        candidates.append(
            Candidate(
                row.session,
                row.installation,
                row.clip,
                row.setup,
                row.window,
                None if row.x is None else tuple(row.x),
                row.hand_rule,
                tuple(row.covers),
            )
        )
    if len({_candidate_key(candidate) for candidate in candidates}) != len(candidates):
        raise ValueError(f"{path.name} lists a candidate window twice")
    sessions = tuple(
        SessionInfo(s.session, s.installation, s.site, s.placement, tuple(s.adjudicators))
        for s in raw.sessions
    )
    if {(c.session, c.installation) for c in clips} - {
        (s.session, s.installation) for s in sessions
    }:
        raise ValueError(f"{path.name}: a clip's session is not listed")
    refused = tuple(Refusal(r.session, r.clips, tuple(r.reasons)) for r in raw.refused)
    table = canonical_table(Table(tuple(candidates), clips, sessions))
    inputs = canonical_inputs(raw.inputs.model_dump())
    return Dataset(table, inputs, raw.registry_sha256, raw.evaluated_on, refused)


# --- Reports -------------------------------------------------------------------------------


def nested_document(nested: Nested) -> dict[str, Any]:
    return {
        "folds": [
            {
                "installation": fold.installation,
                "threshold": fold.threshold,
                "rule": asdict(fold.rule),
                "judge": asdict(fold.judge),
                "lost": fold.lost,
                "gained": fold.gained,
            }
            for fold in nested.folds
        ],
        "close_shelf": _effect_numbers(nested.close_shelf),
        "elsewhere": _effect_numbers(nested.elsewhere),
        "pooled": _effect_numbers(nested.pooled),
        "test": {
            "name": "exact sign-flip over held-out installations (Hartigan interval)",
            "alpha_one_sided": ALPHA_ONE_SIDED,
            "min_installations": MIN_SIGN_FLIP_UNITS,
        },
    }


def _counts_line(label: str, found: Counts) -> str:
    return (
        f"{label}: kept {found.kept}, false {found.false}, stock hits {found.hits}/"
        f"{found.stock_actions}, duplicates {found.duplicates}"
    )


def train_report(
    dataset: Dataset,
    nested: Nested | None,
    unavailable: str | None,
    artifact: Mapping[str, Any] | None,
    artifact_problem: str | None,
) -> tuple[dict[str, Any], str]:
    """The train report: JSON and text, each naming the clips it was fitted on."""
    table = dataset.table
    pin = None if artifact is None else artifact_file_sha256(artifact)
    clips = table_clips(table)
    document: dict[str, Any] = {
        "schema": TRAIN_REPORT_SCHEMA,
        "rows_sha256": table_sha256(table),
        "registry_sha256": dataset.registry_sha256,
        "installations": installations(table),
        "clips": clips,
        "candidates": len(table.candidates),
        "positives": sum(candidate.positive for candidate in table.candidates),
        "stock_actions": sum(clip.stock_actions for clip in table.clips),
        "fit": {
            "features": list(FEATURES),
            "l2": L2,
            "newton_steps": NEWTON_STEPS,
            "label_slack_s": LABEL_SLACK_S,
            "selection_max_loss_per_100": SELECTION_MAX_LOSS_PER_100,
        },
        "nested": None if nested is None else nested_document(nested),
        "nested_unavailable": unavailable,
        "artifact_sha256": pin,
        "artifact_threshold": None if artifact is None else artifact["threshold"],
        "artifact_unavailable": artifact_problem,
    }
    lines = [
        f"Reach judge training table: {len(table.candidates)} candidate windows, "
        f"{document['positives']} positive, {document['stock_actions']} stock actions, "
        f"installations {', '.join(installations(table)) or 'none'}",
        *_named("Fitted on clips", clips),
    ]
    if nested is None:
        lines.append(f"No installation-held-out evaluation: {unavailable}")
    else:
        lines.append(
            "Nested leave-one-installation-out, against the hand rule on the same candidates:"
        )
        parts = [("close shelf (decides G3)", nested.close_shelf)]
        if nested.elsewhere is not None:
            parts += [("elsewhere (informational)", nested.elsewhere)]
            parts += [("pooled (informational)", nested.pooled)]
        for label, found in parts:
            if found is None:
                lines.append(f"  {label}: no installation held out")
                continue
            lines += [
                f"  {label}: {', '.join(found.installations)}",
                "    " + _counts_line("hand rule", found.rule),
                "    " + _counts_line("judge", found.judge),
                f"    change in false candidates {found.delta_false} ({_interval_text(found)}); "
                f"stock actions the rule hits lost {found.lost} ({found.lost_per_100:.2f} per "
                f"100 stock actions), gained {found.gained}",
            ]
        for fold in nested.folds:
            lines.append(
                f"  {fold.installation}: threshold {fold.threshold:.4g}; rule false "
                f"{fold.rule.false}, judge false {fold.judge.false}; hits {fold.rule.hits} -> "
                f"{fold.judge.hits} of {fold.rule.stock_actions} (lost {fold.lost}, gained "
                f"{fold.gained})"
            )
    if artifact is None:
        lines.append(f"No artifact: {artifact_problem}")
    else:
        lines.append(
            f"The artifact this table makes (not written): sha256 {pin}, of its file's bytes "
            "(the hash --expect-sha takes)"
        )
    return document, "\n".join(lines) + "\n"


def gates_report(
    gates: Sequence[Gate],
    *,
    dataset: Dataset | None,
    registry: Registry,
    root: Path,
    nested: Nested | None,
    today: str,
    derived_from: Mapping[str, Sequence[str]],
) -> tuple[dict[str, Any], str]:
    """The gates report: JSON and text, with each registered session's standing, each
    naming the clips its numbers come from (``derived_from``: the training table's, the
    sealed holdouts' and the trigger receipts')."""
    sessions: list[dict[str, Any]] = []
    for name, session in sorted(registry.sessions.items()):
        try:
            mount = read_session(root, session).spec.installation
        except ValueError:
            mount = None
        sessions.append(
            {
                "session": name,
                "split": session.entry.split,
                "sealed": name in registry.seals,
                "installation": None if mount is None else mount.name,
                "allowed_uses": list(session.consent.allowed_uses),
                "allows_training": set(TRAINING_USES) <= set(session.consent.allowed_uses),
            }
        )
    refused = [] if dataset is None else [asdict(refusal) for refusal in dataset.refused]
    derived = {role: sorted(clips) for role, clips in derived_from.items()}
    result = verdict(gates)
    document = {
        "schema": GATES_SCHEMA,
        "verdict": result,
        "blocking": [gate.name for gate in gates if gate.status != "PASS"],
        "evaluated_on": today,
        "registry_sha256": registry.sha256,
        "rows_sha256": None if dataset is None else table_sha256(dataset.table),
        "gates": [
            {"name": g.name, "status": g.status, "reason": g.reason, "numbers": dict(g.numbers)}
            for g in gates
        ],
        "registered_sessions": sessions,
        "refused": refused,
        "nested": None if nested is None else nested_document(nested),
        "derived_from": derived,
    }
    lines = [f"Reach judge go/no-go ({today}): {result}"]
    lines += [f"{gate.name} {gate.status}: {gate.reason}" for gate in gates]
    for item in refused:
        lines.append(
            f"Not trained on: {item['session'] or 'unregistered recordings'} "
            f"({item['clips']} clips): " + "; ".join(item["reasons"])
        )
    for role, clips in derived.items():
        lines += _named(f"Derived from {role.replace('_', ' ')} clips", clips)
    return document, "\n".join(lines) + "\n"


# --- The command line --------------------------------------------------------------------


def sealed_holdouts(root: Path, registry: Registry) -> list[SealedHoldout]:
    """Every sealed session, its installation and first recording day, whether it is
    exposed, and its size from its sealed truth: the recordings it adjudicated, each for
    its sealed labels' duration and its adjudicated takes and put-backs. A recording the
    truth excludes (disputed, unclear, an unlabelled action) is never scored, so it
    counts for nothing (time and stock actions only; never an output)."""
    holdouts: list[SealedHoldout] = []
    for name, seal in sorted(registry.seals.items()):
        session = registry.sessions[name]
        run = registry.ledger.get(name)
        exposed = run is not None and run.state == "closed"
        installation: str | None = None
        first_day: date | None = None
        problem: str | None = None
        seconds = 0.0
        stock = 0
        try:
            mount = read_session(root, session).spec.installation
            if mount is not None:
                installation, first_day = mount.name, mount.first_day
            data = (root / seal.labels.path).read_bytes()
            if _sha(data) != seal.labels.sha256:
                raise ValueError("its sealed labels are not the ones sealed")
            decided = (root / seal.truth.path).read_bytes()
            if _sha(decided) != seal.truth.sha256:
                raise ValueError("its sealed truth is not the one sealed")
            labels = parse_labels(data.decode("utf-8"))
            truth = parse_exact_truth(decided.decode("utf-8"), seal.labels.sha256, labels)
            durations = {clip.clip: clip.duration_s for clip in labels}
            mine = {source.clip for source in session.entry.sources}
            adjudicated = [clip for clip in truth if clip in mine]
            seconds = sum(durations[clip] for clip in adjudicated)
            stock = sum(len(truth[clip].actions) for clip in adjudicated)
        except (OSError, ValueError) as error:
            problem = " ".join(str(error).split())
        clips = tuple(sorted(source.clip for source in session.entry.sources))
        holdouts.append(
            SealedHoldout(name, installation, exposed, seconds, stock, problem, first_day, clips)
        )
    return holdouts


class _FalseCard(_Loose):
    clip: str


class _OutcomeRun(_Loose):
    every_s: float
    clips: list[str] | None = None
    false_cards: list[_FalseCard]


class _OutcomeFile(_Loose):
    runs: list[_OutcomeRun]


def _outcome_runs(path: Path) -> dict[float, tuple[frozenset[str], Counter[str]]]:
    """Each run's clips and false cards per clip, by cadence."""
    try:
        raw = _OutcomeFile.model_validate(_strict_json(path.read_text(encoding="utf-8")))
    except ValueError as error:
        raise ValueError(f"{path.name}: {_reason(error)}") from None
    runs: dict[float, tuple[frozenset[str], Counter[str]]] = {}
    for run in raw.runs:
        if run.clips is None:
            raise ValueError(
                f"{path.name} does not list the clips each run read, so its false cards cannot "
                "be compared with another run's: score the run again"
            )
        if run.every_s in runs:
            raise ValueError(f"{path.name} holds two runs every {run.every_s:g} s")
        clips = frozenset(run.clips)
        cards = Counter(card.clip for card in run.false_cards)
        if set(cards) - clips:
            raise ValueError(
                f"{path.name}: a false card's clip is not among the clips its run read"
            )
        runs[run.every_s] = (clips, cards)
    return runs


def read_paired_replay(rule_path: Path, judge_path: Path) -> Replay:
    """Two reviewer outcome files (``reviewer_scorecard``): actions paired one by one,
    and false cards clip by clip over exactly the same clips."""
    read: list[tuple[dict[str, Any], dict[tuple[float, str, int], PairedAction]]] = []
    for path in (rule_path, judge_path):
        try:
            read.append(read_outcomes(path))
        except (KeyError, TypeError) as error:
            raise ValueError(f"{path.name}: {_reason(error)}") from None
    (rule_provenance, rule), (judge_provenance, judged) = read
    for key in PAIRED_ON:
        if rule_provenance.get(key) != judge_provenance.get(key):
            raise ValueError(f"the runs were scored against different {key}; never pool them")
    result = compare(rule, judged)
    rule_runs, judge_runs = _outcome_runs(rule_path), _outcome_runs(judge_path)
    if set(rule_runs) != set(judge_runs):
        raise ValueError("the runs were read at different cadences; never pool them")
    deltas: list[int] = []
    for every_s, (clips, rule_cards) in sorted(rule_runs.items()):
        judge_clips, judge_cards = judge_runs[every_s]
        if clips != judge_clips:
            raise ValueError(
                f"the runs read different clips every {every_s:g} s: false cards are compared "
                "only over the same clips"
            )
        deltas += [judge_cards[clip] - rule_cards[clip] for clip in sorted(clips)]
    changed = [delta for delta in deltas if delta]
    dangerous = tuple(
        f"{before} -> {after}: {count}"
        for (before, after), count in sorted(result.transitions.items())
        if after in DANGEROUS_BUCKETS and before != after
    )
    return Replay(
        rule_false_cards=sum(sum(cards.values()) for _, cards in rule_runs.values()),
        judge_false_cards=sum(sum(cards.values()) for _, cards in judge_runs.values()),
        clips_fewer=sum(delta < 0 for delta in changed),
        clips_more=sum(delta > 0 for delta in changed),
        # Clips whose false cards did not change carry no sign: the p-value is the same
        # with or without them.
        false_cards_p=sign_flip_p(changed),
        improved=result.improved,
        worsened=result.worsened,
        unranked=result.unranked,
        into_dangerous=dangerous,
        actions_p=result.p_value,
    )


def training_consent_refusals(registry: Registry, table: Table, today: date) -> list[str]:
    """Why any clip in the table may not train now, by the registry as it stands (G7, and
    ``train`` before it fits anything)."""
    reasons: set[str] = set()
    for clip in table.clips:
        found = registry.source_for_clip(clip.clip)
        if found is None or found[0].name != clip.session:
            reasons.add(f"session {clip.session} no longer holds its recordings")
            continue
        reasons.update(_consent_reasons(registry, clip.clip, found[1].sha256, today))
    return sorted(reasons)


def _data_root(parser: argparse.ArgumentParser, registry: Path) -> Path:
    """The data root: the registry's folder, never inside a git checkout."""
    try:
        return refuse_inside_git(registry).parent
    except ValueError as error:
        parser.error(f"--registry: {error}")


def _forgettable(root: Path) -> str:
    return (
        f"belongs below a folder of the data root ({root}) that dataset_registry forget scans, "
        "such as runs/: it derives from the sessions' recordings, and forgetting a session "
        "must find it"
    )


def _private_file(parser: argparse.ArgumentParser, root: Path, path: Path, flag: str) -> Path:
    """``path`` resolved: outside every git checkout, and where forget finds it."""
    try:
        resolved = refuse_inside_git(path)
    except ValueError as error:
        parser.error(f"{flag}: {error}")
    if not forget_scans(root, resolved):
        parser.error(f"{flag}: {path} {_forgettable(root)}")
    return resolved


def _out_folder(
    parser: argparse.ArgumentParser, root: Path, folder: Path, names: Sequence[str]
) -> Path:
    try:
        resolved = refuse_inside_git(folder)
    except ValueError as error:
        parser.error(f"--out: {error}")
    if not all(forget_scans(root, resolved / name) for name in names):
        parser.error(f"--out: {folder} {_forgettable(root)}")
    held = [name for name in names if (resolved / name).exists()]
    if held:
        parser.error(f"--out {folder} already holds {', '.join(held)}: write to a new folder")
    return resolved


def _write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("xb") as output:
        output.write(data)


def _json_bytes(document: Mapping[str, Any]) -> bytes:
    return (json.dumps(document, indent=2, ensure_ascii=False, allow_nan=False) + "\n").encode()


def _today() -> date:
    return datetime.now(UTC).date()


@dataclass(frozen=True)
class Evaluated:
    """Every gate, what it was judged on, and the clips its numbers come from."""

    gates: list[Gate]
    registry: Registry
    root: Path
    nested: Nested | None
    derived_from: Mapping[str, Sequence[str]]


def _evaluate(
    parser: argparse.ArgumentParser, args: argparse.Namespace, dataset: Dataset | None
) -> Evaluated:
    """Every gate, from the registry, the dataset and the other gate inputs given."""
    try:
        registry_path = refuse_inside_git(args.registry)
        registry = load_registry(registry_path)
        root = registry_path.parent
        need = (
            need_from_receipts(
                {str(path): _strict_json(path.read_text(encoding="utf-8")) for path in args.receipt}
            )
            if args.receipt
            else None
        )
        replay = read_paired_replay(*args.paired_replay) if args.paired_replay else None
    except (OSError, ValueError) as error:
        parser.error(_reason(error))
    table = dataset.table if dataset is not None else Table((), (), ())
    nested: Nested | None = None
    unavailable = "no dataset was given (--dataset)"
    if dataset is not None:
        try:
            nested = nested_evaluation(table)
        except ValueError as error:
            unavailable = str(error)
    holdouts = sealed_holdouts(root, registry)
    gates = [
        gate_g1(table, holdouts),
        gate_g2(need),
        gate_g3(nested, replay, unavailable=unavailable),
        gate_g4(holdouts, None),
        gate_g5(),
        gate_g6(args.installed_journey),
        gate_g7(table, training_consent_refusals(registry, table, _today()), args.pm396_signoff),
    ]
    derived_from = {
        "training": table_clips(table),
        "sealed_holdout": sorted({clip for held in holdouts for clip in held.clips}),
        "receipt": [] if need is None else list(need.clips),
    }
    return Evaluated(gates, registry, root, nested, derived_from)


def _dataset(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    root = _data_root(parser, args.registry)
    out = _private_file(parser, root, args.out, "--out")
    if out.exists():
        parser.error(f"--out {args.out} already holds a dataset: write a new one")
    try:
        registry = load_registry(args.registry)
        labels: dict[str, list[ClipLabels]] = {}
        for path in args.labels:
            data = path.read_bytes()
            labels[_sha(data)] = parse_labels(data.decode("utf-8"))
        truths = [load_truth(path, labels) for path in args.truth]
        logs = [load_feature_log(folder) for folder in args.features]
        for folder, log in zip(args.features, logs, strict=True):
            if log.labels_sha256 not in labels:
                raise ValueError(
                    f"{folder.name} was made with labels that were not given (--labels)"
                )
        inputs = {
            "feature_logs": [
                {
                    "candidates_sha256": log.candidates_sha256,
                    "meta_sha256": log.meta_sha256,
                    "labels_sha256": log.labels_sha256,
                }
                for log in logs
            ],
            "labels": list(labels),
            "truth": [
                {"sha256": truth.sha256, "labels_v2_sha256": truth.labels_v2_sha256}
                for truth in truths
            ],
        }
        dataset = assemble(
            registry,
            lambda session: read_session(root, session),
            logs,
            labels,
            truths,
            today=_today(),
            inputs=inputs,
        )
    except (OSError, ValueError, KeyError, TypeError) as error:
        parser.error(_reason(error))
    _write(out, _json_bytes(dataset_document(dataset)))
    table = dataset.table
    print(
        f"Dataset {out.name}: {len(table.candidates)} candidate windows from {len(table.clips)} "
        f"clips of {len(table.sessions)} sessions ({len(installations(table))} installations); "
        f"{sum(refusal.clips for refusal in dataset.refused)} clips refused"
    )
    for refusal in dataset.refused:
        print(
            f"  not trained on: {refusal.session or 'unregistered recordings'} "
            f"({refusal.clips} clips): " + "; ".join(refusal.reasons)
        )
    return 0


TRAIN_FILES = ("train-report.json", "train-report.txt")
GATES_FILES = ("gates-report.json", "gates-report.txt")


def _read_dataset(parser: argparse.ArgumentParser, path: Path) -> Dataset:
    try:
        return read_dataset(path)
    except (OSError, ValueError) as error:
        parser.error(f"--dataset: {_reason(error)}")


def _train(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    root = _data_root(parser, args.registry)
    dataset = _read_dataset(parser, args.dataset)
    try:
        registry = load_registry(args.registry)
    except (OSError, ValueError) as error:
        parser.error(f"--registry: {_reason(error)}")
    # Consent as it stands, before anything is fitted: it may have narrowed, or retention
    # lapsed, since the table was made.
    stale = training_consent_refusals(registry, dataset.table, _today())
    if stale:
        parser.error(
            "nothing trained: the table holds numbers whose consent no longer allows "
            "training: " + "; ".join(stale)
        )
    emit: Path | None = None
    if args.emit is not None:
        if args.expect_sha is None:
            parser.error(
                "--emit needs --expect-sha, the committed sha256 of the artifact file's bytes: "
                "the trainer writes only an artifact that reproduces it"
            )
        emit = _private_file(parser, root, args.emit, "--emit")
        if emit.exists():
            parser.error(f"--emit {args.emit} exists: an artifact is never overwritten")
    out = _out_folder(parser, root, args.out, TRAIN_FILES + (GATES_FILES if emit else ()))
    table = dataset.table
    nested: Nested | None = None
    unavailable: str | None = None
    try:
        nested = nested_evaluation(table)
    except ValueError as error:
        unavailable = str(error)
    artifact: dict[str, Any] | None = None
    problem: str | None = None
    try:
        artifact = build_artifact(fit_judge(table, installations(table)), dataset)
    except ValueError as error:
        problem = str(error)
    document, text = train_report(dataset, nested, unavailable, artifact, problem)
    gate_files: tuple[dict[str, Any], str] | None = None
    if emit is not None:
        evaluated = _evaluate(parser, args, dataset)
        reproduced = "none" if artifact is None else artifact_file_sha256(artifact)
        refusals = emit_refusals(evaluated.gates, reproduced, args.expect_sha)
        if artifact is None:
            refusals.insert(0, f"no artifact: {problem}")
        if refusals:
            parser.error("nothing written: " + "; ".join(refusals))
        gate_files = gates_report(
            evaluated.gates,
            dataset=dataset,
            registry=evaluated.registry,
            root=evaluated.root,
            nested=nested,
            today=str(_today()),
            derived_from=evaluated.derived_from,
        )
    _write(out / TRAIN_FILES[0], _json_bytes(document))
    _write(out / TRAIN_FILES[1], text.encode("utf-8"))
    if gate_files is not None and artifact is not None and emit is not None:
        _write(out / GATES_FILES[0], _json_bytes(gate_files[0]))
        _write(out / GATES_FILES[1], gate_files[1].encode("utf-8"))
        _write(emit, artifact_bytes(artifact))
        text += f"Artifact written: {emit.name}, sha256 {artifact_file_sha256(artifact)}\n"
    sys.stdout.write(text)
    return 0


def _gates(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    root = _data_root(parser, args.registry)
    out = _out_folder(parser, root, args.out, GATES_FILES)
    dataset = None if args.dataset is None else _read_dataset(parser, args.dataset)
    evaluated = _evaluate(parser, args, dataset)
    document, text = gates_report(
        evaluated.gates,
        dataset=dataset,
        registry=evaluated.registry,
        root=evaluated.root,
        nested=evaluated.nested,
        today=str(_today()),
        derived_from=evaluated.derived_from,
    )
    _write(out / GATES_FILES[0], _json_bytes(document))
    _write(out / GATES_FILES[1], text.encode("utf-8"))
    sys.stdout.write(text)
    return 0


def _arguments() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    gate_inputs = argparse.ArgumentParser(add_help=False)
    gate_inputs.add_argument(
        "--receipt",
        type=Path,
        action="append",
        default=[],
        help="a full private evaluate_event_detection receipt (G2: close-shelf need)",
    )
    gate_inputs.add_argument(
        "--paired-replay",
        type=Path,
        nargs=2,
        metavar=("RULE", "JUDGE"),
        help="two reviewer outcome files over the same clips, the hand rule's paid run and "
        "the judge's (G3)",
    )
    gate_inputs.add_argument(
        "--installed-journey",
        metavar="REF",
        help="attest that Root's installed journey passed with no new loss (G6)",
    )
    gate_inputs.add_argument(
        "--pm396-signoff",
        metavar="REF",
        help="attest the owner's PM-396 sign-off, with the retained numeric data inventory (G7)",
    )
    dataset = commands.add_parser("dataset", help="assemble the training table")
    dataset.add_argument("--registry", type=Path, required=True)
    dataset.add_argument(
        "--features", type=Path, action="append", required=True, help="a feature log folder"
    )
    dataset.add_argument(
        "--labels", type=Path, action="append", required=True, help="labels a log was made with"
    )
    dataset.add_argument(
        "--truth", type=Path, action="append", default=[], help="a truth.json (version 2)"
    )
    dataset.add_argument(
        "--out", type=Path, required=True, help="the dataset file, below a data-root folder"
    )
    train = commands.add_parser("train", parents=[gate_inputs], help="fit and report")
    train.add_argument(
        "--registry", type=Path, required=True, help="the registry: consent is checked again"
    )
    train.add_argument("--dataset", type=Path, required=True)
    train.add_argument(
        "--out", type=Path, required=True, help="the report folder, below a data-root folder"
    )
    train.add_argument("--emit", type=Path, help="write the artifact, if every gate passes")
    train.add_argument(
        "--expect-sha", help="the committed sha256 of the artifact file's bytes it must reproduce"
    )
    gates = commands.add_parser("gates", parents=[gate_inputs], help="evaluate G1-G7")
    gates.add_argument("--registry", type=Path, required=True)
    gates.add_argument("--dataset", type=Path)
    gates.add_argument(
        "--out", type=Path, required=True, help="the report folder, below a data-root folder"
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = _arguments()
    args = parser.parse_args(argv)
    handler = {"dataset": _dataset, "train": _train, "gates": _gates}[args.command]
    return handler(parser, args)


if __name__ == "__main__":
    sys.exit(main())
