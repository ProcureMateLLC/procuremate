r"""A scripted live rehearsal on an installed camera, scored from count-only data.

The evaluated footage (fixtures/camera) is home video replayed offline. This kit
measures the camera a demo will actually use: a person follows a scripted list of
takes, put-backs, two-package reaches, sealed cases and no-change reaches at the
shelf while the installed Desktop reads them, and the readings production stored are
scored afterwards with the reviewer scorecard. Nothing here sends a picture anywhere
or reads label text: the scorer refuses a reading row that carries any field beyond
the count-only export.

Human steps (the owner at the shelf; Claude runs the queries and the scorer):
1. Freeze what is measured: the Desktop/Helper build, the camera's stream, the drawn
   area and the server's reader contract. A change to any of them after the run
   needs a short re-run before the demo (fixtures/camera/live-rehearsal.md).
2. camera-check, on the facility computer ($0, nothing leaves it):
   <venv-python> -m scripts.live_trials camera-check --camera-id <uuid>
   It prints the stream size, the watched area in pixels and the light and
   sharpness of the latest clip views this computer kept. Fix the light (luma about
   130) and the focus, take one item, and check again.
3. Put 3 or 4 labelled single-size products on the shelf in one visible row (five or
   fewer each), counted in the unit the camera reads, with each room count equal to
   the shelf. Write products.json (PRODUCTS_EXAMPLE below).
4. plan: <venv-python> -m scripts.live_trials plan --products products.json --seed 1
       --output <private>/plan.json
   prints the trial list and the expected reads and spend. the owner approves the spend.
5. run, on the computer beside the shelf, started when the shelf is ready:
   <venv-python> -m scripts.live_trials run --plan <private>/plan.json
       --output <private>/run.json
   It says each trial a few seconds before its time. Do exactly that with one hand,
   then pull the hand fully out of the shelf. Note the number of any trial that went
   wrong.
6. export-sql prints production scorecard S11 for the run's window: one row per
   reading with ids, times, numbers and allowlisted enums, never text. Once the owner
   approves the run (the scorecard's count-only rule), it is run read-only and its
   rows saved as <private>/readings.json.
7. score: <venv-python> -m scripts.live_trials score --plan <private>/plan.json
       --run <private>/run.json --readings <private>/readings.json
       [--exclude 7,12] --output <private>/score.json
A fixed trial list a person wrote instead (a Script JSON: products, every_s, first_at_s
and each trial's actions) replaces steps 4 and 5: `from-script --script <json>` makes
the plan, and `clock-run --plan <plan> --start <stopwatch zero, ISO with offset>` the
run log of someone who did trial N at first_at_s + (N - 1) * every_s. A product that
is not on the room's list is `"off_list": true` with no room item.
Outputs carry camera and item ids, so they stay outside every git checkout.
"""

from __future__ import annotations

import argparse
import json
import math
import random
import re
import sys
import time
from collections import Counter
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    TypeAdapter,
    ValidationInfo,
    field_validator,
    model_validator,
)

from scripts.private_paths import refuse_inside_git
from scripts.reviewer_scorecard import (
    GATE_UNKNOWN,
    Card,
    GateResult,
    Truth,
    card_type,
    outcome,
    quantity_bucket,
)

HUMAN_STEPS = __doc__ or ""
PLAN_SCHEMA: Literal["live-trials-plan-v1"] = "live-trials-plan-v1"
RUN_SCHEMA: Literal["live-trials-run-v1"] = "live-trials-run-v1"
SCORE_SCHEMA = "live-trials-score-v1"
#: The plan's upper estimate of one Gemini read (readiness plan, "Cost"). Every cost
#: this kit prints is this estimate times a read count, never a billed figure.
COST_PER_READ_USD = 0.025
#: Reads per scripted action (recording-protocol.md, "P3 controls").
READS_PER_ACTION = 1.06
#: A reading belongs to the trial whose window holds its capture time: from this many
#: seconds before the cue to the same point before the next cue.
WINDOW_LEAD_S = 3.0
#: After the last trial, readings are still that trial's for this long.
LAST_WINDOW_S = 60.0
#: The runner's spoken lead before each cue.
ANNOUNCE_S = 5.0
#: How long after an action's cue its reading's capture time usually falls: the
#: reach's exit, which the reading is stamped with, comes a few seconds after it.
EXIT_LAG_S = 2.5
#: With no reading, or fewer actions than this reaching a movement card, the accuracy
#: gates have nothing to judge: they say "insufficient", never "pass".
MIN_MOVEMENT_ACTIONS = 10
#: The share of scripted actions that must end as a right one-tap card (an automatic
#: write is a right one-tap whose before count matched) for a credible demo.
MIN_READ_SHARE = 0.8

PRODUCTS_EXAMPLE = {
    "camera_id": "00000000-0000-4000-8000-000000000000",
    "products": [
        {"key": "listerine", "inventory_item_id": "<uuid>", "on_shelf": 4},
        {"key": "kleenex", "inventory_item_id": "<uuid>", "on_shelf": 3},
        {
            "key": "water-case",
            "inventory_item_id": "<uuid>",
            "on_shelf": 0,
            "case_units": 24,
            "printed_count": True,
        },
    ],
}

_UUID = r"[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}"
_KEY = re.compile(r"[a-z0-9][a-z0-9-]{0,31}")
Direction = Literal["removed", "added"]
Category = Literal["positive", "quantity", "sealed", "reach_negative", "gesture_negative"]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)


def _uuid(value: str) -> str:
    if not re.fullmatch(_UUID, value):
        raise ValueError("expected a UUID")
    return value.lower()


# --- The products and the trial list ----------------------------------------------


class Product(_Strict):
    """One product on the demo shelf, counted in the unit the camera reads.

    A sealed case is a separate product row counted in its inner units: ``case_units``
    is its inner count and ``printed_count`` says whether the case prints it. The case
    starts off the shelf, in the person's hands. An ``off_list`` product is not on the
    room's list (no room item): a card that names a listed item for it is wrong.
    """

    key: str
    inventory_item_id: str | None
    on_shelf: int = Field(ge=0, le=50)
    case_units: int | None = Field(default=None, ge=2, le=500)
    printed_count: bool = False
    off_list: bool = False

    @field_validator("key")
    @classmethod
    def _key(cls, value: str) -> str:
        if not _KEY.fullmatch(value):
            raise ValueError("a product key is a short lowercase slug, never a label")
        return value

    @field_validator("inventory_item_id")
    @classmethod
    def _item(cls, value: str | None) -> str | None:
        return None if value is None else _uuid(value)

    @model_validator(mode="after")
    def _shelf(self) -> Product:
        if self.off_list != (self.inventory_item_id is None):
            raise ValueError(f"{self.key}: an off-list product has no room item, others need one")
        if self.case_units is None and not self.off_list and self.on_shelf < 2:
            raise ValueError(f"{self.key}: keep at least two on the shelf for two-package takes")
        return self

    @property
    def sealed(self) -> bool:
        return self.case_units is not None

    @property
    def listed(self) -> bool:
        """A product the seeded plan pairs takes and put-backs for."""
        return not self.sealed and not self.off_list


