"""Why a labelled action produced no reach: the trigger's own gates, asked again in order."""

from __future__ import annotations

import random
from collections.abc import Sequence

import pytest

from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.reach import Point, PoseSample, ReachConfig, segment_reaches
from procuremate_agent.inference.trigger import HANDS
from scripts.event_labels import Detected, LabelledEvent
from scripts.trigger_taxonomy import (
    CAUSES,
    FALSE_ALARM_CATEGORIES,
    Cause,
    classify_event,
    distractor_category,
    false_alarm_category,
    replay_gates,
)

AREA = NormalizedBox(0.2, 0.2, 0.6, 0.6)
CONFIG = ReachConfig(min_peak_depth=0.2, min_duration_s=0.4)
# A take labelled 2.0-3.0 s; the scoring forgives half a second either side.
EVENT = LabelledEvent("take", 2.0, 2.5, 3.0, "", (0.4, 0.4, 0.1, 0.1), None, None)


def at_depth(depth: float) -> Point:
    """A finger point `depth` into AREA, measured from its left edge."""
    return 0.2 + 0.3 * depth, 0.5


def track(
    depths: Sequence[float | None],
    *,
    start: float = 2.0,
    score: float = 0.9,
    point: Point | None = None,
) -> list[PoseSample]:
    """One hand every 0.1 s from `start`: None is a lost hand."""
    samples = []
    for index, depth in enumerate(depths):
        wrist = None if depth is None else point or at_depth(depth)
        samples.append(
            PoseSample(
                t=round(start + 0.1 * index, 6),
                person=0,
                wrist=wrist,
                wrist_visibility=0.0 if wrist is None else score,
            )
        )
    return samples


def classify(
    samples: Sequence[PoseSample] = (),
    *,
    matched: bool = False,
    detections: Sequence[Detected] = (),
    held: Sequence[tuple[float, float]] = (),
) -> Cause:
    return classify_event(
        EVENT,
        matched=matched,
        detections=list(detections),
        held_to_lens=list(held),
        samples=list(samples),
        area=AREA,
        config=CONFIG,
        slack_s=0.5,
    )


def test_every_cause_has_its_code_in_the_order_they_are_decided() -> None:
    assert list(CAUSES.items()) == [
        ("emitted", "T0"),
        ("claimed_by_neighbour_action", "T1"),
        ("held_to_lens", "T2"),
        ("no_palm_in_crop", "T3"),
        ("palm_below_open_score", "T4"),
        ("outside_zone", "T5"),
        ("not_opened", "T6"),
        ("passed_gates_not_emitted", "T10"),
        ("trough_split", "T7"),
        ("duration", "T8"),
        ("depth", "T9"),
    ]


def test_a_matched_action_was_emitted_whatever_else_is_true() -> None:
    cause = classify(matched=True, held=[(2.0, 3.0)])
    assert (cause.name, cause.code, cause.detail) == ("emitted", "T0", {})


def test_a_reach_given_to_a_neighbouring_action_claimed_it() -> None:
    # 3.4 s starts within the half-second slack after the label's 3.0 s end.
    cause = classify(track([0.5] * 7), detections=[Detected(3.4, 4.0)], held=[(2.0, 3.0)])
    assert (cause.name, cause.code) == ("claimed_by_neighbour_action", "T1")


def test_a_reach_dropped_as_shown_to_the_lens_explains_the_action() -> None:
    cause = classify(track([0.5] * 7), held=[(1.0, 1.6)])
    assert (cause.name, cause.code) == ("held_to_lens", "T2")


def test_no_palm_near_the_action() -> None:
    # The hand is lost throughout; a palm long after the action does not count.
    samples = track([None] * 6) + track([0.5, 0.5], start=6.0)
    cause = classify(samples)
    assert (cause.name, cause.code, cause.detail) == ("no_palm_in_crop", "T3", {"samples": 6})


def test_palms_too_faint_to_open_a_reach() -> None:
    cause = classify(track([0.5] * 7, score=0.6))
    assert (cause.name, cause.code, cause.detail) == (
        "palm_below_open_score",
        "T4",
        {"max_score": 0.6},
    )


def test_strong_palms_whose_fingers_stay_outside_the_watched_area() -> None:
    cause = classify(track([0.5] * 7, point=(0.1, 0.5)))
    assert (cause.name, cause.code, cause.detail) == ("outside_zone", "T5", {"strong": 7})


