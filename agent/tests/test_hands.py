from __future__ import annotations

from dataclasses import replace
from types import SimpleNamespace
from typing import Any

import numpy as np
import pytest

from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.hands import (
    HAND_MODEL_ID,
    PALM_ANCHORS,
    TOWARD_LENS_RULE,
    HandDetection,
    HandSampler,
    PalmDetectorModel,
    PalmDetectorRunError,
    fingers,
    load_bundled_hand_model,
    palm_turned_to_lens,
)
from procuremate_agent.inference.pose import PoseUnavailableError
from procuremate_agent.inference.reach import PoseSample, segment_reaches
from scripts.historical_trigger import PALM_BACKING_RULE, POSE, PalmBackedPoseSampler, back_wrists


class Session:
    """A palm-detector stand-in that answers with one prepared output."""

    def __init__(self, regressors: np.ndarray, scores: np.ndarray) -> None:
        self.outputs = [regressors[np.newaxis], scores[np.newaxis]]
        self.feed: dict[str, Any] | None = None

    def get_inputs(self) -> list[Any]:
        return [SimpleNamespace(name="input_1", shape=[1, 192, 192, 3], type="tensor(float)")]

    def run(self, _names: list[str] | None, feed: dict[str, Any]) -> list[Any]:
        self.feed = feed
        return self.outputs


def one_palm(anchor: int, *, logit: float = 4.0, size_px: float = 24.0) -> Session:
    """Raw model output with a single confident palm on `anchor`, box `size_px` wide."""
    regressors = np.zeros((2016, 18), dtype=np.float32)
    regressors[anchor, 2:4] = size_px
    # Keypoint 0 (wrist) sits 8 px below the palm centre, keypoint 2 (middle MCP) 8 px above.
    regressors[anchor, 5] = 8.0
    regressors[anchor, 9] = -8.0
    scores = np.full((2016, 1), -10.0, dtype=np.float32)
    scores[anchor, 0] = logit
    return Session(regressors, scores)


def anchor_near(x: float, y: float) -> int:
    return int(np.argmin(np.hypot(PALM_ANCHORS[:, 0] - x, PALM_ANCHORS[:, 1] - y)))


def test_anchor_grid_matches_the_blazepalm_head() -> None:
    # 24x24 cells x2 at stride 8, then 12x12 cells x6 for the three stride-16 layers.
    assert PALM_ANCHORS.shape == (2016, 2)
    assert PALM_ANCHORS[0] == pytest.approx((0.5 / 24, 0.5 / 24))
    assert PALM_ANCHORS[1152] == pytest.approx((0.5 / 12, 0.5 / 12))


def test_a_palm_is_mapped_back_through_the_letterbox_to_the_frame() -> None:
    # A 16:9 frame letterboxes into 192x108 with 42 px bars top and bottom.
    anchor = anchor_near(0.25, 0.5)
    ax, ay = PALM_ANCHORS[anchor]
    model = PalmDetectorModel(one_palm(anchor), "hand/sha256:test")
    frame = np.zeros((360, 640, 3), dtype=np.uint8)

    [palm] = model.detect(frame)

    assert palm.score == pytest.approx(1 / (1 + np.exp(-4.0)))
    x, y, width, height = palm.box
    assert x + width / 2 == pytest.approx(ax, abs=1e-4)
    assert y + height / 2 == pytest.approx((ay * 192 - 42) / 108, abs=1e-4)
    assert width == pytest.approx(24 / 192, abs=1e-4)
    assert height == pytest.approx(24 / 108, abs=1e-4)
    assert palm.wrist[1] > palm.palm[1]


def test_the_model_is_fed_normalized_rgb() -> None:
    session = one_palm(0)
    model = PalmDetectorModel(session, "hand/sha256:test")
    frame = np.zeros((192, 192, 3), dtype=np.uint8)
    frame[:, :, 2] = 255  # BGR red

    model.detect(frame)

    assert session.feed is not None
    tensor = session.feed["input_1"]
    assert tensor.shape == (1, 192, 192, 3)
    assert tensor.dtype == np.float32
    assert tuple(tensor[0, 0, 0]) == pytest.approx((1.0, 0.0, 0.0))