class Products(_Strict):
    camera_id: str
    products: list[Product] = Field(min_length=1, max_length=6)

    @field_validator("camera_id")
    @classmethod
    def _camera(cls, value: str) -> str:
        return _uuid(value)

    @model_validator(mode="after")
    def _unique(self) -> Products:
        keys = [product.key for product in self.products]
        items = [p.inventory_item_id for p in self.products if p.inventory_item_id is not None]
        if len(set(keys)) != len(keys) or len(set(items)) != len(items):
            raise ValueError("each product needs its own key and its own room item")
        if not any(product.listed for product in self.products):
            raise ValueError("the plan needs at least one listed product that is not a sealed case")
        return self


@dataclass(frozen=True)
class TrialType:
    category: Category
    instruction: str
    slot_s: float
    #: (direction, quantity, seconds after the cue); a quantity of 0 means the case's units.
    actions: tuple[tuple[Direction, int, float], ...]
    follow_up: str = ""


#: Codes follow recording-protocol.md where the trial is the same; S1 and S2 are new.
TRIAL_TYPES: dict[str, TrialType] = {
    "P1": TrialType(
        "positive", "Take one {name} and keep it in your hand.", 40, (("removed", 1, 0),)
    ),
    "P2": TrialType("positive", "Put one {name} back on the shelf.", 40, (("added", 1, 0),)),
    "P5": TrialType(
        "positive",
        "Take one {name}; when told, put it back.",
        55,
        (("removed", 1, 0), ("added", 1, 12)),
        "Put the {name} back now.",
    ),
    "Q3": TrialType(
        "quantity", "Take two {name} together, in one reach.", 40, (("removed", 2, 0),)
    ),
    "Q4": TrialType(
        "quantity", "Put two {name} back together, in one reach.", 40, (("added", 2, 0),)
    ),
    "S1": TrialType(
        "sealed", "Put the sealed {name} on the shelf, unopened.", 45, (("added", 0, 0),)
    ),
    "S2": TrialType("sealed", "Take the sealed {name} off the shelf.", 45, (("removed", 0, 0),)),
    "N5": TrialType(
        "reach_negative", "Touch a {name} without moving it; pull your empty hand out.", 35, ()
    ),
    "N6": TrialType(
        "reach_negative", "Reach in and look through the packages; take nothing.", 35, ()
    ),
    "N7": TrialType(
        "reach_negative", "Reach into the shelf with an empty hand; pull it out empty.", 35, ()
    ),
    "N8": TrialType(
        "reach_negative", "Move one {name} to another spot on the shelf; take nothing out.", 35, ()
    ),
    "N2": TrialType(
        "gesture_negative", "Wave a hand in front of the camera; do not reach in.", 35, ()
    ),
    "N3": TrialType(
        "gesture_negative",
        "Hold a package from outside the shelf up to the camera; do not reach in.",
        35,
        (),
    ),
}
#: Each take is paired with a later put-back of the same product, so the shelf returns.
PAIRS = (("P1", "P2"), ("Q3", "Q4"))
SEALED_PAIR = ("S1", "S2")
#: Trials that touch one product's row on the shelf.
_TOUCHES = frozenset({"P5", "N5", "N8"})


class Action(_Strict):
    product: str
    direction: Direction
    #: Stock units the room count moves by (a case's inner units for S1 and S2).
    quantity: int = Field(ge=1)
    offset_s: float = Field(ge=0)
    #: The product's shelf count just before this action.
    before: int = Field(ge=0)


class Trial(_Strict):
    number: int = Field(ge=1)
    code: str
    category: Category
    product: str | None
    instruction: str
    follow_up: str
    start_s: float = Field(ge=0)
    slot_s: float = Field(gt=0)
    actions: list[Action]


class Plan(_Strict):
    schema_: Literal["live-trials-plan-v1"] = Field(alias="schema")
    camera_id: str
    seed: int
    products: list[Product]
    trials: list[Trial]
    expected_reads: int
    cost_per_read_usd: float
    expected_cost_usd: float
    human_steps: str

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True, populate_by_name=True)


@dataclass(frozen=True)
class Repeats:
    """How many of each trial the plan holds: pairs and P5 per product, the rest in total."""

    takes: int = 4
    two_package: int = 3
    take_and_return: int = 3
    sealed: int = 2
    negatives: int = 3


DEFAULT_REPEATS = Repeats()


def _name(product: Product) -> str:
    return product.key.replace("-", " ")


def build_plan(products: Products, *, seed: int, repeats: Repeats = DEFAULT_REPEATS) -> Plan:
    """A seeded, always-feasible trial list.

    A product never has more than one take waiting for its put-back, so the shelf
    never runs out and a put-back always has a package in hand; trials that touch a
    product's row wait until that product has nothing in hand.
    """
    rng = random.Random(seed)
    regular = [product for product in products.products if product.listed]
    pending: dict[str, list[tuple[str, str]]] = {}
    for product in products.products:
        if product.off_list:
            continue
        pairs = (
            [SEALED_PAIR] * repeats.sealed
            if product.sealed
            else [
                *[PAIRS[0]] * repeats.takes,
                *[PAIRS[1]] * repeats.two_package,
            ]
        )
        rng.shuffle(pairs)
        pending[product.key] = pairs
    singles: list[tuple[str, str | None]] = [
        ("P5", product.key) for product in regular for _ in range(repeats.take_and_return)
    ]
    for code in ("N5", "N6", "N7", "N8", "N2", "N3"):
        for _ in range(repeats.negatives):
            touched = rng.choice(regular).key if code in _TOUCHES else None
            singles.append((code, touched))
    rng.shuffle(singles)
    shelf = {product.key: product.on_shelf for product in products.products}
    open_pair: dict[str, str] = {}
    by_key = {product.key: product for product in products.products}
    sequence: list[tuple[str, str | None]] = []
    while any(pending.values()) or open_pair or singles:
        choices: list[tuple[str, str | None]] = []
        for key, pairs in pending.items():
            if key in open_pair:
                choices.append((open_pair[key], key))
            elif pairs:
                choices.append((pairs[0][0], key))
        free = [(code, key) for code, key in singles if key is None or key not in open_pair]
        if free:
            choices.append(free[0])
        picked = rng.choice(choices)
        picked_key = picked[1]
        if picked in singles:
            singles.remove(picked)
        elif picked_key is not None and picked_key in open_pair:
            del open_pair[picked_key]
        elif picked_key is not None:
            _first, second = pending[picked_key].pop(0)
            open_pair[picked_key] = second
        sequence.append(picked)
    trials: list[Trial] = []
    start = 0.0
    for number, (trial_code, trial_key) in enumerate(sequence, start=1):
        kind = TRIAL_TYPES[trial_code]
        touched_product = by_key[trial_key] if trial_key is not None else None
        actions: list[Action] = []
        for direction, quantity, offset in kind.actions:
            assert touched_product is not None
            units = quantity or (touched_product.case_units or 0)
            before = shelf[touched_product.key]
            shelf[touched_product.key] = (
                before - units if direction == "removed" else before + units
            )
            if shelf[touched_product.key] < 0:  # build order guarantees this never happens
                raise AssertionError(f"plan would empty {touched_product.key} below zero")
            actions.append(
                Action(
                    product=touched_product.key,
                    direction=direction,
                    quantity=units,
                    offset_s=offset,
                    before=before,
                )
            )
        name = _name(touched_product) if touched_product is not None else ""
        trials.append(
            Trial(
                number=number,
                code=trial_code,
                category=kind.category,
                product=trial_key,
                instruction=kind.instruction.format(name=name),
                follow_up=kind.follow_up.format(name=name),
                start_s=start,
                slot_s=kind.slot_s,
                actions=actions,
            )
        )
        start += kind.slot_s
    actions_total = sum(len(trial.actions) for trial in trials)
    reach_negatives = sum(trial.category == "reach_negative" for trial in trials)
    gestures = sum(trial.category == "gesture_negative" for trial in trials)
    reads = math.ceil(actions_total * READS_PER_ACTION + reach_negatives + 0.25 * gestures)
    return Plan(
        schema=PLAN_SCHEMA,
        camera_id=products.camera_id,
        seed=seed,
        products=products.products,
        trials=trials,
        expected_reads=reads,
        cost_per_read_usd=COST_PER_READ_USD,
        expected_cost_usd=round(reads * COST_PER_READ_USD, 2),
        human_steps=HUMAN_STEPS,
    )


