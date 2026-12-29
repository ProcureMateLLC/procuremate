"""Candidate reach windows and the numbers a reach judge would see, defined before any fit."""

from __future__ import annotations

import inspect
import math
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest

import scripts.evaluate_event_detection as evaluation
from procuremate_agent.inference.clip import ClipConfig
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.hands import (
    HandDetection,
    HandSampler,
    fingers,
    palm_turned_to_lens,
)
from procuremate_agent.inference.pipeline import PipelineConfig
from procuremate_agent.inference.reach import Point, PoseSample, depth_in
from procuremate_agent.inference.trigger import HANDS, hand_search_region
from scripts.event_labels import ClipLabels, Detected, LabelledEvent
from scripts.reach_features import (
    COMPACT_8,
    FEATURES,
    HAND_TO_BODY,
    LABEL_SLACK_S,
    candidate_windows,
    hand_rule,
    label_windows,
    relaxed_candidates,
    relaxed_config,
    window_features,
)

REPO = Path(__file__).resolve().parents[2]
PREREGISTRATION = REPO / "fixtures" / "camera" / "reach-judge-preregistration.md"
AREA = NormalizedBox(0.2, 0.2, 0.6, 0.6)
BOX = (0.4, 0.4, 0.1, 0.1)
PICTURE = np.zeros((36, 64, 3), dtype=np.uint8)
FRAMES = [(round(0.2 * index, 6), PICTURE) for index in range(36)]


def at_depth(depth: float) -> Point:
    """A finger point `depth` into AREA, measured from its left edge."""
    return 0.2 + 0.3 * depth, 0.5


def hand(t: float, depth: float, *, toward_lens: bool | None = None) -> PoseSample:
    return PoseSample(
        t=t, person=0, wrist=at_depth(depth), wrist_visibility=0.9, toward_lens=toward_lens
    )


class Scripted:
    """One hand: a shallow, brief brush at 1.0-1.2 s; a product shown to the lens
    at 3.0-4.0 s; and a reach for stock at 5.0-6.0 s."""

    input_size = (0, 0)

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        if 1.0 <= t <= 1.2:
            return [hand(t, 0.1)]
        if 3.0 <= t <= 4.0:
            return [hand(t, 0.5, toward_lens=True)]
        if 5.0 <= t <= 6.0:
            return [hand(t, 0.5)]
        return [PoseSample(t=t, person=0, wrist=None, wrist_visibility=0.0)]


LABELS = ClipLabels(
    clip="synthetic",
    setup="close_cabinet_wall",
    body_visibility="arm_or_hand_only",
    zone=(0.2, 0.2, 0.6, 0.6),
    duration_s=7.0,
    events=(LabelledEvent("take", 5.0, 5.5, 6.0, "", BOX, None, None),),
)


def test_the_compact_feature_set_is_pinned() -> None:
    assert COMPACT_8 == (
        "peak_depth",
        "dur",
        "lens_frac",
        "depth_auc",
        "palm_len_ratio_mean",
        "box_h_rel_zone",
        "score_mean",
        "x_range_rel",
    )
    assert set(COMPACT_8) <= set(FEATURES) and len(set(FEATURES)) == len(FEATURES) == 38


def test_relaxed_candidates_zero_both_reach_gates_and_switch_off_the_lens_drop() -> None:
    # Only these settings change, but min_peak_depth also guards the opener:
    # see the dropout case below.
    config = relaxed_config()
    assert config.reach == replace(HANDS.reach, min_peak_depth=0, min_duration_s=0)
    assert config.toward_lens_min_judged == 10**9
    shipped = PipelineConfig(reach=HANDS.reach)
    assert replace(config, reach=HANDS.reach, toward_lens_min_judged=2) == shipped
    # The shipped trigger itself is never changed.
    assert (HANDS.reach.min_peak_depth, HANDS.reach.min_duration_s) == (0.2, 0.4)


def windows(run: evaluation.ClipRun) -> list[tuple[float, float, int | None]]:
    return [(d.entry_s, d.exit_s, arm) for d, arm in zip(run.detections, run.arms, strict=True)]


