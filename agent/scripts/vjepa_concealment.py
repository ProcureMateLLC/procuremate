"""V-JEPA 2 as a second possible-concealment reader (PM-620): the pure half.

V-JEPA turns a clip into one feature vector and answers nothing by itself, so a
small classifier trained on labelled sessions makes the call. This module holds
what can be judged without the model: the frames it is given, the training
examples, the two logistic heads, the fixed thresholds that turn a probability
into the same ``Reading`` Gemini returns, and the feature cache record.
``evaluate_vjepa_concealment.py`` runs the model. Nothing here runs in the
Helper or the web app.
"""

from __future__ import annotations

import math
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from typing import Any, TypeGuard

import numpy as np

from scripts.concealment import BEHAVIOURS, ConcealmentLabels, Destination, Reading
from scripts.vjepa_probe import (
    Matrix,
    Vector,
    design,
    fit_binary,
    fit_softmax,
    sigmoid,
    stack,
    standardiser,
)

MODEL_ID = "facebook/vjepa2-vitl-fpc64-256"
#: The model's Hugging Face commit; a new one invalidates every cached feature.
VJEPA_REVISION = "b3c1679b7c34d3255ef3547f27c7b226aefab26f"
#: Frames V-JEPA is given per window, spread over the frames Gemini is sent.
FRAMES = 16
#: Each frame is letterboxed to this square, the model's own input size, so V-JEPA
#: sees the whole frame Gemini sees (its processor would centre-crop the sides away).
#: A new size needs a new ``FEATURE_FORMAT``.
INPUT_SIZE = 256
#: A probability at or above this is a possible concealment...
FLAG_AT = 0.65
#: ...below this, no concealment, and in between cannot tell. Fixed in advance,
#: never tuned on a test session.
CLEAR_BELOW = 0.35
#: v2: whole frames, letterboxed; v1 features saw only the processor's centre crop.
FEATURE_FORMAT = "vjepa-features-v2"


def spread[T](frames: Sequence[T], count: int = FRAMES) -> list[T]:
    """Exactly ``count`` frames, evenly spread, the first and last kept; a short
    window repeats frames rather than giving V-JEPA fewer."""
    if not frames:
        raise ValueError("a window with no frames cannot be spread")
    if count < 2:
        raise ValueError("V-JEPA needs at least two frames")
    last = len(frames) - 1
    return [frames[round(index * last / (count - 1))] for index in range(count)]


# --- Training examples ----------------------------------------------------------


@dataclass(frozen=True)
class Example:
    features: Vector
    positive: bool
    destination: Destination | None


def examples_for(labels: ConcealmentLabels, features: Sequence[Vector | None]) -> list[Example]:
    """One training example per labelled action, from its reader window's features.

    ``features`` lines up with ``labels.actions`` (one reader window each); a
    window that could not be read is ``None`` and gives no example.
    """
    if len(features) != len(labels.actions):
        raise ValueError(
            f"{labels.clip}: {len(features)} feature vectors for {len(labels.actions)} actions"
        )
    examples: list[Example] = []
    for action, vector in zip(labels.actions, features, strict=True):
        if vector is None:
            continue
        behaviour = BEHAVIOURS[action.code]
        examples.append(Example(vector, behaviour.positive, behaviour.destination))
    return examples


def sessions_of(clips: Iterable[ConcealmentLabels]) -> dict[str, list[ConcealmentLabels]]:
    """The labelled recordings by session. V-JEPA splits by session, so every line needs one."""
    sessions: dict[str, list[ConcealmentLabels]] = {}
    for labels in clips:
        if labels.session is None:
            raise ValueError(f"{labels.clip}: V-JEPA needs a session on every label line")
        sessions.setdefault(labels.session, []).append(labels)
    return sessions


def check_split(train: Sequence[str], test: Sequence[str], labelled: Iterable[str]) -> None:
    """``ValueError`` unless training and test sessions are named, labelled and disjoint."""
    if not train or not test:
        raise ValueError("name at least one training session and one test session")
    unknown = sorted((set(train) | set(test)) - set(labelled))
    if unknown:
        raise ValueError(f"no labelled recordings for session {', '.join(unknown)}")
    both = sorted(set(train) & set(test))
    if both:
        raise ValueError(
            f"session {', '.join(both)} is in training and test: a session is never "
            "scored by a classifier trained on it"
        )