class ScriptAction(_Strict):
    product: str
    direction: Direction
    quantity: int = Field(default=1, ge=1, le=500)
    offset_s: float = Field(default=0, ge=0)


class ScriptTrial(_Strict):
    number: int = Field(ge=1)
    code: str = Field(min_length=1, max_length=8)
    category: Category
    instruction: str = Field(max_length=200)
    product: str | None = None
    actions: list[ScriptAction] = Field(default_factory=list)


class Script(_Strict):
    """A fixed, timed trial list: trial N starts ``first_at_s + (N - 1) * every_s``."""

    camera_id: str
    every_s: float = Field(gt=0)
    first_at_s: float = Field(ge=0)
    products: list[Product]
    trials: list[ScriptTrial] = Field(min_length=1)

    @field_validator("camera_id")
    @classmethod
    def _camera(cls, value: str) -> str:
        return _uuid(value)


def plan_from_script(script: Script) -> Plan:
    """The script as a Plan, each action's ``before`` taken from the running shelf count."""
    by_key = {product.key: product for product in script.products}
    shelf = {product.key: product.on_shelf for product in script.products}
    trials: list[Trial] = []
    numbers = [trial.number for trial in script.trials]
    if numbers != sorted(set(numbers)):
        raise ValueError("script trials need distinct numbers in order")
    for trial in script.trials:
        actions: list[Action] = []
        for step in trial.actions:
            if step.product not in by_key:
                raise ValueError(f"trial {trial.number} names an unknown product {step.product}")
            before = shelf[step.product]
            after = (
                before - step.quantity if step.direction == "removed" else before + step.quantity
            )
            if after < 0:
                raise ValueError(f"trial {trial.number} takes more {step.product} than is shelved")
            shelf[step.product] = after
            actions.append(
                Action(
                    product=step.product,
                    direction=step.direction,
                    quantity=step.quantity,
                    offset_s=step.offset_s,
                    before=before,
                )
            )
        if trial.product is not None and trial.product not in by_key:
            raise ValueError(f"trial {trial.number} names an unknown product {trial.product}")
        trials.append(
            Trial(
                number=trial.number,
                code=trial.code,
                category=trial.category,
                product=trial.product,
                instruction=trial.instruction,
                follow_up="",
                start_s=script.first_at_s + (trial.number - 1) * script.every_s,
                slot_s=script.every_s,
                actions=actions,
            )
        )
    actions_total = sum(len(trial.actions) for trial in trials)
    negatives = sum(trial.category == "reach_negative" for trial in trials)
    gestures = sum(trial.category == "gesture_negative" for trial in trials)
    reads = math.ceil(actions_total * READS_PER_ACTION + negatives + 0.25 * gestures)
    return Plan(
        schema=PLAN_SCHEMA,
        camera_id=script.camera_id,
        seed=0,
        products=script.products,
        trials=trials,
        expected_reads=reads,
        cost_per_read_usd=COST_PER_READ_USD,
        expected_cost_usd=round(reads * COST_PER_READ_USD, 2),
        human_steps=HUMAN_STEPS,
    )


def clock_run(plan: Plan, started_at: datetime) -> RunLog:
    """The run log of a person who followed a stopwatch: each cue at its planned time."""
    if started_at.tzinfo is None:
        raise ValueError("the start time must carry its offset")
    return RunLog(
        schema=RUN_SCHEMA,
        camera_id=plan.camera_id,
        started_at=started_at,
        cues=[
            Cue(number=trial.number, at=started_at + timedelta(seconds=trial.start_s))
            for trial in plan.trials
        ],
    )


def plan_lines(plan: Plan) -> list[str]:
    minutes = (plan.trials[-1].start_s + plan.trials[-1].slot_s) / 60 if plan.trials else 0
    categories = Counter(trial.category for trial in plan.trials)
    lines = [
        f"{len(plan.trials)} trials, about {minutes:.0f} minutes: "
        + ", ".join(
            f"{count} {name.replace('_', ' ')}" for name, count in sorted(categories.items())
        ),
        f"about {plan.expected_reads} reads; estimated cost about "
        f"${plan.expected_cost_usd:.2f} at ${plan.cost_per_read_usd:.3f} a read (an estimate, "
        "not a bill)",
    ]
    for trial in plan.trials:
        lines.append(
            f"{trial.number:3d}  {trial.start_s / 60:5.1f} min  {trial.code}  {trial.instruction}"
        )
    return lines


# --- Running it at the shelf --------------------------------------------------------


class Cue(_Strict):
    number: int
    at: datetime


class RunLog(_Strict):
    schema_: Literal["live-trials-run-v1"] = Field(alias="schema")
    camera_id: str
    started_at: datetime
    cues: list[Cue]

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True, populate_by_name=True)


def run_trials(
    plan: Plan,
    *,
    now: Callable[[], datetime] = lambda: datetime.now(UTC),
    sleep: Callable[[float], None] = time.sleep,
    say: Callable[[str], None] = print,
) -> RunLog:
    """Say each trial ANNOUNCE_S seconds early, then "Now." at its cue, on the plan's clock."""
    started = now()
    origin = started + timedelta(seconds=ANNOUNCE_S)
    cues: list[Cue] = []

    def wait_until(moment: datetime) -> None:
        delay = (moment - now()).total_seconds()
        if delay > 0:
            sleep(delay)

    total = len(plan.trials)
    for trial in plan.trials:
        cue = origin + timedelta(seconds=trial.start_s)
        wait_until(cue - timedelta(seconds=ANNOUNCE_S))
        say(f"Trial {trial.number}/{total} in {ANNOUNCE_S:.0f} s: {trial.instruction}")
        wait_until(cue)
        say("Now.")
        cues.append(Cue(number=trial.number, at=now()))
        for action in trial.actions[1:]:
            wait_until(cue + timedelta(seconds=action.offset_s))
            say(trial.follow_up or "Now.")
    last = plan.trials[-1] if plan.trials else None
    if last is not None:
        wait_until(origin + timedelta(seconds=last.start_s + last.slot_s))
    say("Done. Keep your hands off the shelf for a minute while the last reads arrive.")
    return RunLog(schema=RUN_SCHEMA, camera_id=plan.camera_id, started_at=started, cues=cues)


# --- The count-only export ----------------------------------------------------------