def test_a_region_detection_is_reported_in_whole_frame_coordinates() -> None:
    anchor = anchor_near(0.5, 0.5)
    model = PalmDetectorModel(one_palm(anchor), "hand/sha256:test")
    frame = np.zeros((400, 400, 3), dtype=np.uint8)

    [palm] = model.detect(frame, region=(0.5, 0.5, 0.5, 0.5))

    x, y, width, height = palm.box
    assert x + width / 2 == pytest.approx(0.5 + 0.5 * PALM_ANCHORS[anchor][0], abs=1e-3)
    assert y + height / 2 == pytest.approx(0.5 + 0.5 * PALM_ANCHORS[anchor][1], abs=1e-3)


def test_overlapping_candidates_for_one_palm_become_one_detection() -> None:
    session = one_palm(anchor_near(0.5, 0.5))
    # The neighbouring anchor proposes the same palm, as the real head does.
    neighbour = anchor_near(0.5, 0.5) + 1
    session.outputs[0][0, neighbour] = session.outputs[0][0, anchor_near(0.5, 0.5)]
    session.outputs[1][0, neighbour, 0] = 3.0
    model = PalmDetectorModel(session, "hand/sha256:test")

    assert len(model.detect(np.zeros((192, 192, 3), dtype=np.uint8))) == 1


def test_low_scores_are_not_palms() -> None:
    model = PalmDetectorModel(one_palm(0, logit=-1.0), "hand/sha256:test")
    assert model.detect(np.zeros((192, 192, 3), dtype=np.uint8)) == []


def test_an_artifact_with_the_wrong_head_is_refused() -> None:
    session = Session(np.zeros((100, 18), np.float32), np.zeros((100, 1), np.float32))
    model = PalmDetectorModel(session, "hand/sha256:test")
    with pytest.raises(PalmDetectorRunError):
        model.detect(np.zeros((192, 192, 3), dtype=np.uint8))


class Scripted:
    """Detector that returns prepared hands per call."""

    def __init__(self, frames: list[list[HandDetection]]) -> None:
        self.frames = frames
        self.regions: list[tuple[float, float, float, float] | None] = []

    @property
    def model_id(self) -> str:
        return "hand/sha256:test"

    def detect(
        self, frame: np.ndarray, region: tuple[float, float, float, float] | None = None
    ) -> list[HandDetection]:
        self.regions.append(region)
        return self.frames.pop(0)


def hand(x: float, y: float, score: float = 0.9, size: float = 0.1) -> HandDetection:
    return HandDetection(
        score=score,
        box=(x - size / 2, y - size / 2, size, size),
        wrist=(x, y + size / 2),
        palm=(x, y),
    )


FRAME = np.zeros((90, 160, 3), dtype=np.uint8)