def test_strong_palms_inside_that_never_open_a_window() -> None:
    # Two consecutive active samples open a reach; these alternate with the boundary.
    cause = classify(track([0.5, 0.0, 0.5, 0.0, 0.5, 0.0]))
    assert (cause.name, cause.code, cause.detail) == ("not_opened", "T6", {"inside_strong": 3})


def test_a_segment_that_passed_every_gate_but_was_not_reported() -> None:
    cause = classify(track([0.5] * 7))
    assert (cause.name, cause.code) == ("passed_gates_not_emitted", "T10")
    assert cause.detail == {"max_peak_depth": 0.5, "max_duration_s": 0.6}


def test_a_window_cut_at_a_trough_into_pieces_too_brief_to_keep() -> None:
    # Whole, 2.0-2.4 s is long and deep enough; the dip to a tenth of the peak
    # cuts it into 0.2 s and 0.1 s pieces, both too brief.
    cause = classify(track([0.5, 0.5, 0.05, 0.5, 0.5]))
    assert (cause.name, cause.code) == ("trough_split", "T7")
    assert cause.detail == {"max_peak_depth": 0.5, "max_duration_s": 0.2}


def test_a_deep_reach_too_brief_to_keep() -> None:
    cause = classify(track([0.5, 0.5]))
    assert (cause.name, cause.code) == ("duration", "T8")


def test_a_long_reach_too_shallow_to_keep() -> None:
    cause = classify(track([0.1] * 7))
    assert (cause.name, cause.code) == ("depth", "T9")
    assert cause.detail == {"max_peak_depth": 0.1, "max_duration_s": 0.6}


def wandering_hands(seed: int) -> list[PoseSample]:
    """Three hands wandering in and out of view and of the area, shuffled."""
    rng = random.Random(seed)
    samples: list[PoseSample] = []
    for person in range(3):
        x, y = rng.uniform(0, 1), rng.uniform(0, 1)
        for step in range(150):
            x = min(1.0, max(0.0, x + rng.gauss(0, 0.08)))
            y = min(1.0, max(0.0, y + rng.gauss(0, 0.08)))
            seen = rng.random() > 0.15
            samples.append(
                PoseSample(
                    t=round(0.2 * step, 6),
                    person=person,
                    wrist=(x, y) if seen else None,
                    wrist_visibility=rng.uniform(0.3, 1.0) if seen else 0.0,
                    elbow=(x, min(1.0, y + 0.1)),
                    elbow_visibility=rng.uniform(0.3, 1.0),
                )
            )
    rng.shuffle(samples)
    return samples


@pytest.mark.parametrize(
    "config", [ReachConfig(), CONFIG, HANDS.reach], ids=["default", "test", "shipped"]
)
def test_the_emitted_segments_are_exactly_what_segment_reaches_returns(
    config: ReachConfig,
) -> None:
    # Against the picture's left edge, so the shipped margin skips that edge.
    area = NormalizedBox(0.05, 0.3, 0.5, 0.6)
    kept = dropped = 0
    for seed in range(25):
        samples = wandering_hands(seed)
        gated = replay_gates(samples, area, config)
        emitted = sorted(
            (segment.reach for segment in gated if segment.emitted),
            key=lambda reach: (reach.start_t, reach.person),
        )
        assert emitted == segment_reaches(samples, area, config)
        kept += len(emitted)
        dropped += len(gated) - len(emitted)
    assert kept > 0 and dropped > 0


@pytest.mark.parametrize(
    ("what", "category"),
    [
        ("waves at the camera", "wave"),
        ("holds a bottle up to the camera", "held_up_shown"),
        ("a reflection in the window", "reflection"),
        ("walks past the shelf", "walk_by"),
        ("opens the door", "door"),
        ("adjusts the light", "other"),
    ],
)
def test_a_distractor_counts_under_one_coarse_category(what: str, category: str) -> None:
    assert distractor_category(what) == category


def test_a_false_reach_counts_once_under_its_first_category() -> None:
    assert FALSE_ALARM_CATEGORIES == (
        "wave",
        "held_up_shown",
        "reflection",
        "walk_by",
        "door",
        "other",
        "unattributed",
    )
    assert false_alarm_category(["opens the door", "Waves goodbye"]) == "wave"
    assert false_alarm_category(["adjusts the light"]) == "other"
    assert false_alarm_category([]) == "unattributed"