#: The review reasons and suggestion reasons a reading can carry
#: (apps/web/lib/review/guidance.ts; 20261023193000's gate). Anything else is "other".
REVIEW_REASONS = (
    "action_unknown",
    "camera_attribution_disabled",
    "camera_observer_only",
    "earlier_movement_unresolved",
    "multiple_camera_coverage",
    "package_unit_incompatible",
    "possible_recorded_duplicate",
    "product_identity_ambiguous",
    "product_identity_unreviewed",
    "product_size_unreadable",
    "quantity_out_of_range",
    "quantity_state_conflict",
    "semantic_evidence_invalid",
    "semantic_policy_not_accepted",
    "stock_changed_after_observation",
    "stock_count_unobserved",
)
SUGGESTION_REASONS = (
    "survived",
    "not_matched",
    "snapshot_changed_or_truncated",
    "row_removed_or_other_room",
    "no_canonical",
    "unit_mismatch",
    "out_of_range",
    "not_in_catalog",
    "duplicate_active_row",
    "row_gate_failed",
)


#: Production scorecard S11 (fixtures/camera/production-scorecard.md), byte for byte:
#: one row per reading with ids, times, numbers and allowlisted enums only, following
#: its count-only rule. Only the params values are filled in.
EXPORT_SQL_TEMPLATE = """\
-- S11. One row per reading for a live rehearsal: ids, times, numbers and
-- allowlisted enums only. Scope: the test org's demo camera.
with params as (
  select '<camera id>'::uuid as camera,
         '<from>'::timestamptz as from_ts,
         '<to>'::timestamptz as to_ts
),
r as (
  select r.id, r.agent_request_id, r.captured_at, r.created_at, r.status,
         r.summary ->> 'contract' as contract,
         r.summary ->> 'event_type' as event_type,
         r.summary ->> 'review_reason' as review_reason,
         r.summary -> 'semantic' ->> 'direction' as direction,
         r.summary -> 'semantic' ->> 'quantity' as quantity,
         r.summary ? 'quantity_evidence' as counted,
         r.summary -> 'quantity_evidence' ->> 'kind' as evidence_kind,
         r.summary -> 'quantity_evidence' ->> 'packages_moved' as packages_moved,
         r.summary -> 'quantity_evidence' ->> 'units_per_package' as units_per_package,
         r.summary -> 'quantity_evidence' ->> 'before' as evidence_before,
         r.summary -> 'quantity_evidence' ->> 'after' as evidence_after,
         r.summary -> 'catalog_suggestion' ->> 'suggested_inventory_item_id' as suggested,
         r.summary -> 'catalog_suggestion' ->> 'reason' as suggestion_reason,
         r.summary -> 'receipt' ->> 'acceptance' as acceptance,
         r.summary -> 'receipt' ->> 'inventory_item_id' as applied,
         r.deltas -> 0 ->> 'quantity' as applied_delta
  from public.inference_results r
  join params p on r.camera_id = p.camera
  where r.captured_at >= p.from_ts and r.captured_at < p.to_ts
)
select id, agent_request_id,
       -- ISO 8601 text ('+00:00'), not Postgres's own '+00' timestamp text.
       to_json(captured_at) #>> '{}' as captured_at,
       to_json(created_at) #>> '{}' as created_at,
       case when status in ('pending', 'needs_review', 'approved', 'rejected')
            then status else 'other' end as status,
       case when contract in ('semantic-v1', 'text-v1')
            then contract else 'other' end as contract,
       case when event_type in ('product_change', 'unresolved_activity')
            then event_type else 'other' end as event_type,
       case when review_reason is null then null
            when review_reason in (
              'action_unknown', 'camera_attribution_disabled', 'camera_observer_only',
              'earlier_movement_unresolved', 'multiple_camera_coverage',
              'package_unit_incompatible', 'possible_recorded_duplicate',
              'product_identity_ambiguous',
              'product_identity_unreviewed', 'product_size_unreadable',
              'quantity_out_of_range', 'quantity_state_conflict',
              'semantic_evidence_invalid', 'semantic_policy_not_accepted',
              'stock_changed_after_observation', 'stock_count_unobserved')
            then review_reason else 'other' end as review_reason,
       case when direction in ('taken', 'added') then direction end as direction,
       case when quantity ~ '^[0-9]{1,5}$' then quantity::int end as quantity,
       case when evidence_kind in ('individual', 'beverage_pack') then evidence_kind
            when counted then 'other' end as evidence_kind,
       case when packages_moved ~ '^[0-9]{1,5}$'
            then packages_moved::int end as evidence_packages_moved,
       case when units_per_package ~ '^[0-9]{1,5}$'
            then units_per_package::int end as evidence_units_per_package,
       case when evidence_before ~ '^[0-9]{1,5}$'
            then evidence_before::int end as evidence_before,
       case when evidence_after ~ '^[0-9]{1,5}$'
            then evidence_after::int end as evidence_after,
       case when suggested ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            then suggested end as suggested_item_id,
       case when suggestion_reason is null then null
            when suggestion_reason in (
              'survived', 'not_matched', 'snapshot_changed_or_truncated',
              'row_removed_or_other_room', 'no_canonical', 'unit_mismatch', 'out_of_range',
              'not_in_catalog', 'duplicate_active_row', 'row_gate_failed')
            then suggestion_reason else 'other' end as suggestion_reason,
       case when acceptance in ('autonomous', 'autonomous_drift', 'policy')
            then acceptance end as acceptance,
       -- Set only for a write autonomous mode or an accepted policy made, never for a
       -- person's approval in Review.
       case when acceptance in ('autonomous', 'autonomous_drift', 'policy')
             and applied ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            then applied end as applied_item_id,
       case when status = 'approved'
             and acceptance in ('autonomous', 'autonomous_drift', 'policy')
             and applied_delta ~ '^-?[0-9]{1,5}$'
            then applied_delta::int end as applied_delta
from r
order by r.captured_at;"""


#: The values S11 can return in each allowlisted column.
STATUSES = ("pending", "needs_review", "approved", "rejected", "other")
CONTRACTS = ("semantic-v1", "text-v1", "other")
EVENT_TYPES = ("product_change", "unresolved_activity", "other")
EVIDENCE_KINDS = ("individual", "beverage_pack", "other")
ACCEPTANCES = ("autonomous", "autonomous_drift", "policy")
_ALLOWED: dict[str, tuple[str, ...]] = {
    "status": STATUSES,
    "contract": CONTRACTS,
    "event_type": EVENT_TYPES,
    "review_reason": (*REVIEW_REASONS, "other"),
    "evidence_kind": EVIDENCE_KINDS,
    "suggestion_reason": (*SUGGESTION_REASONS, "other"),
    "acceptance": ACCEPTANCES,
}
#: Postgres prints a uuid in lower case, and S11's own checks match only that.
_STORED_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
_PG_DATE_SPACE = re.compile(r"^(\d{4}-\d{2}-\d{2}) ")
_PG_HOUR_OFFSET = re.compile(r"(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?[+-]\d{2})$")


def _iso(value: str) -> str:
    parsed = datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        raise ValueError("times must carry their offset")
    return parsed.astimezone(UTC).isoformat()


def export_sql(camera_id: str, since: str, until: str) -> str:
    """S11 for one camera's window, with only its validated params filled in."""
    return (
        EXPORT_SQL_TEMPLATE.replace("<camera id>", _uuid(camera_id))
        .replace("<from>", _iso(since))
        .replace("<to>", _iso(until))
    )