def test_relaxed_candidates_keep_what_the_shipped_rule_drops() -> None:
    shipped = evaluation.replay_frames(FRAMES, LABELS, Scripted(), HANDS.reach, every_s=0.2)
    relaxed = relaxed_candidates(FRAMES, LABELS, Scripted(), every_s=0.2)
    assert windows(shipped) == [(5.0, 6.0, 0)]
    assert windows(relaxed) == [(1.0, 1.2, 0), (3.0, 4.0, 0), (5.0, 6.0, 0)]
    assert shipped.held_to_lens == [(3.0, 4.0, 0)] and relaxed.held_to_lens == []


def test_the_hand_rule_over_the_candidates_gives_the_shipped_run() -> None:
    shipped = evaluation.replay_frames(FRAMES, LABELS, Scripted(), HANDS.reach, every_s=0.2)
    relaxed = relaxed_candidates(FRAMES, LABELS, Scripted(), every_s=0.2)
    found = candidate_windows(relaxed, LABELS.events, area=AREA, aspect=16 / 9, palms={})
    assert [(w.entry_s, w.exit_s, w.arm) for w in found] == windows(relaxed)
    assert [(w.entry_s, w.exit_s) for w in found if w.hand_rule] == [
        (d.entry_s, d.exit_s) for d in shipped.detections
    ]
    assert [w.positive for w in found] == [False, False, True]


class ShallowThenLost:
    """A shallow palm at 1.0 s, lost at 1.2 s, then a deep reach from 1.4 s to 2.2 s."""

    input_size = (0, 0)

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        if t == 1.0:
            return [hand(t, 0.05)]
        if 1.4 <= t <= 2.2:
            return [hand(t, 0.5)]
        return [PoseSample(t=t, person=0, wrist=None, wrist_visibility=0.0)]


def test_at_zero_depth_the_opener_also_bridges_a_lost_palm_after_a_shallow_one() -> None:
    # The PM-597 opener bridges a lost palm only after a sample at least
    # min_peak_depth deep. With that at zero, a candidate opens on the shallow
    # palm, earlier than the shipped run's reach, and the hand rule keeps it: on
    # such a clip the rule over the candidates is not the run, and the receipt's
    # rule_reproduces_run says so.
    shipped = evaluation.replay_frames(FRAMES, LABELS, ShallowThenLost(), HANDS.reach, every_s=0.2)
    relaxed = relaxed_candidates(FRAMES, LABELS, ShallowThenLost(), every_s=0.2)
    assert windows(shipped) == [(1.4, 2.2, 0)]
    assert windows(relaxed) == [(1.0, 2.2, 0)]
    found = candidate_windows(relaxed, LABELS.events, area=AREA, aspect=16 / 9, palms={})
    assert [(w.entry_s, w.exit_s) for w in found if w.hand_rule] == [(1.0, 2.2)]


def test_candidates_and_their_numbers_are_deterministic() -> None:
    first = relaxed_candidates(FRAMES, LABELS, Scripted(), every_s=0.2)
    second = relaxed_candidates(FRAMES, LABELS, Scripted(), every_s=0.2)
    assert windows(first) == windows(second)
    once = candidate_windows(first, LABELS.events, area=AREA, aspect=16 / 9, palms={})
    again = candidate_windows(second, LABELS.events, area=AREA, aspect=16 / 9, palms={})
    assert once == again
    assert all(w.features is not None and tuple(w.features) == FEATURES for w in once)


def test_a_window_is_positive_when_a_stock_contact_is_within_the_readers_second() -> None:
    assert LABEL_SLACK_S == ClipConfig().window_slack_s == evaluation.READ_SLACK_S == 1.0
    window = [Detected(2.0, 3.0)]

    def event(kind: str, contact: float) -> LabelledEvent:
        return LabelledEvent(kind, contact, contact, contact, "", BOX, None, None)

    assert label_windows(window, [event("take", 4.0)]) == [True]
    assert label_windows(window, [event("putback", 1.0)]) == [True]
    assert label_windows(window, [event("take", 4.001)]) == [False]
    assert label_windows(window, [event("putback", 0.999)]) == [False]
    assert label_windows(window, [event("touch_no_change", 2.5)]) == [False]


