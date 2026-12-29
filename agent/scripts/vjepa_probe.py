"""The small trained classifiers V-JEPA's evaluations share.

V-JEPA turns a clip into a feature vector and answers nothing by itself, so each
evaluation trains a classifier on labelled clips: possible concealment
(``vjepa_concealment.py``) and removed vs added (``vjepa_direction.py``). This
holds the math they share, pure numpy and deterministic: standardising by the
training set, and L2-regularised logistic heads, binary and multi-class, with a
step size that cannot overshoot.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

import numpy as np
import numpy.typing as npt

Vector = npt.NDArray[np.float64]
Matrix = npt.NDArray[np.float64]

#: L2 penalty on every head's weights (never the bias).
L2 = 0.1
STEPS = 2000


def design(x: Matrix) -> Matrix:
    """``x`` with a bias column of ones appended."""
    return np.hstack([x, np.ones((x.shape[0], 1))])


def sigmoid(z: Vector) -> Vector:
    return np.asarray(1.0 / (1.0 + np.exp(-np.clip(z, -500.0, 500.0))), dtype=np.float64)


def softmax(z: Matrix) -> Matrix:
    shifted = np.exp(z - z.max(axis=1, keepdims=True))
    return np.asarray(shifted / shifted.sum(axis=1, keepdims=True), dtype=np.float64)


def _rate(x: Matrix, curvature: float) -> float:
    """A step that cannot overshoot: one over the loss's largest curvature."""
    spectral = float(np.asarray(np.linalg.norm(x, 2) ** 2 / x.shape[0], dtype=np.float64))
    return 1.0 / (curvature * spectral + L2)


def _penalty(width: int) -> Vector:
    penalty = np.ones(width)
    penalty[-1] = 0.0
    return penalty


def fit_binary(x: Matrix, y: Vector) -> Vector:
    weights = np.zeros(x.shape[1])
    rate, penalty = _rate(x, 0.25), _penalty(x.shape[1])
    for _ in range(STEPS):
        gradient = x.T @ (sigmoid(x @ weights) - y) / len(y) + L2 * penalty * weights
        weights = weights - rate * gradient
    return np.asarray(weights, dtype=np.float64)


def fit_softmax(x: Matrix, classes: npt.NDArray[np.int64], count: int) -> Matrix:
    weights = np.zeros((count, x.shape[1]))
    rate, penalty = _rate(x, 0.5), _penalty(x.shape[1])
    onehot = np.eye(count)[classes]
    for _ in range(STEPS):
        gradient = (softmax(x @ weights.T) - onehot).T @ x / len(x) + L2 * penalty * weights
        weights = weights - rate * gradient
    return np.asarray(weights, dtype=np.float64)


@dataclass(frozen=True)
class Standardiser:
    """The training set's mean and spread; a constant feature keeps a spread of 1."""

    mean: Vector
    scale: Vector

    def design(self, x: Matrix) -> Matrix:
        return design((np.asarray(x, dtype=np.float64) - self.mean) / self.scale)


def standardiser(x: Matrix) -> Standardiser:
    mean = np.asarray(x.mean(axis=0), dtype=np.float64)
    scale = np.asarray(x.std(axis=0), dtype=np.float64)
    scale[scale == 0] = 1.0
    return Standardiser(mean, scale)


def stack(features: Sequence[Vector]) -> Matrix:
    """The feature vectors as rows, or ``ValueError`` when they differ in length."""
    if len({np.asarray(vector).shape for vector in features}) != 1:
        raise ValueError("training feature vectors differ in length")
    return np.vstack(features).astype(np.float64)


@dataclass(frozen=True)
class ClassProbe:
    standardiser: Standardiser
    #: The classes training saw, sorted.
    classes: tuple[str, ...]
    #: One row per class, the bias last.
    weights: Matrix


def fit_classes(features: Sequence[Vector], labels: Sequence[str]) -> ClassProbe:
    """A softmax classifier over the labels training saw, deterministic."""
    if len(features) != len(labels):
        raise ValueError("training needs one label per feature vector")
    classes = tuple(sorted(set(labels)))
    if len(classes) < 2:
        raise ValueError(
            f"training needs at least two classes; it has {', '.join(classes) or 'none'}"
        )
    x = stack(features)
    scaler = standardiser(x)
    index = np.array([classes.index(label) for label in labels], dtype=np.int64)
    return ClassProbe(scaler, classes, fit_softmax(scaler.design(x), index, len(classes)))


def class_probabilities(probe: ClassProbe, features: Vector) -> dict[str, float]:
    """Each class's probability for one feature vector; they sum to 1."""
    row = probe.standardiser.design(np.asarray(features, dtype=np.float64)[None, :])
    values = softmax(row @ probe.weights.T)[0]
    return {name: float(value) for name, value in zip(probe.classes, values, strict=True)}