class Reading(_Strict):
    """One S11 row. Closed: a row carrying any other field (label text) is refused, and
    every id and enum must be one S11 itself can return."""

    id: str
    agent_request_id: str | None = Field(default=None, max_length=100)
    captured_at: datetime
    created_at: datetime
    status: str
    contract: str | None = None
    event_type: str | None = None
    review_reason: str | None = None
    direction: Literal["taken", "added"] | None = None
    quantity: int | None = None
    evidence_kind: str | None = None
    evidence_packages_moved: int | None = None
    evidence_units_per_package: int | None = None
    evidence_before: int | None = None
    evidence_after: int | None = None
    suggested_item_id: str | None = None
    suggestion_reason: str | None = None
    acceptance: str | None = None
    applied_item_id: str | None = None
    applied_delta: int | None = None

    model_config = ConfigDict(extra="forbid", strict=False, frozen=True)

    @field_validator("captured_at", "created_at", mode="before")
    @classmethod
    def postgres_text_time(cls, value: object) -> object:
        # Postgres's own timestamptz text ('2026-10-23 15:00:00.1+00') as ISO 8601.
        if isinstance(value, str):
            value = _PG_HOUR_OFFSET.sub(r"\1:00", _PG_DATE_SPACE.sub(r"\1T", value.strip()))
        return value

    @field_validator("id", "suggested_item_id", "applied_item_id")
    @classmethod
    def stored_uuid(cls, value: str | None) -> str | None:
        if value is not None and not _STORED_UUID.fullmatch(value):
            raise ValueError("expected a lower-case UUID, as S11 returns")
        return value

    @field_validator(*_ALLOWED)
    @classmethod
    def allowlisted(cls, value: str | None, info: ValidationInfo) -> str | None:
        allowed = _ALLOWED[str(info.field_name)]
        if value is not None and value not in allowed:
            raise ValueError(f"{info.field_name} must be one of S11's values: {allowed}")
        return value

    @field_validator("captured_at", "created_at")
    @classmethod
    def with_offset(cls, value: datetime) -> datetime:
        if value.tzinfo is None:
            raise ValueError("times must carry their offset")
        return value

    @property
    def automatic_write(self) -> bool:
        """Autonomous mode or an accepted policy wrote it, with no person's tap."""
        return (
            self.status == "approved"
            and self.acceptance in ACCEPTANCES
            and self.applied_item_id is not None
            and self.applied_delta is not None
        )


def read_readings(text: str) -> list[Reading]:
    """Rows as a JSON list, or the ``{"rows": [...]}`` some SQL clients write."""
    data = json.loads(text)
    rows = data["rows"] if isinstance(data, dict) and "rows" in data else data
    if not isinstance(rows, list):
        raise ValueError("readings must be a JSON list of exported rows")
    return TypeAdapter(list[Reading]).validate_python(rows)


def reading_card(reading: Reading) -> Card:
    """What a reviewer would see for one stored reading (``reviewer_scorecard.Card``)."""
    if reading.event_type == "unresolved_activity":
        return Card("question")
    gate = (
        GateResult(reading.suggested_item_id, reading.suggestion_reason)
        if reading.suggestion_reason is not None
        else GateResult(None, GATE_UNKNOWN)
    )
    counted = reading.evidence_kind is not None
    return Card(
        "movement",
        gate,
        {"taken": "removed", "added": "added"}.get(reading.direction or ""),
        reading.quantity,
        reading.evidence_kind,
        reading.evidence_before,
        reading.review_reason != "semantic_evidence_invalid" if counted else None,
    )


# --- Scoring ------------------------------------------------------------------------


@dataclass(frozen=True)
class _Window:
    trial: Trial
    start: datetime
    end: datetime
    cue: datetime
    excluded: bool


def _windows(plan: Plan, run: RunLog, excluded: frozenset[int]) -> list[_Window]:
    cues = {cue.number: cue.at for cue in run.cues}
    timed = [(trial, cues[trial.number]) for trial in plan.trials if trial.number in cues]
    windows: list[_Window] = []
    lead = timedelta(seconds=WINDOW_LEAD_S)
    for index, (trial, cue) in enumerate(timed):
        following = timed[index + 1][1] if index + 1 < len(timed) else None
        end = following - lead if following is not None else cue + timedelta(seconds=LAST_WINDOW_S)
        windows.append(_Window(trial, cue - lead, end, cue, trial.number in excluded))
    return windows


_MOVED = {"taken": "removed", "added": "added"}


def _assign(
    actions: Sequence[Action], cue: datetime, readings: Sequence[Reading]
) -> list[list[Reading]]:
    """Which of a trial's actions each reading answers.

    One action owns them all. With more, a reading goes first to the action of its own
    direction; two actions of one direction (two reaches seconds apart) take their
    readings in time order when the counts match, and otherwise each reading goes to
    the nearer expected exit (cue + offset + ``EXIT_LAG_S``). A reading with no
    direction, or a direction no action has, goes to the nearer expected exit.
    """
    owned: list[list[Reading]] = [[] for _ in actions]
    ordered = sorted(readings, key=lambda reading: reading.captured_at)
    if len(actions) == 1:
        owned[0].extend(ordered)
        return owned
    exits = [cue + timedelta(seconds=action.offset_s + EXIT_LAG_S) for action in actions]

    def nearest(reading: Reading, among: Sequence[int]) -> int:
        return min(among, key=lambda i: abs((reading.captured_at - exits[i]).total_seconds()))

    everyone = range(len(actions))
    by_direction: dict[str, list[Reading]] = {}
    for reading in ordered:
        direction = _MOVED.get(reading.direction or "")
        if direction is not None and any(a.direction == direction for a in actions):
            by_direction.setdefault(direction, []).append(reading)
        else:
            owned[nearest(reading, everyone)].append(reading)
    for direction, mine in by_direction.items():
        same = [i for i, action in enumerate(actions) if action.direction == direction]
        if len(same) == len(mine):
            for index, reading in zip(same, mine, strict=True):
                owned[index].append(reading)
        else:
            for reading in mine:
                owned[nearest(reading, same)].append(reading)
    return [sorted(mine, key=lambda reading: reading.captured_at) for mine in owned]


def _signed(direction: str, quantity: int) -> int:
    return -quantity if direction == "removed" else quantity


def _percentile(values: Sequence[float], fraction: float) -> float | None:
    ordered = sorted(values)
    if not ordered:
        return None
    index = (len(ordered) - 1) * fraction
    low, high = math.floor(index), math.ceil(index)
    return round(ordered[low] + (ordered[high] - ordered[low]) * (index - low), 1)