# --- The classifier -------------------------------------------------------------


@dataclass(frozen=True)
class Probe:
    mean: Vector
    scale: Vector
    #: Concealment weights over the standardised features, the bias last.
    concealment: Vector
    #: The destinations training saw, in sorted order.
    destinations: tuple[Destination, ...]
    #: One row per destination, the bias last; ``None`` when training saw only one.
    destination_weights: Matrix | None


def fit_probe(examples: Sequence[Example]) -> Probe:
    """Both heads, trained deterministically on standardised features."""
    positives = sum(example.positive for example in examples)
    if positives == 0 or positives == len(examples):
        raise ValueError(
            "training needs concealments and ordinary actions; it has "
            f"{positives} concealment windows of {len(examples)}"
        )
    x = stack([example.features for example in examples])
    scaler = standardiser(x)
    design_ = scaler.design(x)
    labels = np.array([example.positive for example in examples], dtype=np.float64)
    concealment = fit_binary(design_, labels)
    destinations = tuple(
        sorted({e.destination for e in examples if e.positive and e.destination is not None})
    )
    weights: Matrix | None = None
    if len(destinations) > 1:
        rows = [index for index, example in enumerate(examples) if example.positive]
        classes = np.array(
            [destinations.index(examples[index].destination) for index in rows], dtype=np.int64
        )
        weights = fit_softmax(design_[rows], classes, len(destinations))
    return Probe(scaler.mean, scaler.scale, concealment, destinations, weights)


def predict(probe: Probe, features: Vector) -> tuple[float, Destination]:
    """The concealment probability and the most likely destination."""
    row = design(((np.asarray(features, dtype=np.float64) - probe.mean) / probe.scale)[None, :])
    probability = float(sigmoid(row @ probe.concealment)[0])
    if probe.destination_weights is None:
        return probability, probe.destinations[0]
    choice = int(np.argmax(row @ probe.destination_weights.T, axis=1)[0])
    return probability, probe.destinations[choice]


def as_reading(probability: float, destination: Destination) -> Reading:
    """The probability as Gemini's three answers, at the fixed thresholds."""
    said = f"V-JEPA probe: concealment probability {probability:.2f}."
    if probability >= FLAG_AT:
        return Reading("possible_concealment", destination, None, said)
    if probability < CLEAR_BELOW:
        return Reading("no_concealment", None, None, said)
    return Reading("cannot_tell", None, None, said)


# --- The feature cache ----------------------------------------------------------


@dataclass(frozen=True)
class CachedFeatures:
    features: Vector
    elapsed_s: float


def feature_record(
    frames_sha256: Sequence[str], features: Vector, elapsed_s: float
) -> dict[str, Any]:
    """One window's features as cached, bound to its frames and the model revision."""
    return {
        "format": FEATURE_FORMAT,
        "model_id": MODEL_ID,
        "revision": VJEPA_REVISION,
        "frames": FRAMES,
        "frames_sha256": list(frames_sha256),
        "features": [float(value) for value in features],
        "elapsed_s": elapsed_s,
    }


def _finite(value: object) -> TypeGuard[int | float]:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def parse_feature_record(raw: object, frames_sha256: Sequence[str]) -> CachedFeatures | None:
    """The cached features, or ``None`` when they came from other frames or another
    model, or the record is broken: the window is then extracted again."""
    if not isinstance(raw, dict):
        return None
    if (
        raw.get("format") != FEATURE_FORMAT
        or raw.get("model_id") != MODEL_ID
        or raw.get("revision") != VJEPA_REVISION
        or raw.get("frames") != FRAMES
        or raw.get("frames_sha256") != list(frames_sha256)
    ):
        return None
    values, elapsed = raw.get("features"), raw.get("elapsed_s")
    if not isinstance(values, list) or not values or not all(_finite(v) for v in values):
        return None
    if not _finite(elapsed) or float(elapsed) < 0:
        return None
    return CachedFeatures(np.array(values, dtype=np.float64), float(elapsed))