def test_hands_become_the_two_arms_of_one_body() -> None:
    sampler = HandSampler(Scripted([[hand(0.2, 0.5), hand(0.7, 0.5)]]))

    samples = sampler.sample(FRAME, 1.0)

    assert sorted(sample.person for sample in samples) == [0, 1]
    assert {sample.person // 2 for sample in samples} == {0}
    # The reach is measured at the fingers: past the knuckles, away from the wrist.
    assert sorted(sample.wrist for sample in samples) == [
        pytest.approx((0.2, 0.485)),
        pytest.approx((0.7, 0.485)),
    ]
    # The companion crop extends from the wrist through the fingers, toward what is held.
    assert {sample.elbow for sample in samples} == {(0.2, 0.55), (0.7, 0.55)}


def test_a_hand_keeps_its_arm_while_it_moves() -> None:
    sampler = HandSampler(
        Scripted(
            [
                [hand(0.2, 0.5), hand(0.7, 0.5)],
                [hand(0.72, 0.45), hand(0.25, 0.5)],
            ]
        )
    )
    first = {sample.person: sample.wrist for sample in sampler.sample(FRAME, 1.0)}
    second = {sample.person: sample.wrist for sample in sampler.sample(FRAME, 1.2)}

    left_arm = next(arm for arm, wrist in first.items() if wrist[0] == pytest.approx(0.2))
    assert second[left_arm][0] == pytest.approx(0.25)


def test_a_lost_hand_is_reported_missing_until_its_reach_can_close() -> None:
    # A reach closes on four inactive samples. At the runtime's 2.5 fps a one-
    # second memory would give it two, and a take-and-leave would never close.
    sampler = HandSampler(Scripted([[hand(0.2, 0.5)]] + [[] for _ in range(5)]))
    sampler.sample(FRAME, 0.0)
    reported = [
        [(s.person, s.wrist) for s in sampler.sample(FRAME, stamp)]
        for stamp in (0.4, 0.8, 1.2, 1.6, 2.0)
    ]
    assert reported == [[(0, None)]] * 4 + [[]]


def test_a_hand_found_again_before_its_reach_closes_keeps_its_arm() -> None:
    sampler = HandSampler(Scripted([[hand(0.2, 0.5)], [], [], [hand(0.25, 0.5)]]))
    for stamp in (0.0, 0.4, 0.8):
        sampler.sample(FRAME, stamp)
    [returned] = [s for s in sampler.sample(FRAME, 1.2) if s.wrist is not None]
    assert returned.person == 0


def test_a_fast_hand_keeps_its_arm() -> None:
    # 0.3 of the picture in one step: a close camera at the runtime's cadence.
    sampler = HandSampler(Scripted([[hand(0.39, 0.5)], [hand(0.3, 0.2)]]))
    first = [s.person for s in sampler.sample(FRAME, 1.0) if s.wrist is not None]
    second = [s.person for s in sampler.sample(FRAME, 1.2) if s.wrist is not None]
    assert first == second


def test_a_new_hand_never_takes_a_forgotten_hands_arm() -> None:
    # Reusing the number would hand the new hand the old one's reach and entry.
    sampler = HandSampler(
        Scripted([[hand(0.2, 0.5)]] + [[] for _ in range(5)] + [[hand(0.2, 0.5)]])
    )
    for stamp in (0.0, 0.4, 0.8, 1.2, 1.6, 2.0):
        sampler.sample(FRAME, stamp)
    [new] = sampler.sample(FRAME, 2.4)
    assert new.person == 2


def test_a_body_whose_second_arm_was_lost_takes_a_new_hand_as_a_new_body() -> None:
    frames = (
        [[hand(0.2, 0.5), hand(0.7, 0.5)]]
        + [[hand(0.2, 0.5)]] * 5
        + [[hand(0.2, 0.5), hand(0.7, 0.5)]]
    )
    sampler = HandSampler(Scripted(frames))
    for stamp in (0.0, 0.4, 0.8, 1.2, 1.6, 2.0):
        sampler.sample(FRAME, stamp)
    assert sorted(s.person for s in sampler.sample(FRAME, 2.4)) == [0, 2]


def test_a_third_hand_does_not_displace_the_two_being_followed() -> None:
    sampler = HandSampler(
        Scripted(
            [
                [hand(0.2, 0.5), hand(0.7, 0.5)],
                [hand(0.2, 0.5), hand(0.7, 0.5), hand(0.45, 0.2, score=0.99)],
            ]
        )
    )
    sampler.sample(FRAME, 1.0)
    followed = sorted(sample.wrist[0] for sample in sampler.sample(FRAME, 1.2) if sample.wrist)
    assert followed == [pytest.approx(0.2), pytest.approx(0.7)]


def test_body_scale_is_derived_from_the_hand_so_the_crop_is_hand_sized() -> None:
    # A hand close to the lens is large, and so is what it holds: no cap.
    sampler = HandSampler(Scripted([[hand(0.2, 0.5, size=0.15)]]))
    [sample] = sampler.sample(FRAME, 1.0)
    assert sample.body_scale == pytest.approx(1.5)


def test_hands_are_searched_around_the_watched_area() -> None:
    detector = Scripted([[]])
    HandSampler(detector, region=(0.1, 0.2, 0.5, 0.6)).sample(FRAME, 1.0)
    assert detector.regions == [(0.1, 0.2, 0.5, 0.6)]


def test_the_bundled_palm_detector_loads_and_finds_nothing_in_an_empty_frame() -> None:
    model = load_bundled_hand_model()
    assert model.model_id == HAND_MODEL_ID
    assert model.detect(np.zeros((360, 640, 3), dtype=np.uint8)) == []


def test_a_tampered_bundled_model_is_refused(tmp_path) -> None:  # type: ignore[no-untyped-def]
    changed = tmp_path / "palm_detection_full.onnx"
    changed.write_bytes(b"not the pinned model")
    with pytest.raises(PoseUnavailableError, match="pinned hash"):
        load_bundled_hand_model(changed)


def test_fingers_past_the_top_of_the_picture_are_at_its_edge() -> None:
    # Reaching for a top shelf, the extrapolated fingers land above the frame.
    sampler = HandSampler(Scripted([[hand(0.2, 0.01, size=0.1)]]))
    [sample] = sampler.sample(FRAME, 1.0)
    assert sample.wrist == (pytest.approx(0.2), 0.0)


# Across the room: MoveNet sees the reaching arm but is often unsure of the
# wrist; the palm detector, looking closer at the watched area, sees the hand.
SHELF = NormalizedBox(0.3, 0.3, 0.2, 0.4)
OPEN = POSE.reach.open_visibility


def wrist(x: float, y: float, visibility: float, person: int = 0) -> PoseSample:
    return PoseSample(t=1.0, person=person, wrist=(x, y), wrist_visibility=visibility)


def backed(
    samples: list[PoseSample], palms: list[HandDetection], aspect: float = 1.0
) -> list[float]:
    return [
        s.wrist_visibility
        for s in back_wrists(samples, palms, SHELF, aspect=aspect, open_visibility=OPEN)
    ]


def test_a_palm_inside_the_area_lets_a_weak_wrist_open() -> None:
    # The knuckle is half a palm height from MoveNet's wrist, fingers deep in.
    assert backed([wrist(0.4, 0.55, 0.45)], [hand(0.4, 0.5)]) == [OPEN]


def test_a_palm_at_the_edge_of_the_area_backs_nothing() -> None:
    # Fingers only 0.1 deep: a hand passing the shelf, not in it.
    assert backed([wrist(0.31, 0.55, 0.45)], [hand(0.31, 0.5)]) == [0.45]


def test_a_palm_farther_than_its_height_backs_nothing() -> None:
    # 1.2 palm heights from the knuckle, farther still from the palm's wrist.
    assert backed([wrist(0.4, 0.38, 0.45)], [hand(0.4, 0.5)]) == [0.45]


def test_one_palm_backs_only_the_nearer_wrist() -> None:
    samples = [wrist(0.4, 0.48, 0.45, person=0), wrist(0.4, 0.42, 0.45, person=1)]
    assert backed(samples, [hand(0.4, 0.5)]) == [OPEN, 0.45]


def test_a_wrist_movenet_barely_reports_is_never_backed() -> None:
    assert backed([wrist(0.4, 0.55, 0.15)], [hand(0.4, 0.5)]) == [0.15]


def test_distance_is_measured_in_frame_heights() -> None:
    # 0.7 palm heights to the side in frame-width units: close on a square
    # picture, too far once the 16:9 frame's width is counted in heights.
    near = [wrist(0.47, 0.5, 0.45)]
    assert backed(near, [hand(0.4, 0.5)], aspect=1.0) == [OPEN]
    assert backed(near, [hand(0.4, 0.5)], aspect=16 / 9) == [0.45]


class Poses:
    input_size = (320, 320)

    def __init__(self, samples: list[PoseSample]) -> None:
        self.samples = samples

    def sample(self, _frame: np.ndarray, _t: float) -> list[PoseSample]:
        return list(self.samples)


class Refusing:
    model_id = "hand/sha256:test"

    def detect(self, _frame: np.ndarray, _region: Any = None) -> list[HandDetection]:
        raise PoseUnavailableError("the hand model failed")


def palm_backed(samples: list[PoseSample], detector: Any) -> PalmBackedPoseSampler:
    return PalmBackedPoseSampler(
        Poses(samples), detector, area=SHELF, region=(0.2, 0.1, 0.4, 0.8), open_visibility=OPEN
    )


def test_the_palm_detector_runs_only_when_a_wrist_is_in_doubt() -> None:
    detector = Scripted([[hand(0.4, 0.5)]])
    sure = palm_backed([wrist(0.4, 0.55, 0.9), wrist(0.1, 0.1, 0.1, person=1)], detector)
    sure.sample(FRAME, 1.0)
    assert detector.regions == []
    unsure = palm_backed([wrist(0.4, 0.55, 0.45)], detector)
    [sample] = unsure.sample(FRAME, 1.0)
    assert detector.regions == [(0.2, 0.1, 0.4, 0.8)]
    assert sample.wrist_visibility == OPEN


def test_a_palm_detector_fault_leaves_pose_as_it_was() -> None:
    [sample] = palm_backed([wrist(0.4, 0.55, 0.45)], Refusing()).sample(FRAME, 1.0)
    assert sample.wrist_visibility == 0.45


def test_a_palm_backed_wrist_opens_a_reach_an_unbacked_one_does_not() -> None:
    def stream(palm: bool) -> list[PoseSample]:
        out: list[PoseSample] = []
        for i in range(12):
            t = i * 0.2
            inside = 2 <= i <= 7
            detector = Scripted([[hand(0.4, 0.5)] if palm and inside else []])
            sample = wrist(0.4, 0.55, 0.45) if inside else wrist(0.9, 0.9, 0.45)
            out += palm_backed([replace(sample, t=t)], detector).sample(FRAME, t)
        return out

    assert segment_reaches(stream(palm=False), SHELF, POSE.reach) == []
    [reach] = segment_reaches(stream(palm=True), SHELF, POSE.reach)
    assert (reach.entry_t, reach.exit_t) == pytest.approx((0.4, 1.4))


# A product shown to the camera: the hand holding it points its knuckles at the lens.


def test_knuckles_pointing_at_the_lens_are_turned_toward_it() -> None:
    turned = HandDetection(
        score=0.9, box=(0.35, 0.45, 0.1, 0.1), wrist=(0.4, 0.55), palm=(0.4, 0.5)
    )
    side_on = HandDetection(score=0.9, box=(0.35, 0.4, 0.1, 0.1), wrist=(0.4, 0.6), palm=(0.4, 0.5))
    assert palm_turned_to_lens(turned, 1.0)
    assert not palm_turned_to_lens(side_on, 1.0)


def test_palm_length_is_measured_in_frame_heights() -> None:
    sideways = HandDetection(
        score=0.9, box=(0.35, 0.45, 0.1, 0.1), wrist=(0.35, 0.5), palm=(0.4, 0.5)
    )
    assert palm_turned_to_lens(sideways, 1.0)
    assert not palm_turned_to_lens(sideways, 16 / 9)


def test_the_hand_sampler_judges_each_palm_and_not_a_missing_hand() -> None:
    sampler = HandSampler(Scripted([[hand(0.4, 0.5)], []]))
    [seen] = sampler.sample(FRAME, 1.0)
    [missing] = sampler.sample(FRAME, 1.2)
    assert seen.toward_lens is True
    assert missing.toward_lens is None


# Across the room, a person squarely facing the camera is showing, waving or
# leaving, not reaching into the storage it looks at.


def facing_wrist(visibility: float, span: float | None, person: int = 0) -> PoseSample:
    return replace(wrist(0.4, 0.55, visibility, person), shoulder_span=span, body_scale=0.5)


def test_an_unsure_wrist_of_a_person_facing_the_camera_is_not_backed() -> None:
    assert backed([facing_wrist(0.45, 0.2)], [hand(0.4, 0.5)]) == [0.45]


def test_an_unsure_wrist_of_a_person_turned_away_is_backed() -> None:
    assert backed([facing_wrist(0.45, -0.1)], [hand(0.4, 0.5)]) == [OPEN]


def test_facing_exactly_at_the_limit_is_still_backed() -> None:
    assert backed([facing_wrist(0.45, 0.15)], [hand(0.4, 0.5)]) == [OPEN]


def test_without_shoulders_backing_is_unchanged() -> None:
    assert backed([facing_wrist(0.45, None)], [hand(0.4, 0.5)]) == [OPEN]


def test_a_confident_facing_wrist_is_untouched_and_still_uses_its_palm() -> None:
    confident = facing_wrist(0.9, 0.2, person=0)
    unsure = replace(wrist(0.4, 0.45, 0.45, person=1), shoulder_span=-0.1, body_scale=0.5)
    assert backed([confident, unsure], [hand(0.4, 0.5)]) == [0.9, 0.45]


def test_the_rule_versions_are_pinned() -> None:
    assert TOWARD_LENS_RULE == "toward-lens-v1"
    assert PALM_BACKING_RULE == "palm-backed-wrists-v2"


@pytest.mark.parametrize("failure", ["run", "missing", "reshape"])
def test_broken_model_execution_and_outputs_have_a_distinct_fault(failure, monkeypatch) -> None:
    session = one_palm(0)
    if failure == "run":

        def broken(*_args):
            raise RuntimeError("private backend detail")

        monkeypatch.setattr(session, "run", broken)
    elif failure == "missing":
        session.outputs = []
    else:
        session.outputs = [np.zeros(3), np.zeros(3)]
    model = PalmDetectorModel(session, "hand/test")
    with pytest.raises(PalmDetectorRunError):
        model.detect(np.zeros((192, 192, 3), dtype=np.uint8))


def test_unusable_camera_frame_is_not_a_shared_model_fault() -> None:
    model = PalmDetectorModel(one_palm(0), "hand/test")
    with pytest.raises(PoseUnavailableError) as raised:
        model.detect(np.zeros((192, 192), dtype=np.uint8))
    assert not isinstance(raised.value, PalmDetectorRunError)


@pytest.mark.parametrize(
    "field,value",
    [
        ("radius", 0),
        ("still_s", float("inf")),
        ("min_samples", 0),
        ("min_samples", 1.5),
        ("forget_s", -1),
        ("box_ratio", 0.9),
    ],
)
def test_static_palm_configuration_refuses_invalid_limits(field: str, value: float) -> None:
    from procuremate_agent.inference.hands import StaticPalmConfig

    with pytest.raises(ValueError):
        StaticPalmConfig(**{field: value})


def test_a_still_palm_retires_once_without_a_missing_sample() -> None:
    sampler = HandSampler(Scripted([[hand(0.5, 0.5)]] * 151))
    for index in range(100):
        assert sampler.sample(FRAME, index / 5)[0].person == 0
        assert sampler.take_static_arms() == set()
    assert sampler.sample(FRAME, 20) == []
    assert sampler.take_static_arms() == {0}
    assert sampler.take_static_arms() == set()
    for index in range(101, 151):
        assert sampler.sample(FRAME, index / 5) == []
        assert sampler.take_static_arms() == set()


def test_two_still_spots_leave_a_slot_for_a_real_hand() -> None:
    spots = [hand(0.2, 0.5), hand(0.7, 0.5)]
    sampler = HandSampler(Scripted([spots] * 101 + [spots + [hand(0.45, 0.4)]]))
    for index in range(101):
        sampler.sample(FRAME, index / 5)
    assert sampler.take_static_arms() == {0, 1}
    [moving] = sampler.sample(FRAME, 20.2)
    assert moving.wrist == fingers(hand(0.45, 0.4))
    assert moving.person == 2


def test_a_hand_that_moves_after_fifteen_seconds_is_not_retired() -> None:
    sampler = HandSampler(Scripted([[hand(0.5, 0.5)]] * 76 + [[hand(0.6, 0.5)]] * 75))
    for index in range(151):
        assert len(sampler.sample(FRAME, index / 5)) == 1
        assert sampler.take_static_arms() == set()


def test_a_still_spot_expires_from_its_last_matching_detection() -> None:
    sampler = HandSampler(Scripted([[hand(0.5, 0.5)]] * 103))
    for index in range(101):
        sampler.sample(FRAME, index / 5)
    assert sampler.sample(FRAME, 79) == []
    [returned] = sampler.sample(FRAME, 139.1)
    assert returned.person == 2


def test_a_larger_real_hand_is_not_hidden_by_a_still_spot() -> None:
    sampler = HandSampler(Scripted([[hand(0.5, 0.5)]] * 101 + [[hand(0.5, 0.5, size=0.3)]]))
    for index in range(101):
        sampler.sample(FRAME, index / 5)
    [nearby] = sampler.sample(FRAME, 20.2)
    assert nearby.wrist == fingers(hand(0.5, 0.5, size=0.3))


def test_stillness_needs_enough_samples_and_can_be_disabled() -> None:
    sampler = HandSampler(Scripted([[hand(0.5, 0.5)]] * 2))
    assert sampler.sample(FRAME, 0)
    assert sampler.sample(FRAME, 20)
    assert sampler.take_static_arms() == set()
    disabled = HandSampler(Scripted([[hand(0.5, 0.5)]] * 151), static=None)
    for index in range(151):
        assert disabled.sample(FRAME, index / 5)
    assert disabled.take_static_arms() == set()
