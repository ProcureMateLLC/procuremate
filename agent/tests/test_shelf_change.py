"""The shelf-change trigger: the watched area moved, then settled different."""

from __future__ import annotations

import numpy as np
import pytest

from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.shelf_change import (
    ShelfChange,
    ShelfChangeConfig,
    ShelfChangeDetector,
    ShelfOnset,
    ShelfSettled,
    area_map,
)

STEP = 0.2  # 5 Hz


def _shelf(seed: int = 1) -> np.ndarray:
    rng = np.random.default_rng(seed)
    return rng.integers(40, 200, (36, 64)).astype(np.float32)


def _with_product_gone(shelf: np.ndarray) -> np.ndarray:
    changed = shelf.copy()
    changed[10:18, 20:28] = 230.0  # one product-sized patch now shows the back wall
    return changed


def _run(detector: ShelfChangeDetector, maps: list[np.ndarray], start: float = 0.0) -> list[object]:
    events = []
    for index, current in enumerate(maps):
        event = detector.observe(current, start + index * STEP)
        if event is not None:
            events.append(event)
    return events


def _action(before: np.ndarray, after: np.ndarray, *, moving: int = 10, still: int = 8):
    """A still shelf, an arm moving in it, then the shelf still again."""
    rng = np.random.default_rng(7)
    arm = [before + rng.normal(0, 60, before.shape).astype(np.float32) for _ in range(moving)]
    return [before] * 5 + arm + [after] * still


def test_a_still_shelf_reports_nothing() -> None:
    assert _run(ShelfChangeDetector(), [_shelf()] * 30) == []


def test_a_product_taken_is_a_shelf_change_from_first_to_last_motion() -> None:
    before = _shelf()
    events = _run(ShelfChangeDetector(), _action(before, _with_product_gone(before)))
    onset, change = events
    assert isinstance(onset, ShelfOnset) and onset.t == pytest.approx(5 * STEP)
    assert isinstance(change, ShelfChange)
    assert change.entry_t == pytest.approx(5 * STEP)
    # The last motion is the step from the arm's last frame to the settled shelf.
    assert change.exit_t == pytest.approx(15 * STEP)
    assert 0.008 <= change.share <= 0.45


def test_an_arm_that_took_nothing_changes_nothing() -> None:
    before = _shelf()
    events = _run(ShelfChangeDetector(), _action(before, before))
    assert isinstance(events[-1], ShelfSettled) and events[-1].reason == "unchanged"


def test_a_brightness_shift_alone_is_no_change() -> None:
    before = _shelf()
    events = _run(ShelfChangeDetector(), _action(before, before + 35.0))
    assert isinstance(events[-1], ShelfSettled) and events[-1].reason == "unchanged"


def test_a_changed_whole_scene_is_not_a_product() -> None:
    before = _shelf()
    events = _run(ShelfChangeDetector(), _action(before, _shelf(seed=2)))
    assert isinstance(events[-1], ShelfSettled) and events[-1].reason == "whole_scene"


def test_a_flicker_is_too_brief() -> None:
    before = _shelf()
    events = _run(ShelfChangeDetector(), _action(before, _with_product_gone(before), moving=1))
    assert isinstance(events[-1], ShelfSettled) and events[-1].reason == "brief"


def test_changes_are_rate_limited() -> None:
    detector = ShelfChangeDetector()
    first = _shelf()
    second = _with_product_gone(first)
    third = second.copy()
    third[20:28, 40:48] = 10.0
    events = _run(detector, _action(first, second) + _action(second, third))
    kinds = [type(event).__name__ for event in events]
    assert kinds == ["ShelfOnset", "ShelfChange", "ShelfOnset", "ShelfSettled"]
    assert events[-1].reason == "too_soon"  # type: ignore[attr-defined]


def test_the_hourly_cap_holds() -> None:
    detector = ShelfChangeDetector(ShelfChangeConfig(min_gap_s=0.5, hourly_cap=1))
    first = _shelf()
    second = _with_product_gone(first)
    third = second.copy()
    third[20:28, 40:48] = 10.0
    events = _run(detector, _action(first, second) + _action(second, third))
    assert events[-1].reason == "hourly_cap"  # type: ignore[attr-defined]


def test_reset_forgets_the_shelf() -> None:
    detector = ShelfChangeDetector()
    before = _shelf()
    _run(detector, [before] * 3)
    detector.reset()
    assert not detector.moving
    # The first map after a reset is the new settled shelf, never compared with the old.
    assert detector.observe(_with_product_gone(before), 10.0) is None


def test_the_area_map_is_small_grey_and_shaped_like_the_area() -> None:
    frame = np.zeros((1296, 2304, 3), np.uint8)
    area = NormalizedBox(0.3607, 0.4303, 0.2291, 0.3159)
    mapped = area_map(frame, area, 64)
    assert mapped is not None and mapped.shape[1] == 64
    assert mapped.shape[0] == round(64 * 409 / 528)
    assert area_map(frame, NormalizedBox(0.5, 0.5, 0.0001, 0.0001), 64) is None


def test_the_setting_is_part_of_the_policy_tag() -> None:
    assert ShelfChangeConfig().tag != ShelfChangeConfig(min_change_share=0.02).tag
    assert ShelfChangeConfig().tag.endswith("-v1")


@pytest.mark.parametrize(
    "change",
    [
        {"map_width": 4},
        {"motion_share": 0},
        {"min_change_share": 0.5},
        {"max_motion_s": 0.1},
        {"hourly_cap": 0},
    ],
)
def test_the_setting_refuses_values_that_cannot_work(change: dict[str, float]) -> None:
    with pytest.raises(ValueError):
        ShelfChangeConfig(**change)  # type: ignore[arg-type]
