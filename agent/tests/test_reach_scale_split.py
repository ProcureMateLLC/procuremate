"""The palm-scale withdrawal cut: a hand out toward the lens and back in is two reaches."""

from __future__ import annotations

from dataclasses import replace

import pytest

from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.reach import PoseSample, ReachConfig, segment_reaches
from procuremate_agent.inference.trigger import HANDS

# A close mount: shelves against the picture's left, top and bottom edges, so the
# right edge is the only way in and depth is (0.5 - x) / 0.5.
AREA = NormalizedBox(0.0, 0.0, 0.5, 0.9)


def run(*phases: tuple[int, float, float]) -> list[PoseSample]:
    """(samples, finger x, scale) phases at 5 fps, then the hand gone long enough to close."""
    samples: list[PoseSample] = []
    t = 0.0
    for count, x, scale in phases:
        for _ in range(count):
            samples.append(
                PoseSample(t=t, person=0, wrist=(x, 0.4), wrist_visibility=0.95, body_scale=scale)
            )
            t += 0.2
    for _ in range(6):
        samples.append(PoseSample(t=t, person=0, wrist=None, wrist_visibility=0.0))
        t += 0.2
    return samples


def test_a_hand_out_in_front_of_the_shelf_and_back_in_is_two_reaches() -> None:
    # Put-back deep at shelf scale, out toward the lens (still inside the area in
    # the picture, never shallow enough for a depth cut), back in for a take.
    samples = run((12, 0.33, 1.0), (10, 0.43, 2.5), (8, 0.25, 1.2))
    assert len(segment_reaches(samples, AREA, HANDS.reach)) == 2
    off = replace(HANDS.reach, split_scale_ratio=0.0)
    assert len(segment_reaches(samples, AREA, off)) == 1


def test_a_brief_swell_of_the_palm_does_not_cut() -> None:
    samples = run((12, 0.33, 1.0), (3, 0.43, 2.5), (8, 0.25, 1.2))
    assert len(segment_reaches(samples, AREA, HANDS.reach)) == 1


def test_a_hand_coming_in_from_near_the_lens_is_one_reach() -> None:
    samples = run((6, 0.45, 3.0), (10, 0.25, 1.0))
    assert len(segment_reaches(samples, AREA, HANDS.reach)) == 1


def test_showing_the_product_after_a_take_without_going_back_in_is_one_reach() -> None:
    samples = run((10, 0.3, 1.0), (12, 0.4, 2.6))
    assert len(segment_reaches(samples, AREA, HANDS.reach)) == 1


def test_a_shallow_first_piece_gives_no_scale_cut() -> None:
    # Never 0.2 deep at shelf scale before coming out: nothing to separate.
    samples = run((6, 0.45, 1.0), (6, 0.45, 2.5), (8, 0.25, 1.0))
    assert len(segment_reaches(samples, AREA, HANDS.reach)) == 1


def test_one_undersized_palm_box_does_not_cut_a_steady_reach() -> None:
    # One palm box less than half the size of the rest opens the reach. Taken for
    # the shelf scale, it would put every later sample in front of the shelf, and
    # the next box only a little smaller would cut one reach in two.
    samples = run((1, 0.3, 0.45), (8, 0.3, 1.0), (1, 0.3, 0.85), (8, 0.3, 1.0))
    assert len(segment_reaches(samples, AREA, HANDS.reach)) == 1


@pytest.mark.parametrize(
    "settings",
    [
        {"split_scale_ratio": -1.0},
        {"split_scale_ratio": float("nan")},
        {"split_scale_ratio": float("inf")},
        {"split_scale_samples": 0},
    ],
)
def test_the_scale_cut_settings_are_checked(settings: dict[str, float]) -> None:
    with pytest.raises(ValueError):
        ReachConfig(**settings)  # type: ignore[arg-type]
