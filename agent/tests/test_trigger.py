from __future__ import annotations

import pytest

from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.trigger import HANDS, hand_search_region
from scripts.historical_trigger import POSE, choose_trigger


def test_a_cabinet_seen_from_across_the_room_is_watched_by_pose() -> None:
    # the test bathroom cabinet from the doorway: ~9% of the picture, and the
    # person using it is in view from the waist up.
    assert choose_trigger(NormalizedBox(0.3, 0.33, 0.23, 0.36)) is POSE


def test_a_fridge_seen_from_across_the_kitchen_is_watched_by_pose() -> None:
    # Large storage, but the person using it is in view from the waist up.
    assert choose_trigger(NormalizedBox(0.33, 0.05, 0.33, 0.83)) is POSE


def test_a_cabinet_that_fills_the_picture_is_watched_by_hands() -> None:
    # The 2026-09-26 close mount: the shelves fill half the picture, so the person
    # at them can only ever be a head, a shoulder and an arm.
    assert choose_trigger(NormalizedBox(0.0, 0.0, 0.51, 0.93)) is HANDS


def test_the_hand_trigger_ignores_brief_and_shallow_visits() -> None:
    # Measured on the labelled clips: a hand passing the shelf edge or held up
    # to the lens is shallow or brief; a reach for stock is neither.
    assert HANDS.reach.min_peak_depth > POSE.reach.min_peak_depth
    assert HANDS.reach.min_duration_s > POSE.reach.min_duration_s


def test_only_the_hand_trigger_measures_depth_from_the_ways_in() -> None:
    # Pose cameras keep the reach rules their thresholds were calibrated on.
    assert POSE.reach.picture_edge_margin == 0.0
    assert HANDS.reach.picture_edge_margin > 0.0


def test_hands_are_searched_around_the_watched_area_within_the_picture() -> None:
    assert hand_search_region(NormalizedBox(0.3, 0.3, 0.2, 0.4)) == pytest.approx(
        (0.2, 0.1, 0.4, 0.8)
    )
    assert hand_search_region(NormalizedBox(0.0, 0.0, 0.6, 0.9)) == pytest.approx(
        (0.0, 0.0, 0.9, 1.0)
    )
