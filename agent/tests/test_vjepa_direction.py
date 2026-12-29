"""V-JEPA on removed vs added, the pure half: clip classes, route answers, folds."""

from __future__ import annotations

import pytest

from procuremate_agent.inference.clip import ClipMovement
from procuremate_agent.inference.semantic_observation import ObservedProduct
from scripts.evaluate_event_detection import LABEL_SLACK_S
from scripts.event_labels import LabelledEvent
from scripts.vjepa_direction import (
    ANSWER_FLOOR,
    CLASSES,
    PLACEHOLDER_PRODUCT,
    SLACK_S,
    answer,
    clip_class,
    day_of,
    folds,
)


def _event(kind: str, start: float, contact: float, end: float) -> LabelledEvent:
    return LabelledEvent(kind, start, contact, end, "a bottle", (0.4, 0.4, 0.1, 0.1), None, None)


@pytest.mark.parametrize(
    ("kind", "expected"),
    [
        ("take", "removed"),
        ("putback", "added"),
        ("touch_no_change", "nothing"),
        ("rearrange", "nothing"),
        ("unclear", None),
    ],
)
def test_each_label_kind_has_its_class(kind: str, expected: str | None) -> None:
    assert clip_class((2.0, 4.0), [_event(kind, 2.5, 3.0, 3.5)]) == expected


def test_a_reach_over_no_event_is_nothing() -> None:
    assert clip_class((2.0, 4.0), []) == "nothing"
    assert clip_class((2.0, 4.0), [_event("take", 8.0, 9.0, 10.0)]) == "nothing"


def test_the_event_the_reach_overlaps_most_wins() -> None:
    events = [_event("take", 1.5, 1.8, 2.2), _event("putback", 3.0, 4.0, 5.5)]
    assert clip_class((2.0, 6.0), events) == "added"


def test_the_slack_is_the_scorers() -> None:
    assert SLACK_S == LABEL_SLACK_S
    assert clip_class((2.0, 4.0), [_event("take", 0.5, 1.0, 1.6)]) == "removed"


def test_a_confident_direction_is_a_change_with_the_stand_in_product() -> None:
    [movement] = answer({"removed": 0.7, "added": 0.2, "nothing": 0.1}, (1.0, 3.0))
    assert movement == {"seconds": 2.0, "direction": "removed", "product": PLACEHOLDER_PRODUCT}
    ClipMovement.model_validate(movement)


def test_nothing_is_no_movement_and_doubt_is_a_question() -> None:
    assert answer({"removed": 0.1, "added": 0.1, "nothing": 0.8}, (1.0, 3.0)) == []
    [question] = answer({"removed": 0.45, "added": 0.35, "nothing": 0.2}, (1.0, 3.0))
    assert question == {"seconds": 2.0, "direction": "uncertain", "product": None}
    ClipMovement.model_validate(question)
    assert ANSWER_FLOOR == 0.5 and CLASSES == ("removed", "added", "nothing")


def test_the_stand_in_product_is_a_readable_product() -> None:
    product = ObservedProduct.model_validate(PLACEHOLDER_PRODUCT)
    assert product.identity_readable and product.quantity == 1


def test_days_and_folds() -> None:
    assert day_of("2026-09-23.10-00-00") == "2026-09-23"
    with pytest.raises(ValueError, match="starts with its day"):
        day_of("camera-1")
    assert folds(["2026-09-26", "2026-09-23", "2026-09-26"]) == [
        ("2026-09-23", ("2026-09-26",)),
        ("2026-09-26", ("2026-09-23",)),
    ]
    with pytest.raises(ValueError, match="at least two days"):
        folds(["2026-09-23"])