def score(
    plan: Plan,
    run: RunLog,
    readings: Sequence[Reading],
    *,
    excluded: Iterable[int] = (),
    cameras_in_room: int = 1,
    min_read_share: float = MIN_READ_SHARE,
) -> dict[str, Any]:
    """Every action's reviewer bucket, every no-change trial's false cards, and the gates."""
    if run.camera_id != plan.camera_id:
        raise ValueError("the run log is for another camera than the plan")
    skip = frozenset(excluded)
    windows = _windows(plan, run, skip)
    products = {product.key: product for product in plan.products}
    claimed: set[str] = set()
    actions: list[dict[str, Any]] = []
    negatives: list[dict[str, Any]] = []
    for window in windows:
        inside = [r for r in readings if window.start <= r.captured_at < window.end]
        claimed.update(r.id for r in inside)
        if window.excluded:
            continue  # the person said it went wrong: its reads are neither scored nor stray
        trial = window.trial
        if not trial.actions:
            cards = [reading_card(r) for r in inside]
            negatives.append(
                {
                    "trial": trial.number,
                    "code": trial.code,
                    "category": trial.category,
                    "false_cards": len(cards),
                    "by_type": dict(Counter(card_type(card) for card in cards)),
                    "phantom_movements": sum(card.kind == "movement" for card in cards),
                    "applied": sum(r.automatic_write for r in inside),
                }
            )
            continue
        times = [window.cue + timedelta(seconds=a.offset_s) for a in trial.actions]
        owned = _assign(trial.actions, window.cue, inside)
        for action, at, mine in zip(trial.actions, times, owned, strict=True):
            product = products[action.product]
            cards = [reading_card(r) for r in mine]
            # An off-list product has no target: only a card naming no listed item is right.
            truth = Truth(product.inventory_item_id, action.direction, action.quantity)
            result = outcome(cards, truth, cameras_in_room=cameras_in_room)
            movement = [r for r, c in zip(mine, cards, strict=True) if c.kind == "movement"]
            before_check = None
            if len(movement) == 1 and movement[0].evidence_kind is not None:
                seen = movement[0].evidence_before
                if seen is None:
                    before_check = "before_unobserved"
                elif movement[0].review_reason == "semantic_evidence_invalid":
                    before_check = "before_unchecked"
                else:
                    before_check = "before_agrees" if seen == action.before else "before_differs"
            # Only autonomous mode or an accepted policy writes by itself; a person's
            # approval in Review is a tap, already scored by the bucket.
            applied = [r for r in mine if r.automatic_write]
            applied_right = sum(
                product.inventory_item_id is not None
                and r.applied_item_id == product.inventory_item_id
                and r.applied_delta == _signed(action.direction, action.quantity)
                for r in applied
            )
            actions.append(
                {
                    "trial": trial.number,
                    "code": trial.code,
                    "category": trial.category,
                    "product": action.product,
                    "direction": action.direction,
                    "quantity": action.quantity,
                    "before": action.before,
                    "bucket": result.bucket,
                    "wrong": list(result.wrong),
                    "quantity_bucket": quantity_bucket(cards, action.quantity),
                    "before_check": before_check,
                    # Would update with no tap: a right one tap whose before count matches.
                    "automatic": result.bucket == "one_tap_correct"
                    and before_check == "before_agrees",
                    "applied_right": applied_right,
                    "applied_wrong": len(applied) - applied_right,
                    "movement_cards": len(movement),
                    "held_reason": movement[0].review_reason
                    if len(movement) == 1 and movement[0].status != "approved"
                    else None,
                    "latency_s": round((min(r.created_at for r in mine) - at).total_seconds(), 1)
                    if mine
                    else None,
                }
            )
    outside = [r for r in readings if r.id not in claimed]
    return _summary(plan, actions, negatives, outside, readings, skip, min_read_share)


GateVerdict = Literal["pass", "fail", "insufficient", "not_run"]


def _summary(
    plan: Plan,
    actions: list[dict[str, Any]],
    negatives: list[dict[str, Any]],
    outside: Sequence[Reading],
    readings: Sequence[Reading],
    excluded: frozenset[int],
    min_read_share: float,
) -> dict[str, Any]:
    buckets = Counter(action["bucket"] for action in actions)
    wrong_one_taps = buckets["one_tap_wrong"]
    phantoms = sum(n["phantom_movements"] for n in negatives)
    applied_wrong = sum(a["applied_wrong"] for a in actions) + sum(n["applied"] for n in negatives)
    sealed = [a for a in actions if a["category"] == "sealed"]
    latencies = [a["latency_s"] for a in actions if a["latency_s"] is not None]
    moved = sum(a["movement_cards"] > 0 for a in actions)
    read_right = buckets["one_tap_correct"]
    read_share = round(read_right / len(actions), 3) if actions else None
    insufficient: list[str] = []
    if not readings:
        insufficient.append("no readings")
    if moved < MIN_MOVEMENT_ACTIONS:
        insufficient.append(
            f"{moved} actions reached a movement card, fewer than {MIN_MOVEMENT_ACTIONS}"
        )

    def judged(failed: bool, ran: bool = True) -> GateVerdict:
        # A wrong card is a failure however little was read; a clean run proves
        # something only when the camera read enough of it.
        if failed:
            return "fail"
        if not ran:
            return "not_run"
        return "insufficient" if insufficient else "pass"

    gates: dict[str, GateVerdict] = {
        # The plan's bars for a credible demo and for widening automatic writes (A3).
        "no_wrong_one_tap": judged(wrong_one_taps > 0, bool(actions)),
        "no_phantom_movement": judged(phantoms > 0, bool(negatives)),
        "no_wrong_automatic_write": judged(applied_wrong > 0, bool(actions or negatives)),
        "no_sealed_case_one_tap_wrong": judged(
            any(a["bucket"] == "one_tap_wrong" for a in sealed), bool(sealed)
        ),
        # Coverage: reading nothing is a failure here, not a pass.
        "read_share": "not_run"
        if read_share is None
        else ("pass" if read_share >= min_read_share else "fail"),
    }
    verdicts = set(gates.values())
    verdict: GateVerdict = (
        "fail" if "fail" in verdicts else "insufficient" if "insufficient" in verdicts else "pass"
    )
    return {
        "schema": SCORE_SCHEMA,
        "camera_id": plan.camera_id,
        "excluded_trials": sorted(excluded),
        "verdict": verdict,
        "evidence": "insufficient" if insufficient else "sufficient",
        "insufficient_because": insufficient,
        "actions": len(actions),
        "movement_actions": moved,
        "read_share": read_share,
        "read_share_bar": min_read_share,
        "buckets": dict(sorted(buckets.items())),
        "quantity_buckets": dict(sorted(Counter(a["quantity_bucket"] for a in actions).items())),
        "before_checks": dict(
            sorted(Counter(a["before_check"] or "none" for a in actions).items())
        ),
        "automatic": sum(a["automatic"] for a in actions),
        "applied_right": sum(a["applied_right"] for a in actions),
        "applied_wrong": applied_wrong,
        # Approved by a person in Review: taps, never automatic writes.
        "approved_by_person": sum(
            r.status == "approved" and not r.automatic_write for r in readings
        ),
        "held_reasons": dict(
            sorted(Counter(a["held_reason"] for a in actions if a["held_reason"]).items())
        ),
        "no_change_trials": len(negatives),
        "false_cards": sum(n["false_cards"] for n in negatives),
        "phantom_movements": phantoms,
        "readings": len(readings),
        "readings_outside_trials": len(outside),
        # An estimate (reads x the plan's per-read figure), never a billed amount.
        "estimated_cost_usd": round(len(readings) * plan.cost_per_read_usd, 2),
        "latency_s": {"p50": _percentile(latencies, 0.5), "p90": _percentile(latencies, 0.9)},
        "gates": gates,
        "per_action": actions,
        "per_no_change_trial": negatives,
    }


