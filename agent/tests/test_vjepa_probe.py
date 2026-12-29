"""The classifier math V-JEPA's evaluations share."""

from __future__ import annotations

import numpy as np
import pytest

from scripts.vjepa_probe import class_probabilities, fit_classes


def _cluster(center: list[float], count: int, seed: int) -> list[np.ndarray]:
    rng = np.random.default_rng(seed)
    return [np.asarray(center) + rng.normal(0.0, 0.3, len(center)) for _ in range(count)]


def test_three_classes_are_separated_deterministically() -> None:
    features = (
        _cluster([3.0, 0.0, 0.0], 8, 1)
        + _cluster([0.0, 3.0, 0.0], 8, 2)
        + _cluster([0.0, 0.0, 3.0], 8, 3)
    )
    labels = ["removed"] * 8 + ["added"] * 8 + ["nothing"] * 8
    probe = fit_classes(features, labels)
    assert probe.classes == ("added", "nothing", "removed")
    removed = class_probabilities(probe, np.array([3.0, 0.0, 0.0]))
    assert max(removed, key=lambda name: removed[name]) == "removed"
    assert abs(sum(removed.values()) - 1.0) < 1e-9
    assert np.array_equal(probe.weights, fit_classes(features, labels).weights)


def test_a_constant_feature_does_not_break_the_probe() -> None:
    probe = fit_classes([np.array([1.0, 5.0]), np.array([-1.0, 5.0])], ["removed", "added"])
    assert np.isfinite(probe.weights).all()
    assert class_probabilities(probe, np.array([1.0, 5.0]))["removed"] > 0.5


def test_training_needs_two_classes_and_matching_inputs() -> None:
    with pytest.raises(ValueError, match="at least two classes"):
        fit_classes([np.ones(2), np.zeros(2)], ["removed", "removed"])
    with pytest.raises(ValueError, match="differ in length"):
        fit_classes([np.ones(2), np.ones(3)], ["removed", "added"])
    with pytest.raises(ValueError, match="one label per feature vector"):
        fit_classes([np.ones(2)], ["removed", "added"])
