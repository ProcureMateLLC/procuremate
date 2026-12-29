from __future__ import annotations

import numpy as np
import pytest

from scripts.historical_trigger import MoveNetPoseSampler, PosePerson, PoseTracker


def person(center_x: float, center_y: float, score: float = 0.9) -> PosePerson:
    return PosePerson(
        score=score,
        box=(center_x - 0.1, center_y - 0.2, 0.2, 0.4),
        keypoints=tuple((center_x, center_y, 0.9) for _ in range(17)),
    )


def test_tracker_keeps_people_stable_when_model_rows_swap() -> None:
    tracker = PoseTracker(max_distance=0.3)
    first = tracker.assign([person(0.2, 0.5), person(0.8, 0.5)], 0.0)
    second = tracker.assign([person(0.78, 0.5), person(0.22, 0.5)], 0.1)

    first_by_side = {
        "left" if pose and pose.center[0] < 0.5 else "right": track for track, pose in first
    }
    second_by_side = {
        "left" if pose and pose.center[0] < 0.5 else "right": track for track, pose in second
    }
    assert first_by_side == second_by_side


def test_tracker_emits_missing_samples_so_an_open_reach_can_close() -> None:
    tracker = PoseTracker(max_age_s=1.0)
    sampler_output = tracker.assign([person(0.5, 0.5)], 0.0)
    assert sampler_output[0][1] is not None
    missing = tracker.assign([], 0.2)
    assert missing == [(1, None)]


def test_a_person_who_leaves_closes_their_reach_at_a_low_frame_rate() -> None:
    # A reach closes after four inactive samples. The runtime measures 2.5-4 fps,
    # so a one-second memory reported only two or three before forgetting the
    # person, and a take-and-walk-away never closed: 3 real reaches on the test
    # fridge footage were silently dropped at 2.5 fps.
    tracker = PoseTracker(max_age_s=1.0)
    tracker.assign([person(0.5, 0.5)], 0.0)
    reported = [tracker.assign([], stamp) for stamp in (0.4, 0.8, 1.2, 1.6)]
    assert reported == [[(1, None)]] * 4
    assert tracker.assign([], 2.0) == []


def test_a_person_who_returns_before_their_reach_closes_continues_it() -> None:
    # Two missed frames at 2.5 fps (leaning into a fridge) must not split one
    # reach into two reports: the returning person keeps their track.
    tracker = PoseTracker(max_age_s=1.0)
    tracker.assign([person(0.5, 0.5)], 0.0)
    tracker.assign([], 0.4)
    tracker.assign([], 0.8)
    returned = tracker.assign([person(0.52, 0.5)], 1.2)
    assert [track for track, found in returned] == [1]


class Stub:
    input_size = (320, 320)

    def __init__(self, people: list[PosePerson]) -> None:
        self.people = people

    def infer(self, _frame: np.ndarray) -> list[PosePerson]:
        return list(self.people)


def test_each_arm_sample_carries_its_persons_shoulder_span() -> None:
    keypoints = [(0.5, 0.5, 0.9)] * 17
    keypoints[5], keypoints[6] = (0.6, 0.3, 0.9), (0.45, 0.3, 0.9)
    facing = PosePerson(score=0.9, box=(0.4, 0.2, 0.3, 0.6), keypoints=tuple(keypoints))
    model = Stub([facing])
    sampler = MoveNetPoseSampler(model)  # type: ignore[arg-type]
    frame = np.zeros((90, 160, 3), dtype=np.uint8)
    assert [s.shoulder_span for s in sampler.sample(frame, 1.0)] == pytest.approx([0.15, 0.15])
    model.people = []
    assert [s.shoulder_span for s in sampler.sample(frame, 1.2)] == [None, None]