def score_lines(result: Mapping[str, Any]) -> list[str]:
    buckets: Mapping[str, int] = result["buckets"]
    total = result["actions"]
    share = result["read_share"]
    lines = [
        f"verdict: {result['verdict']}"
        + (
            f" (insufficient evidence: {'; '.join(result['insufficient_because'])})"
            if result["insufficient_because"]
            else ""
        ),
        f"{result['automatic']}/{total} actions would have updated with no tap; "
        f"{buckets.get('one_tap_correct', 0)} one tap right, "
        f"{buckets.get('one_tap_wrong', 0)} one tap wrong, "
        f"{buckets.get('count_asked', 0)} asked the count, "
        f"{buckets.get('needs_a_pick', 0)} needed a pick, "
        f"{buckets.get('question', 0)} questions, "
        f"{buckets.get('silent_miss', 0)} missed, {buckets.get('duplicate', 0)} duplicated",
        f"{result['false_cards']} false cards on {result['no_change_trials']} no-change trials "
        f"({result['phantom_movements']} phantom movements); "
        f"{result['readings_outside_trials']} readings outside every trial",
        "read share: "
        + ("none" if share is None else f"{share:.0%}")
        + f" of actions ended as a right one-tap (bar {result['read_share_bar']:.0%}); "
        f"{result['movement_actions']} reached a movement card; "
        f"{result['approved_by_person']} approved by a person (not automatic)",
        f"latency p50 {result['latency_s']['p50']} s, p90 {result['latency_s']['p90']} s; "
        f"{result['readings']} readings, estimated cost about "
        f"${result['estimated_cost_usd']:.2f} (an estimate, not a bill)",
    ]
    lines += [
        f"gate {name}: {'FAIL' if verdict == 'fail' else verdict}"
        for name, verdict in result["gates"].items()
    ]
    return lines


# --- Checking the picture before spending anything ----------------------------------

_TRIGGER = re.compile(
    r"camera trigger window: camera_id=(" + _UUID + r")\b.*?\bwidth=(\d+) height=(\d+)"
)
#: The route's own blur line (fixtures/camera/README.md, PM-645).
BLUR_LINE = 0.02
#: Sharpness of the footage the reader was evaluated on (PM-645 receipt): a clip below
#: its 10th percentile is softer than anything the measured accuracy covers.
EVALUATED_SHARPNESS_P10 = 0.69
#: Sharpness references: the evaluated footage and the demo camera's production clips.
SHARPNESS_REFERENCES = {"evaluated_footage_p50": 0.854, "demo_camera_production_p50": "0.035-0.077"}
LUMA_TARGET = 130
LUMA_BAND = (100, 170)
#: Below these the reader has little to read (readiness plan, WS-D).
MIN_AREA_PX = 400
MIN_FRAME_WIDTH = 1280
#: Cloud clips are cropped to the area plus half its size each side and sent at most
#: this many pixels on their longer side (CLAUDE.md, "Clips").
CLIP_MAX_PX = 768


def stream_sizes(lines: Iterable[str], camera_id: str) -> Counter[str]:
    """``WIDTHxHEIGHT`` counts from the Helper's trigger-window lines for one camera."""
    wanted = _uuid(camera_id)
    sizes: Counter[str] = Counter()
    for line in lines:
        match = _TRIGGER.search(line)
        if match is not None and match[1].lower() == wanted:
            sizes[f"{int(match[2])}x{int(match[3])}"] += 1
    return sizes


def area_pixels(box: Mapping[str, float], width: int, height: int) -> dict[str, int]:
    """The drawn area and the cropped clip, in stream pixels, and the clip as sent."""
    area_w, area_h = box["width"] * width, box["height"] * height
    crop_w, crop_h = min(2 * box["width"], 1.0) * width, min(2 * box["height"], 1.0) * height
    scale = min(1.0, CLIP_MAX_PX / max(crop_w, crop_h)) if max(crop_w, crop_h) else 1.0
    return {
        "area_width": round(area_w),
        "area_height": round(area_h),
        "crop_width": round(crop_w),
        "crop_height": round(crop_h),
        "sent_width": round(crop_w * scale),
        "sent_height": round(crop_h * scale),
    }


def picture_quality(paths: Sequence[Path]) -> list[dict[str, Any]]:
    """Light and sharpness of clip views on this computer, as the recognize route measures."""
    import cv2

    from scripts.clip_frame_report import frame_quality

    rows: list[dict[str, Any]] = []
    for path in paths:
        image = cv2.imread(str(path))
        if image is None:
            continue
        quality = frame_quality(cv2.cvtColor(image, cv2.COLOR_BGR2RGB))
        if quality is None:
            continue
        rows.append(
            {
                "reading": path.parent.name,
                "view": path.stem,
                "luma": round(quality.luma, 1),
                "contrast": round(quality.contrast, 1),
                "sharpness": round(quality.sharpness, 3),
            }
        )
    return rows