def test_the_hand_rule_is_the_shipped_gates_over_the_same_numbers() -> None:
    base = {"peak_depth": 0.5, "dur": 0.4, "n_judged": 0, "lens_frac": 0.0, "arm_resolved": 1.0}
    assert hand_rule(base)
    assert not hand_rule({**base, "peak_depth": 0.19})
    assert not hand_rule({**base, "dur": 0.39})
    # The segmenter's allowance for float clock subtraction.
    assert hand_rule({**base, "dur": 0.3999999999999999})
    # Held to the lens: enough judged samples, and enough of them toward it.
    assert not hand_rule({**base, "n_judged": 5, "lens_frac": 0.8})
    assert hand_rule({**base, "n_judged": 5, "lens_frac": 0.6})
    assert hand_rule({**base, "n_judged": 1, "lens_frac": 1.0})
    # A reach the pipeline could not give to one arm is never judged for the lens.
    assert hand_rule({**base, "n_judged": 5, "lens_frac": 1.0, "arm_resolved": 0.0})
    assert not hand_rule(None)


class OnePalm:
    model_id = "one-palm"

    def __init__(self, palm: HandDetection) -> None:
        self.palm = palm

    def detect(self, _frame: np.ndarray, _region: object = None) -> list[HandDetection]:
        return [self.palm]


def test_the_features_read_the_palm_samplers_fields_as_documented() -> None:
    # PoseSample.wrist is the finger point, elbow the hand's wrist keypoint, and
    # body_scale the palm box height times hand_to_body.
    assert inspect.signature(HandSampler).parameters["hand_to_body"].default == HAND_TO_BODY
    palm = HandDetection(score=0.9, box=(0.3, 0.3, 0.08, 0.2), wrist=(0.34, 0.6), palm=(0.36, 0.4))
    frame = np.zeros((90, 160, 3), dtype=np.uint8)
    aspect = 160 / 90
    sampler = HandSampler(OnePalm(palm), region=hand_search_region(AREA))
    samples = [sample for t in (1.0, 1.2, 1.4) for sample in sampler.sample(frame, t)]
    assert {(s.wrist, s.elbow, s.body_scale) for s in samples} == {
        (fingers(palm), palm.wrist, palm.box[3] * HAND_TO_BODY)
    }
    features = window_features(
        samples,
        entry_s=1.0,
        exit_s=1.4,
        arm=0,
        area=AREA,
        aspect=aspect,
        palms={1.0: (1, 1), 1.2: (1, 1), 1.4: (2, 1)},
    )
    assert features is not None
    margin = HANDS.reach.picture_edge_margin
    assert features["peak_depth"] == pytest.approx(
        depth_in(AREA, fingers(palm), picture_edge_margin=margin)
    )
    assert features["wrist_peak_depth"] == pytest.approx(
        depth_in(AREA, palm.wrist, picture_edge_margin=margin)
    )
    assert features["box_h_mean"] == pytest.approx(palm.box[3])
    assert features["box_h_rel_zone"] == pytest.approx(palm.box[3] / AREA.height)
    knuckles = math.hypot((palm.palm[0] - palm.wrist[0]) * aspect, palm.palm[1] - palm.wrist[1])
    assert features["palm_len_ratio_mean"] == pytest.approx(knuckles / palm.box[3])
    assert (features["n_judged"], features["lens_frac"]) == (
        3,
        float(palm_turned_to_lens(palm, aspect)),
    )
    assert features["score_mean"] == pytest.approx(0.9)
    assert features["dur"] == pytest.approx(0.4)
    assert (features["palms_max"], features["strong_palms_max"]) == (2, 1)
    assert features["arm_resolved"] == 1.0


def test_a_window_with_no_hand_in_it_has_no_numbers() -> None:
    lost = [PoseSample(t=1.0, person=0, wrist=None, wrist_visibility=0.0)]
    assert (
        window_features(lost, entry_s=1.0, exit_s=1.0, arm=0, area=AREA, aspect=1.0, palms={})
        is None
    )