def camera_check(
    camera_id: str,
    *,
    log_lines: Iterable[str],
    connected: Sequence[Mapping[str, Any]],
    evidence_dir: Path | None,
    readings: int = 6,
) -> dict[str, Any]:
    sizes = stream_sizes(log_lines, camera_id)
    size = sizes.most_common(1)[0][0] if sizes else None
    camera = next(
        (c for c in connected if str(c.get("camera_id", "")).lower() == _uuid(camera_id)), None
    )
    box = camera.get("monitoring_box") if camera is not None else None
    pixels = None
    if size is not None and isinstance(box, Mapping):
        width, height = (int(part) for part in size.split("x"))
        pixels = area_pixels(box, width, height)
    views: list[Path] = []
    if evidence_dir is not None and evidence_dir.is_dir():
        folders = sorted(
            (folder for folder in evidence_dir.iterdir() if folder.is_dir()),
            key=lambda folder: folder.stat().st_mtime,
            reverse=True,
        )[:readings]
        views = [view for folder in folders for view in sorted(folder.glob("*.jpg"))]
    quality = picture_quality(views)
    advice: list[str] = []
    if size is None:
        advice.append("no trigger window for this camera in the Helper log: is it watching?")
    elif int(size.split("x")[0]) < MIN_FRAME_WIDTH:
        advice.append(
            f"the stream is {size}: a main stream of {MIN_FRAME_WIDTH} px or wider "
            "reads labels better"
        )
    if pixels is not None and min(pixels["area_width"], pixels["area_height"]) < MIN_AREA_PX:
        advice.append(
            f"the watched area is {pixels['area_width']}x{pixels['area_height']} px: "
            "move the camera closer or draw a larger area"
        )
    if quality:
        luma = sorted(row["luma"] for row in quality)[len(quality) // 2]
        sharpness = sorted(row["sharpness"] for row in quality)[len(quality) // 2]
        if not LUMA_BAND[0] <= luma <= LUMA_BAND[1]:
            advice.append(
                f"median light {luma:.0f} is "
                f"{'too dark' if luma < LUMA_BAND[0] else 'too bright'}: "
                f"aim for about {LUMA_TARGET}"
            )
        if sharpness < BLUR_LINE:
            advice.append(f"median sharpness {sharpness:.3f} is below the blur line {BLUR_LINE}")
        elif sharpness < EVALUATED_SHARPNESS_P10:
            advice.append(
                f"median sharpness {sharpness:.3f} is softer than every clip the reader was "
                f"measured on (p10 {EVALUATED_SHARPNESS_P10}): check focus, light and glare"
            )
    else:
        advice.append("no clip views on this computer yet: take one item and check again")
    return {
        "camera_id": _uuid(camera_id),
        "stream_sizes": dict(sizes),
        "stream_size": size,
        "pixels": pixels,
        "clip_views": quality,
        "references": {
            "luma_target": LUMA_TARGET,
            "luma_band": list(LUMA_BAND),
            "blur_line": BLUR_LINE,
            "evaluated_sharpness_p10": EVALUATED_SHARPNESS_P10,
            **SHARPNESS_REFERENCES,
            "min_area_px": MIN_AREA_PX,
            "min_frame_width": MIN_FRAME_WIDTH,
        },
        "advice": advice,
    }


# --- Command line --------------------------------------------------------------------


def _write_new(path: Path, document: Mapping[str, Any] | BaseModel) -> None:
    target = refuse_inside_git(path)
    text = (
        document.model_dump_json(indent=2, by_alias=True)
        if isinstance(document, BaseModel)
        else json.dumps(document, indent=2, default=str)
    )
    with target.open("x", encoding="utf-8", newline="\n") as stream:
        stream.write(text + "\n")


def _excluded(text: str | None) -> list[int]:
    if not text:
        return []
    return [int(part) for part in text.split(",") if part.strip()]


def _log_lines(directory: Path) -> Iterable[str]:
    for path in sorted(directory.glob("camera-helper.log*")):
        with path.open(encoding="utf-8", errors="replace") as stream:
            yield from stream


def main(argv: Sequence[str] | None = None, *, say: Callable[[str], None] = print) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n\n")[0])
    commands = parser.add_subparsers(dest="command", required=True)
    check = commands.add_parser("camera-check", help="stream, area and picture quality ($0)")
    check.add_argument("--camera-id", required=True)
    check.add_argument("--state-dir", type=Path, default=Path.home() / ".procuremate-agent")
    check.add_argument("--readings", type=int, default=6, help="latest readings' clip views")
    check.add_argument("--output", type=Path, help="private JSON (new)")
    plan_cmd = commands.add_parser("plan", help="the seeded trial list")
    plan_cmd.add_argument("--products", type=Path, required=True)
    plan_cmd.add_argument("--seed", type=int, required=True)
    plan_cmd.add_argument("--output", type=Path, required=True, help="private plan (new)")
    plan_cmd.add_argument("--takes", type=int, default=Repeats.takes)
    plan_cmd.add_argument("--two-package", type=int, default=Repeats.two_package)
    plan_cmd.add_argument("--take-and-return", type=int, default=Repeats.take_and_return)
    plan_cmd.add_argument("--sealed", type=int, default=Repeats.sealed)
    plan_cmd.add_argument("--negatives", type=int, default=Repeats.negatives)
    from_script = commands.add_parser("from-script", help="a fixed trial list as a plan")
    from_script.add_argument("--script", type=Path, required=True)
    from_script.add_argument("--output", type=Path, required=True, help="private plan (new)")
    clock = commands.add_parser("clock-run", help="a run log from a stopwatch start")
    clock.add_argument("--plan", type=Path, required=True)
    clock.add_argument("--start", required=True, help="the stopwatch's zero, ISO with offset")
    clock.add_argument("--output", type=Path, required=True, help="private run log (new)")
    run_cmd = commands.add_parser("run", help="say each trial at its time")
    run_cmd.add_argument("--plan", type=Path, required=True)
    run_cmd.add_argument("--output", type=Path, required=True, help="private run log (new)")
    sql = commands.add_parser("export-sql", help="the read-only, count-only query")
    sql.add_argument("--camera-id", required=True)
    sql.add_argument("--since", required=True, help="ISO time with offset")
    sql.add_argument("--until", required=True, help="ISO time with offset")
    score_cmd = commands.add_parser("score", help="score the exported readings")
    score_cmd.add_argument("--plan", type=Path, required=True)
    score_cmd.add_argument("--run", type=Path, required=True)
    score_cmd.add_argument("--readings", type=Path, required=True)
    score_cmd.add_argument("--exclude", help="comma-separated trial numbers that went wrong")
    score_cmd.add_argument("--cameras-in-room", type=int, default=1)
    score_cmd.add_argument(
        "--min-read-share",
        type=float,
        default=MIN_READ_SHARE,
        help="share of actions that must end as a right one-tap",
    )
    score_cmd.add_argument("--output", type=Path, required=True, help="private score (new)")
    args = parser.parse_args(argv)
    try:
        if args.command == "camera-check":
            connected_path = args.state_dir / "connected_cameras.json"
            connected = (
                json.loads(connected_path.read_text(encoding="utf-8"))
                if connected_path.exists()
                else []
            )
            if isinstance(connected, Mapping):
                connected = list(connected.get("cameras", connected.values()))
            result = camera_check(
                args.camera_id,
                log_lines=_log_lines(args.state_dir / "logs"),
                connected=connected,
                evidence_dir=args.state_dir / "evidence",
                readings=args.readings,
            )
            if args.output is not None:
                _write_new(args.output, result)
            say(f"stream {result['stream_size']}; pixels {result['pixels']}")
            for row in result["clip_views"]:
                say(
                    f"  {row['reading'][:8]} {row['view']}: luma {row['luma']}, "
                    f"sharpness {row['sharpness']}"
                )
            for line in result["advice"] or ["no problems found"]:
                say(f"- {line}")
            return 0
        if args.command == "plan":
            products = Products.model_validate_json(args.products.read_text(encoding="utf-8"))
            repeats = Repeats(
                args.takes, args.two_package, args.take_and_return, args.sealed, args.negatives
            )
            plan = build_plan(products, seed=args.seed, repeats=repeats)
            _write_new(args.output, plan)
            for line in plan_lines(plan):
                say(line)
            return 0
        if args.command == "from-script":
            script = Script.model_validate_json(args.script.read_text(encoding="utf-8"))
            plan = plan_from_script(script)
            _write_new(args.output, plan)
            for line in plan_lines(plan):
                say(line)
            return 0
        if args.command == "clock-run":
            plan = Plan.model_validate_json(args.plan.read_text(encoding="utf-8"))
            _write_new(args.output, clock_run(plan, datetime.fromisoformat(args.start)))
            return 0
        if args.command == "run":
            target = refuse_inside_git(args.output)
            if target.exists():
                raise ValueError(f"{args.output} exists; a run log is never overwritten")
            plan = Plan.model_validate_json(args.plan.read_text(encoding="utf-8"))
            log = run_trials(plan, say=say)
            _write_new(args.output, log)
            return 0
        if args.command == "export-sql":
            say(export_sql(args.camera_id, args.since, args.until))
            return 0
        plan = Plan.model_validate_json(args.plan.read_text(encoding="utf-8"))
        run = RunLog.model_validate_json(args.run.read_text(encoding="utf-8"))
        readings = read_readings(args.readings.read_text(encoding="utf-8"))
        result = score(
            plan,
            run,
            readings,
            excluded=_excluded(args.exclude),
            cameras_in_room=args.cameras_in_room,
            min_read_share=args.min_read_share,
        )
        _write_new(args.output, result)
        for line in score_lines(result):
            say(line)
        return 0
    except (OSError, ValueError) as error:
        parser.error(str(error))
    return 2


if __name__ == "__main__":
    sys.exit(main())
